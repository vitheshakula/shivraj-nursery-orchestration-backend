# One command: provision, migrate, run the real-database tests, always clean up.
#     .\scripts\test-db\run.ps1
[CmdletBinding()]
param([string]$ImageTag = '17.12-alpine')

$ErrorActionPreference = 'Stop'

if ($env:TEST_DATABASE_URL) {
    throw "This session already has an active test database. Run scripts\test-db\down.ps1 first."
}

Push-Location (Resolve-Path "$PSScriptRoot\..\..")
$exitCode = 1
try {
    . "$PSScriptRoot\up.ps1" -ImageTag $ImageTag
    & npm run test:db:migrate
    if ($LASTEXITCODE -ne 0) { throw "Migration step failed (exit $LASTEXITCODE)." }
    & npm run test:db
    $exitCode = $LASTEXITCODE
}
finally {
    # Only remove what this run provisioned.
    if ($env:TEST_DB_CONTAINER_ID) { & "$PSScriptRoot\down.ps1" -ContainerId $env:TEST_DB_CONTAINER_ID }
    Pop-Location
}
exit $exitCode
