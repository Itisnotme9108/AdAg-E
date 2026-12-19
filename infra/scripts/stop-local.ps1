$ErrorActionPreference = "SilentlyContinue"

$RootDir = (Resolve-Path "$PSScriptRoot\..\..").Path
$InfraDir = Join-Path $RootDir ".local-infra"
$PgBinDir = Join-Path $InfraDir "postgres"
$PgDataDir = Join-Path $InfraDir "pgdata"
$PidsDir = Join-Path $RootDir ".pids"

foreach ($name in @("playground", "ai-runtime", "media-plane", "control-plane", "redis")) {
    $pidFile = Join-Path $PidsDir "$name.pid"
    if (Test-Path $pidFile) {
        $procId = Get-Content $pidFile
        if ($procId) {
            Stop-Process -Id ([int]$procId) -Force -ErrorAction SilentlyContinue
        }
        Remove-Item $pidFile -Force -ErrorAction SilentlyContinue
    }
}

# Ensure child processes like mediasoup-worker / vite are cleaned up if still running
Get-Process -Name "mediasoup-worker" -ErrorAction SilentlyContinue | Stop-Process -Force
Get-Process -Name "redis-server" -ErrorAction SilentlyContinue | Stop-Process -Force

$PgCtl = Join-Path $PgBinDir "bin\pg_ctl.exe"
if (Test-Path $PgCtl) {
    & $PgCtl -D $PgDataDir stop -m fast
}

Write-Host "YourVoice local services stopped."
