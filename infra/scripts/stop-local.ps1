$ErrorActionPreference = "SilentlyContinue"

$RootDir = (Resolve-Path "$PSScriptRoot\..\..").Path
$InfraDir = Join-Path $RootDir ".local-infra"
$PgBinDir = Join-Path $InfraDir "postgres"
$PgDataDir = Join-Path $InfraDir "pgdata"
$PidsDir = Join-Path $RootDir ".pids"

foreach ($name in @("frontend", "playground", "ai-runtime", "control-plane", "redis")) {
    $pidFile = Join-Path $PidsDir "$name.pid"
    if (Test-Path $pidFile) {
        $procId = Get-Content $pidFile
        if ($procId) {
            Stop-Process -Id ([int]$procId) -Force -ErrorAction SilentlyContinue
        }
        Remove-Item $pidFile -Force -ErrorAction SilentlyContinue
    }
}

Get-Process -Name "redis-server" -ErrorAction SilentlyContinue | Stop-Process -Force

$PgCtl = Join-Path $PgBinDir "bin\pg_ctl.exe"
if (Test-Path $PgCtl) {
    & $PgCtl -D $PgDataDir stop -m fast
}

Write-Host "YourVideo local services stopped."
