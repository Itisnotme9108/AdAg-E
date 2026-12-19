$ErrorActionPreference = "Stop"

$RootDir = (Resolve-Path "$PSScriptRoot\..\..").Path
$InfraDir = Join-Path $RootDir ".local-infra"
$PgBinDir = Join-Path $InfraDir "postgres"
$PgDataDir = Join-Path $InfraDir "pgdata"
$RedisDir = Join-Path $InfraDir "redis"
$LogsDir = Join-Path $RootDir ".logs"
$PidsDir = Join-Path $RootDir ".pids"

New-Item -ItemType Directory -Force -Path $LogsDir, $PidsDir | Out-Null

# Load .env if present
$EnvFile = Join-Path $RootDir ".env"
if (-not (Test-Path $EnvFile)) {
    Copy-Item (Join-Path $RootDir ".env.example") $EnvFile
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

Write-Host "==> Starting PostgreSQL 16 (yourvideo)..."
$PgCtl = Join-Path $PgBinDir "bin\pg_ctl.exe"
$PgLog = Join-Path $LogsDir "postgres.log"
& $PgCtl -D $PgDataDir -l $PgLog -o "-p 5432 -h 127.0.0.1" status 2>$null
if ($LASTEXITCODE -ne 0) {
    & $PgCtl -D $PgDataDir -l $PgLog -o "-p 5432 -h 127.0.0.1" start
}

Write-Host "==> Starting Redis 8..."
$RedisPidFile = Join-Path $PidsDir "redis.pid"
$RedisExe = Join-Path $RedisDir "redis-server.exe"
$ExistingRedis = Get-Process -Name "redis-server" -ErrorAction SilentlyContinue
if (-not $ExistingRedis) {
    $RedisProc = Start-Process -FilePath $RedisExe -ArgumentList "--bind 127.0.0.1 --port 6379" `
        -RedirectStandardOutput (Join-Path $LogsDir "redis.log") `
        -RedirectStandardError (Join-Path $LogsDir "redis.err.log") `
        -WindowStyle Hidden -PassThru
    Set-Content -Path $RedisPidFile -Value $RedisProc.Id
    Start-Sleep -Seconds 1
}

Write-Host "==> Running Alembic migrations..."
$ControlDir = Join-Path $RootDir "control-plane"
$VenvPython = Join-Path $ControlDir ".venv\Scripts\python.exe"
Push-Location $ControlDir
& $VenvPython -m alembic upgrade head
Pop-Location

Write-Host "==> Starting Control Plane (FastAPI on :8000)..."
$ControlProc = Start-Process -FilePath $VenvPython `
    -ArgumentList "-m uvicorn app.main:app --host 127.0.0.1 --port 8000" `
    -WorkingDirectory $ControlDir `
    -RedirectStandardOutput (Join-Path $LogsDir "control-plane.log") `
    -RedirectStandardError (Join-Path $LogsDir "control-plane.err.log") `
    -WindowStyle Hidden -PassThru
Set-Content -Path (Join-Path $PidsDir "control-plane.pid") -Value $ControlProc.Id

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

Write-Host ""
Write-Host "YourVideo services started (media powered by LiveKit Cloud — no local mediasoup/coturn needed):"
Write-Host "  Control API:  http://127.0.0.1:8000/docs"
Write-Host "  Playground:   http://127.0.0.1:5173"
Write-Host "  Console UI:   http://localhost:5174"
