# Provisions the disposable PostgreSQL used by the real-database tests.
# Default is PostgreSQL 17. PostgreSQL 18 only on request: . .\scripts\test-db\up.ps1 -ImageTag 18.7-alpine
#
# Dot-source it so the three TEST_* variables stay in your shell session:
#     . .\scripts\test-db\up.ps1
# Nothing secret is printed or written to disk. Remove it again with down.ps1.
[CmdletBinding()]
param([string]$ImageTag = '17.12-alpine')

$ErrorActionPreference = 'Stop'

$Name = 'nursery-test-pg'
$Port = 55432
$Db = 'nursery_test_main'
$User = 'nursery_test_user'
$LabelKey = 'nursery.shivraj.test-db'
$HashKey = 'nursery.shivraj.test-db.token-sha256'

# Never switch PostgreSQL major version silently: 17 is the default; 18 only by naming an 18 tag explicitly.
if ($ImageTag -notmatch '^(17|18)(\.\d+)?-alpine$') {
    throw "ImageTag must be a PostgreSQL 17 or 18 alpine tag (for example 17.12-alpine or 18.7-alpine)."
}
$Major = [int]$ImageTag.Substring(0, 2)
$Image = "postgres:$ImageTag"
# PostgreSQL 18 images keep data under /var/lib/postgresql/18/docker, so the in-memory volume sits one level higher.
$DataMount = if ($Major -ge 18) { '/var/lib/postgresql' } else { '/var/lib/postgresql/data' }

function New-HexSecret {
    $bytes = New-Object byte[] 32
    $rng = [System.Security.Cryptography.RandomNumberGenerator]::Create()
    $rng.GetBytes($bytes)
    $rng.Dispose()
    return (($bytes | ForEach-Object { $_.ToString('x2') }) -join '')
}

function Invoke-Native {
    param([string[]]$Command)
    $out = & $Command[0] @($Command[1..($Command.Length - 1)])
    if ($LASTEXITCODE -ne 0) { throw "'$($Command[0]) $($Command[1])' failed (exit $LASTEXITCODE)." }
    return $out
}

if ($env:TEST_DATABASE_URL) {
    throw "This session already has TEST_DATABASE_URL set. Run scripts\test-db\down.ps1 first."
}

$null = Invoke-Native @('docker', 'version', '--format', '{{.Server.Version}}')

# Pull only when the exact tag is missing locally. No fallback to another tag.
if (-not (Invoke-Native @('docker', 'images', '-q', $Image))) {
    $pulled = $false
    foreach ($attempt in 1..4) {
        & docker pull $Image
        if ($LASTEXITCODE -eq 0) { $pulled = $true; break }
        Write-Warning "docker pull attempt $attempt failed."
        Start-Sleep -Seconds 8
    }
    if (-not $pulled) { throw "Could not pull $Image. Re-run with -ImageTag 17-alpine only if you accept that fallback." }
}

# Re-check name and port immediately before creating anything.
if (Invoke-Native @('docker', 'ps', '-a', '--filter', "name=^/$Name$", '-q')) {
    throw "A container named $Name already exists. It was not touched. Inspect it, then use down.ps1 if it is yours."
}
if (Invoke-Native @('docker', 'ps', '-a', '--filter', "publish=$Port", '-q')) {
    throw "Another container publishes port $Port. Nothing was started."
}
if (Get-NetTCPConnection -LocalPort $Port -ErrorAction SilentlyContinue) {
    throw "Port $Port is already in use on this machine. Nothing was started."
}

$password = New-HexSecret
$token = New-HexSecret
$sha = [System.Security.Cryptography.SHA256]::Create()
$tokenHash = (($sha.ComputeHash([System.Text.Encoding]::UTF8.GetBytes($token)) | ForEach-Object { $_.ToString('x2') }) -join '')
$sha.Dispose()

# Passed by name so the password is not visible in the process list.
$env:POSTGRES_PASSWORD = $password
try {
    $id = (Invoke-Native @(
            'docker', 'run', '-d',
            '--name', $Name,
            '--label', "$LabelKey=owner",
            '--label', "$HashKey=$tokenHash",
            '-p', "127.0.0.1:${Port}:5432",
            '-e', "POSTGRES_USER=$User",
            '-e', 'POSTGRES_PASSWORD',
            '-e', "POSTGRES_DB=$Db",
            '--tmpfs', $DataMount,
            $Image)) | Select-Object -First 1
}
finally {
    Remove-Item Env:\POSTGRES_PASSWORD -ErrorAction SilentlyContinue
}
if ($id -notmatch '^[0-9a-f]{64}$') { throw "Unexpected container id from docker run." }

try {
    # Wait on TCP: the temporary init server only listens on the unix socket.
    $ready = $false
    foreach ($i in 1..60) {
        & docker exec $id pg_isready -h 127.0.0.1 -p 5432 -U $User -d $Db *> $null
        if ($LASTEXITCODE -eq 0) { $ready = $true; break }
        Start-Sleep -Seconds 1
    }
    if (-not $ready) { throw "PostgreSQL did not become ready within 60 seconds." }

    $version = (Invoke-Native @('docker', 'exec', $id, 'psql', '-U', $User, '-d', $Db, '-tAc', 'SHOW server_version')) | Select-Object -First 1
    if ($version -notmatch "^$Major\.") { throw "Expected PostgreSQL $Major, got '$version'." }

    $sql = "CREATE SCHEMA test_harness; CREATE TABLE test_harness.provision (token text NOT NULL, created_at timestamptz NOT NULL DEFAULT now()); INSERT INTO test_harness.provision (token) VALUES ('$token');"
    $null = Invoke-Native @('docker', 'exec', $id, 'psql', '-U', $User, '-d', $Db, '-v', 'ON_ERROR_STOP=1', '-c', $sql)

    $env:TEST_DATABASE_URL = "postgresql://${User}:${password}@127.0.0.1:${Port}/${Db}"
    $env:TEST_DB_TOKEN = $token
    $env:TEST_DB_CONTAINER_ID = $id
    $env:TEST_DB_PG_MAJOR = "$Major"
    Write-Host "Test database ready: container $($id.Substring(0, 12)), PostgreSQL $version, 127.0.0.1:$Port/$Db (variables set for this session only)."
}
catch {
    Write-Warning "Provisioning failed; removing only the container this run created."
    & "$PSScriptRoot\down.ps1" -ContainerId $id
    throw
}
