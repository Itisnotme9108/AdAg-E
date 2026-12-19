$ErrorActionPreference = "Stop"

$RootDir = (Resolve-Path "$PSScriptRoot\..\..").Path
$InfraDir = Join-Path $RootDir ".local-infra"
$PgBinDir = Join-Path $InfraDir "postgres"
$PgDataDir = Join-Path $InfraDir "pgdata"
$RedisDir = Join-Path $InfraDir "redis"
$LogsDir = Join-Path $RootDir ".logs"
$PidsDir = Join-Path $RootDir ".pids"

New-Item -ItemType Directory -Force -Path $LogsDir, $PidsDir | Out-Null

# Load .env if present (never prints secret values)
$EnvFile = Join-Path $RootDir ".env"
if (-not (Test-Path $EnvFile)) {
    Copy-Item (Join-Path $RootDir ".env.example") $EnvFile
    Write-Host "==> Created .env from .env.example."
}
Get-Content $EnvFile | ForEach-Object {
    if ($_ -match '^\s*([^#][^=]+)=(.*)$') {
        $k = $matches[1].Trim()
        $v = $matches[2].Trim()
        $existing = [Environment]::GetEnvironmentVariable($k, "Process")
        if ($v -ne "" -or [string]::IsNullOrEmpty($existing)) {
            [Environment]::SetEnvironmentVariable($k, $v, "Process")
        }
    }
}

function Wait-HttpOk {
    param([string]$Url, [int]$TimeoutSeconds = 30)
    $deadline = (Get-Date).AddSeconds($TimeoutSeconds)
    while ((Get-Date) -lt $deadline) {
        try {
            $resp = Invoke-WebRequest -Uri $Url -UseBasicParsing -TimeoutSec 3
            if ($resp.StatusCode -ge 200 -and $resp.StatusCode -lt 300) {
                return $true
            }
        } catch {
            # keep polling
        }
        Start-Sleep -Milliseconds 500
    }
    return $false
}

Write-Host "==> Starting PostgreSQL 16 (yourvideo)..."
$PgCtl = Join-Path $PgBinDir "bin\pg_ctl.exe"
$PgLog = Join-Path $LogsDir "postgres.log"
if (-not (Test-Path $PgCtl)) {
    throw "PostgreSQL binaries not found at $PgBinDir. Run infra\scripts\setup-windows-infra.ps1 first."
}
& $PgCtl -D $PgDataDir -l $PgLog -o "-p 5432 -h 127.0.0.1" status 2>$null
if ($LASTEXITCODE -ne 0) {
    & $PgCtl -D $PgDataDir -l $PgLog -o "-p 5432 -h 127.0.0.1" start
    if ($LASTEXITCODE -ne 0) { throw "PostgreSQL failed to start" }
}
$pgReady = $false
for ($i = 0; $i -lt 30; $i++) {
    $tcp = New-Object System.Net.Sockets.TcpClient
    try {
        $tcp.Connect("127.0.0.1", 5432)
        $tcp.Close()
        $pgReady = $true
        break
    } catch {
        Start-Sleep -Milliseconds 500
    }
}
if (-not $pgReady) { throw "PostgreSQL did not become ready on 127.0.0.1:5432" }

Write-Host "==> Starting Redis 8..."
$RedisPidFile = Join-Path $PidsDir "redis.pid"
$RedisExe = Join-Path $RedisDir "redis-server.exe"
$RedisCli = Join-Path $RedisDir "redis-cli.exe"
if (-not (Test-Path $RedisExe)) {
    throw "Redis binaries not found at $RedisDir. Run infra\scripts\setup-windows-infra.ps1 first."
}
$ExistingRedis = Get-Process -Name "redis-server" -ErrorAction SilentlyContinue
if (-not $ExistingRedis) {
    $RedisProc = Start-Process -FilePath $RedisExe -ArgumentList "--bind 127.0.0.1 --port 6379 --dir `"$RedisDir`"" `
        -RedirectStandardOutput (Join-Path $LogsDir "redis.log") `
        -RedirectStandardError (Join-Path $LogsDir "redis.err.log") `
        -WindowStyle Hidden -PassThru
    Set-Content -Path $RedisPidFile -Value $RedisProc.Id
}
$redisReady = $false
for ($i = 0; $i -lt 20; $i++) {
    if (Test-Path $RedisCli) {
        $pong = & $RedisCli -h 127.0.0.1 -p 6379 PING 2>$null
        if ($pong -match "PONG") { $redisReady = $true; break }
    } else {
        $tcp = New-Object System.Net.Sockets.TcpClient
        try { $tcp.Connect("127.0.0.1", 6379); $tcp.Close(); $redisReady = $true; break } catch {}
    }
    Start-Sleep -Milliseconds 300
}
if (-not $redisReady) { throw "Redis did not become ready on 127.0.0.1:6379" }

Write-Host "==> Running Alembic migrations..."
$ControlDir = Join-Path $RootDir "control-plane"
$VenvPython = Join-Path $ControlDir ".venv\Scripts\python.exe"
Push-Location $ControlDir
try {
    & $VenvPython -m alembic upgrade head
    if ($LASTEXITCODE -ne 0) { throw "Alembic upgrade head failed" }
} finally {
    Pop-Location
}

Write-Host "==> Starting Control Plane (FastAPI on :8000)..."
$ControlProc = Start-Process -FilePath $VenvPython `
    -ArgumentList "-m uvicorn app.main:app --host 127.0.0.1 --port 8000" `
    -WorkingDirectory $ControlDir `
    -RedirectStandardOutput (Join-Path $LogsDir "control-plane.log") `
    -RedirectStandardError (Join-Path $LogsDir "control-plane.err.log") `
    -WindowStyle Hidden -PassThru
Set-Content -Path (Join-Path $PidsDir "control-plane.pid") -Value $ControlProc.Id

if (-not (Wait-HttpOk -Url "http://127.0.0.1:8000/health" -TimeoutSeconds 30)) {
    throw "Control Plane failed health check at http://127.0.0.1:8000/health. See .logs\control-plane.err.log"
}
if (-not (Wait-HttpOk -Url "http://127.0.0.1:8000/ready" -TimeoutSeconds 15)) {
    Write-Warning "Control Plane /ready is not 200 yet — check .logs\control-plane.err.log and LIVEKIT_* / MEDIA_PROVIDER config."
}

Write-Host "==> Starting React Developer Playground (Vite on :5173)..."
$PlaygroundDir = Join-Path $RootDir "playground"
$PlayProc = Start-Process -FilePath "npm.cmd" `
    -ArgumentList "run dev -- --host 127.0.0.1 --port 5173" `
    -WorkingDirectory $PlaygroundDir `
    -RedirectStandardOutput (Join-Path $LogsDir "playground.log") `
    -RedirectStandardError (Join-Path $LogsDir "playground.err.log") `
    -WindowStyle Hidden -PassThru
Set-Content -Path (Join-Path $PidsDir "playground.pid") -Value $PlayProc.Id

Write-Host "==> Starting Developer Console Frontend (Vite on :5174)..."
$FrontendDir = Join-Path $RootDir "frontend"
$FeProc = Start-Process -FilePath "npm.cmd" `
    -ArgumentList "run dev -- --host localhost --port 5174" `
    -WorkingDirectory $FrontendDir `
    -RedirectStandardOutput (Join-Path $LogsDir "frontend.log") `
    -RedirectStandardError (Join-Path $LogsDir "frontend.err.log") `
    -WindowStyle Hidden -PassThru
Set-Content -Path (Join-Path $PidsDir "frontend.pid") -Value $FeProc.Id

if (-not (Wait-HttpOk -Url "http://127.0.0.1:5173" -TimeoutSeconds 30)) {
    Write-Warning "Playground did not respond at http://127.0.0.1:5173 within 30s"
}
if (-not (Wait-HttpOk -Url "http://localhost:5174" -TimeoutSeconds 30)) {
    Write-Warning "Frontend Console did not respond at http://localhost:5174 within 30s"
}

Write-Host ""
Write-Host "YourVideo services started (media powered by LiveKit Cloud — no local mediasoup/coturn needed):"
Write-Host "  Control API:  http://127.0.0.1:8000/docs"
Write-Host "  Playground:   http://127.0.0.1:5173"
Write-Host "  Console UI:   http://localhost:5174"
