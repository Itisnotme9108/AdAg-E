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

Write-Host "==> Starting PostgreSQL 16..."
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

Write-Host "==> Starting Media Plane (mediasoup + WS on :3001)..."
$MediaDir = Join-Path $RootDir "media-plane"
$MediaProc = Start-Process -FilePath "node" `
    -ArgumentList "dist/index.js" `
    -WorkingDirectory $MediaDir `
    -RedirectStandardOutput (Join-Path $LogsDir "media-plane.log") `
    -RedirectStandardError (Join-Path $LogsDir "media-plane.err.log") `
    -WindowStyle Hidden -PassThru
Set-Content -Path (Join-Path $PidsDir "media-plane.pid") -Value $MediaProc.Id

Write-Host "==> Starting AI Runtime (FastAPI on :8010)..."
$AiDir = Join-Path $RootDir "ai-runtime"
$AiProc = Start-Process -FilePath $VenvPython `
    -ArgumentList "-m uvicorn app.main:app --host 127.0.0.1 --port 8010" `
    -WorkingDirectory $AiDir `
    -RedirectStandardOutput (Join-Path $LogsDir "ai-runtime.log") `
    -RedirectStandardError (Join-Path $LogsDir "ai-runtime.err.log") `
    -WindowStyle Hidden -PassThru
Set-Content -Path (Join-Path $PidsDir "ai-runtime.pid") -Value $AiProc.Id

Write-Host "==> Starting React Playground (Vite on :5173)..."
$PlaygroundDir = Join-Path $RootDir "playground"
$PlayProc = Start-Process -FilePath "npm.cmd" `
    -ArgumentList "run dev -- --host 127.0.0.1 --port 5173" `
    -WorkingDirectory $PlaygroundDir `
    -RedirectStandardOutput (Join-Path $LogsDir "playground.log") `
    -RedirectStandardError (Join-Path $LogsDir "playground.err.log") `
    -WindowStyle Hidden -PassThru
Set-Content -Path (Join-Path $PidsDir "playground.pid") -Value $PlayProc.Id

Write-Host ""
Write-Host "YourVoice services started:"
Write-Host "  Control API:  http://127.0.0.1:8000/docs"
Write-Host "  Media WS:     ws://127.0.0.1:3001/ws"
Write-Host "  AI Runtime:   http://127.0.0.1:8010/health"
Write-Host "  Playground:   http://127.0.0.1:5173"
