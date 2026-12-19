$ErrorActionPreference = "Stop"

$RootDir = (Resolve-Path "$PSScriptRoot\..\..").Path
$InfraDir = Join-Path $RootDir ".local-infra"
$PgBinDir = Join-Path $InfraDir "postgres"
$PgDataDir = Join-Path $InfraDir "pgdata"
$RedisDir = Join-Path $InfraDir "redis"
$LogsDir = Join-Path $RootDir ".logs"
$PidsDir = Join-Path $RootDir ".pids"

New-Item -ItemType Directory -Force -Path $InfraDir, $PgBinDir, $RedisDir, $LogsDir, $PidsDir | Out-Null

Write-Host "==> [1/4] Setting up portable PostgreSQL 16.6..."
$PgExe = Join-Path $PgBinDir "bin\postgres.exe"
if (-not (Test-Path $PgExe)) {
    $JarPath = Join-Path $InfraDir "postgres-win.jar"
    $PgUrl = "https://repo1.maven.org/maven2/io/zonky/test/postgres/embedded-postgres-binaries-windows-amd64/16.6.0/embedded-postgres-binaries-windows-amd64-16.6.0.jar"
    Write-Host "    Downloading PostgreSQL 16.6 binaries..."
    Invoke-WebRequest -Uri $PgUrl -OutFile $JarPath -UseBasicParsing

    Write-Host "    Extracting PostgreSQL 16.6 binaries via Python stdlib..."
    python -c @"
import zipfile, tarfile, io, os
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
"@
}

if (-not (Test-Path (Join-Path $PgDataDir "PG_VERSION"))) {
    Write-Host "    Initializing PostgreSQL data directory..."
    $InitDb = Join-Path $PgBinDir "bin\initdb.exe"
    $PwFile = Join-Path $InfraDir "pgpass.txt"
    [System.IO.File]::WriteAllText($PwFile, "yourvoice_dev_pass")
    & $InitDb -D $PgDataDir -U yourvoice -A scram-sha-256 --pwfile="$PwFile" -E UTF8 --no-locale
    Remove-Item $PwFile -Force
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
    # Flatten if nested in a single subfolder
    $Nested = Get-ChildItem $RedisDir -Directory | Select-Object -First 1
    if ($Nested -and -not (Test-Path $RedisExe)) {
        Get-ChildItem $Nested.FullName | Move-Item -Destination $RedisDir -Force
        Remove-Item $Nested.FullName -Force -Recurse
    }
}

Write-Host "==> [3/4] Creating Python virtual environment for Control Plane..."
$ControlDir = Join-Path $RootDir "control-plane"
$VenvDir = Join-Path $ControlDir ".venv"
if (-not (Test-Path $VenvDir)) {
    python -m venv $VenvDir
}
$VenvPython = Join-Path $VenvDir "Scripts\python.exe"
& $VenvPython -m pip install --upgrade pip
& $VenvPython -m pip install --only-binary=:all: `
    fastapi==0.165.2 `
    uvicorn==0.55.0 `
    sqlalchemy==2.1.10 `
    alembic==1.20.1 `
    "psycopg[binary]==3.3.9" `
    redis==8.2.0 `
    pyjwt==2.15.1 `
    bcrypt==5.1.0 `
    cryptography==51.0.1 `
    pydantic-settings `
    pytest==9.2.0 `
    pytest-asyncio==1.5.0 `
    httpx==0.29.0 `
    websockets==17.4

Write-Host "==> [4/4] Starting PostgreSQL & Redis to create 'yourvoice' database..."
$PgCtl = Join-Path $PgBinDir "bin\pg_ctl.exe"
$PgLog = Join-Path $LogsDir "postgres.log"
& $PgCtl -D $PgDataDir -l $PgLog -o "-p 5432 -h 127.0.0.1" status 2>$null
if ($LASTEXITCODE -ne 0) {
    & $PgCtl -D $PgDataDir -l $PgLog -o "-p 5432 -h 127.0.0.1" start
}

& $VenvPython -c @"
import psycopg
with psycopg.connect('postgresql://yourvoice:yourvoice_dev_pass@127.0.0.1:5432/postgres', autocommit=True) as conn:
    cur = conn.execute(\"SELECT 1 FROM pg_database WHERE datname='yourvoice'\")
    if not cur.fetchone():
        conn.execute('CREATE DATABASE yourvoice OWNER yourvoice')
        print(\"    Created database 'yourvoice'.\")
    else:
        print(\"    Database 'yourvoice' already exists.\")
"@

Write-Host "Setup complete!"
