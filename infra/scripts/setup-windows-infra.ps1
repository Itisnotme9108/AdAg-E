param(
    [switch]$SkipPip
)

$ErrorActionPreference = "Stop"

$RootDir = (Resolve-Path "$PSScriptRoot\..\..").Path
$InfraDir = Join-Path $RootDir ".local-infra"
$PgBinDir = Join-Path $InfraDir "postgres"
$PgDataDir = Join-Path $InfraDir "pgdata"
$RedisDir = Join-Path $InfraDir "redis"
$LogsDir = Join-Path $RootDir ".logs"
$PidsDir = Join-Path $RootDir ".pids"
$ControlDir = Join-Path $RootDir "control-plane"
$VenvDir = Join-Path $ControlDir ".venv"
$VenvPython = Join-Path $VenvDir "Scripts\python.exe"

New-Item -ItemType Directory -Force -Path $InfraDir, $PgBinDir, $RedisDir, $LogsDir, $PidsDir | Out-Null

# Pick a working Python executable for archive extraction and venv creation
$BootstrapPython = if (Test-Path $VenvPython) { $VenvPython } else { (Get-Command python -ErrorAction Stop).Source }

Write-Host "==> [1/4] Setting up portable PostgreSQL 16.6 (dedicated YourVideo DB)..."
$PgExe = Join-Path $PgBinDir "bin\postgres.exe"
if (-not (Test-Path $PgExe)) {
    $JarPath = Join-Path $InfraDir "postgres-win.jar"
    $PgUrl = "https://repo1.maven.org/maven2/io/zonky/test/postgres/embedded-postgres-binaries-windows-amd64/16.6.0/embedded-postgres-binaries-windows-amd64-16.6.0.jar"
    Write-Host "    Downloading PostgreSQL 16.6 binaries..."
    Invoke-WebRequest -Uri $PgUrl -OutFile $JarPath -UseBasicParsing

    Write-Host "    Extracting PostgreSQL 16.6 binaries via Python stdlib..."
    @"
import zipfile, tarfile, os
jar_path = r'$JarPath'
out_dir = r'$PgBinDir'
with zipfile.ZipFile(jar_path, 'r') as zf:
    txz_names = [n for n in zf.namelist() if n.endswith('.txz')]
    assert txz_names, f'No .txz found in {zf.namelist()}'
    with zf.open(txz_names[0]) as txz_stream:
        with tarfile.open(fileobj=txz_stream, mode='r:xz') as tf:
            tf.extractall(out_dir)
os.remove(jar_path)
print('Extracted PostgreSQL binaries to', out_dir)
"@ | & $BootstrapPython -
    if ($LASTEXITCODE -ne 0) { throw "Failed to extract PostgreSQL binaries" }
}

if (-not (Test-Path (Join-Path $PgDataDir "PG_VERSION"))) {
    Write-Host "    Initializing PostgreSQL data directory for 'yourvideo'..."
    $InitDb = Join-Path $PgBinDir "bin\initdb.exe"
    $PwFile = Join-Path $InfraDir "pgpass.txt"
    try {
        [System.IO.File]::WriteAllText($PwFile, "yourvideo_dev_pass")
        & $InitDb -D $PgDataDir -U yourvideo -A scram-sha-256 --pwfile="$PwFile" -E UTF8 --no-locale
        if ($LASTEXITCODE -ne 0) { throw "initdb failed with exit code $LASTEXITCODE" }
    } finally {
        if (Test-Path $PwFile) { Remove-Item $PwFile -Force }
    }
}

Write-Host "==> [2/4] Setting up portable Redis 8.12.1..."
$RedisExe = Join-Path $RedisDir "redis-server.exe"
if (-not (Test-Path $RedisExe)) {
    $RedisZip = Join-Path $InfraDir "redis-win.zip"
    $RedisUrl = "https://github.com/redis-windows/redis-windows/releases/download/8.12.1/Redis-8.12.1-Windows-x64-msys2.zip"
    Write-Host "    Downloading Redis 8.12.1 for Windows..."
    Invoke-WebRequest -Uri $RedisUrl -OutFile $RedisZip -UseBasicParsing
    Expand-Archive -Path $RedisZip -DestinationPath $RedisDir -Force
    Remove-Item $RedisZip -Force
    $Nested = Get-ChildItem $RedisDir -Directory | Select-Object -First 1
    if ($Nested -and -not (Test-Path $RedisExe)) {
        Get-ChildItem $Nested.FullName | Move-Item -Destination $RedisDir -Force
        Remove-Item $Nested.FullName -Force -Recurse
    }
}
if (-not (Test-Path $RedisExe)) { throw "redis-server.exe not found after extraction" }

Write-Host "==> [3/4] Checking Python virtual environment for Control Plane (including livekit-api)..."
if (-not (Test-Path $VenvPython)) {
    & $BootstrapPython -m venv $VenvDir
    if ($LASTEXITCODE -ne 0) { throw "Failed to create Python venv" }
}
if (-not $SkipPip) {
    & $VenvPython -m pip install --upgrade pip
    & $VenvPython -m pip install --only-binary=:all: `
        fastapi `
        uvicorn `
        sqlalchemy `
        alembic `
        "psycopg[binary]" `
        redis `
        pyjwt `
        bcrypt `
        cryptography `
        pydantic-settings `
        opentelemetry-api `
        "livekit-api>=2.0.0" `
        httpx `
        pytest `
        pytest-asyncio
    if ($LASTEXITCODE -ne 0) { throw "pip install failed" }
} else {
    Write-Host "    Skipped pip install (-SkipPip)."
}

Write-Host "==> [4/4] Starting PostgreSQL to ensure 'yourvideo' database exists..."
$PgCtl = Join-Path $PgBinDir "bin\pg_ctl.exe"
$PgLog = Join-Path $LogsDir "postgres.log"
& $PgCtl -D $PgDataDir -l $PgLog -o "-p 5432 -h 127.0.0.1" status 2>$null
if ($LASTEXITCODE -ne 0) {
    & $PgCtl -D $PgDataDir -l $PgLog -o "-p 5432 -h 127.0.0.1" start
    if ($LASTEXITCODE -ne 0) { throw "Failed to start PostgreSQL" }
}

for ($i = 0; $i -lt 30; $i++) {
    $tcp = New-Object System.Net.Sockets.TcpClient
    try {
        $tcp.Connect("127.0.0.1", 5432)
        $tcp.Close()
        break
    } catch {
        Start-Sleep -Milliseconds 500
    }
}

@'
import psycopg
with psycopg.connect("postgresql://yourvideo:yourvideo_dev_pass@127.0.0.1:5432/postgres", autocommit=True) as conn:
    cur = conn.execute("SELECT 1 FROM pg_database WHERE datname='yourvideo'")
    if not cur.fetchone():
        conn.execute("CREATE DATABASE yourvideo OWNER yourvideo")
        print("    Created database 'yourvideo'.")
    else:
        print("    Database 'yourvideo' already exists.")
'@ | & $VenvPython -
if ($LASTEXITCODE -ne 0) { throw "Failed to ensure 'yourvideo' database exists" }

Write-Host "YourVideo Windows infrastructure setup complete!"
