# Removes the disposable test container created by up.ps1, and nothing else.
# The container is removed only if its exact id, name and ownership label match.
# No prune, no volume or image removal.
[CmdletBinding()]
param([string]$ContainerId = $env:TEST_DB_CONTAINER_ID)

$ErrorActionPreference = 'Stop'

$Name = 'nursery-test-pg'
$LabelKey = 'nursery.shivraj.test-db'

function Clear-TestSession {
    foreach ($v in 'TEST_DATABASE_URL', 'TEST_DB_TOKEN', 'TEST_DB_CONTAINER_ID', 'TEST_DB_PG_MAJOR') {
        Remove-Item "Env:\$v" -ErrorAction SilentlyContinue
    }
}

if (-not $ContainerId) {
    $found = @(& docker ps -a --filter "name=^/$Name$" --filter "label=$LabelKey=owner" -q)
    if ($LASTEXITCODE -ne 0) { throw "docker ps failed (exit $LASTEXITCODE)." }
    if ($found.Count -eq 0) { Write-Host "No project-owned $Name container found; nothing to remove."; Clear-TestSession; return }
    if ($found.Count -gt 1) { throw "More than one matching container; refusing to guess." }
    $ContainerId = $found[0]
}

if (-not (& docker container ls -a --filter "id=$ContainerId" -q)) {
    Write-Host "Container no longer exists; nothing to remove."; Clear-TestSession; return
}
$info = ((& docker inspect $ContainerId) | ConvertFrom-Json)[0]

if ($info.Name -ne "/$Name") { throw "Container name is '$($info.Name)', not /$Name. Not removing." }
if ($info.Config.Labels.$LabelKey -ne 'owner') { throw "Container lacks the project ownership label. Not removing." }
if ($ContainerId.Length -eq 64 -and $info.Id -ne $ContainerId) { throw "Container id does not match. Not removing." }

& docker rm -f $info.Id *> $null
if ($LASTEXITCODE -ne 0) { throw "docker rm failed (exit $LASTEXITCODE)." }
Write-Host "Removed test container $($info.Id.Substring(0, 12))."
Clear-TestSession
