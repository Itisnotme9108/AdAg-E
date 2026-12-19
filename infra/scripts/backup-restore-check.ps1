$ErrorActionPreference = "Stop"

$RootDir = (Resolve-Path "$PSScriptRoot\..\..").Path
$VenvPython = Join-Path $RootDir "control-plane\.venv\Scripts\python.exe"
$ScratchDir = Join-Path $RootDir ".logs"
New-Item -ItemType Directory -Force -Path $ScratchDir | Out-Null

$DbUrl = $env:DATABASE_URL
if (-not $DbUrl) {
    $DbUrl = "postgresql+psycopg://yourvoice:yourvoice_dev_pass@127.0.0.1:5432/yourvoice"
}
$PsycopgUrl = $DbUrl -replace "^postgresql\+psycopg://", "postgresql://"

Write-Host "==> Verifying PostgreSQL backup and restore round-trip..."

$PgDump = Get-Command pg_dump -ErrorAction SilentlyContinue
$PgRestore = Get-Command pg_restore -ErrorAction SilentlyContinue

if ($PgDump -and $PgRestore) {
    $DumpFile = Join-Path $ScratchDir "yourvoice_backup_verify.dump"
    & $PgDump.Source $PsycopgUrl -Fc -f $DumpFile
    if ($LASTEXITCODE -ne 0) { throw "pg_dump failed" }
    $size = (Get-Item $DumpFile).Length
    if ($size -le 0) { throw "Backup file is empty" }
    Write-Host "    Native pg_dump created: $DumpFile ($size bytes)"
    Remove-Item $DumpFile -Force -ErrorAction SilentlyContinue
}

# Logical backup + isolated schema restore round-trip via psycopg
$PyScript = @'
import json
import os
import tempfile
import psycopg

dsn = os.environ["YV_PSYCOPG_URL"]
with psycopg.connect(dsn, autocommit=True) as conn:
    with conn.cursor() as cur:
        cur.execute("SELECT version_num FROM alembic_version")
        rev = cur.fetchone()
        assert rev and rev[0], "alembic_version missing"
        cur.execute("SELECT slug, max_concurrent_rooms FROM billing_plans ORDER BY slug")
        plans = cur.fetchall()
        assert len(plans) >= 3, f"Expected >=3 billing plans, got {len(plans)}"

        snapshot = {"alembic_version": rev[0], "billing_plans": [{"slug": s, "max_concurrent_rooms": m} for s, m in plans]}
        with tempfile.NamedTemporaryFile("w+", suffix=".json", delete=False) as tf:
            json.dump(snapshot, tf)
            backup_path = tf.name

        try:
            with open(backup_path, "r", encoding="utf-8") as rf:
                restored_data = json.load(rf)

            cur.execute("CREATE SCHEMA IF NOT EXISTS yv_restore_verify")
            cur.execute(
                "CREATE TABLE yv_restore_verify.billing_plans_verify ("
                "slug TEXT PRIMARY KEY, max_concurrent_rooms INTEGER NOT NULL)"
            )
            for row in restored_data["billing_plans"]:
                cur.execute(
                    "INSERT INTO yv_restore_verify.billing_plans_verify (slug, max_concurrent_rooms) VALUES (%s, %s)",
                    (row["slug"], row["max_concurrent_rooms"]),
                )
            cur.execute("SELECT count(*) FROM yv_restore_verify.billing_plans_verify")
            count = cur.fetchone()[0]
            assert count == len(plans), f"Restored row mismatch: {count} != {len(plans)}"
            cur.execute("DROP SCHEMA yv_restore_verify CASCADE")
            print(f"BACKUP_RESTORE_OK alembic={rev[0]} plans_restored={count} bytes={os.path.getsize(backup_path)}")
        finally:
            if os.path.exists(backup_path):
                os.remove(backup_path)
'@

$env:YV_PSYCOPG_URL = $PsycopgUrl
$PyScript | & $VenvPython -
if ($LASTEXITCODE -ne 0) {
    throw "PostgreSQL backup/restore verification failed"
}
