<#
.SYNOPSIS
  Deploys ReceiptPrinterClub on this Windows host: the server stack, then the
  print client in client\ when it runs in Docker here.

.DESCRIPTION
  Steps, stopping at the first failure:
    1. Checks that Docker is running and the checkout is on main with no
       local changes to tracked files.
    2. git pull --ff-only                               (skip with -SkipPull)
    3. Tags the running server image <project>-server:previous.
    4. Builds the new server image. The old one keeps serving meanwhile.
    5. Snapshots the database (online backup + integrity check) into
       <BackupRoot>\predeploy_<timestamp>\printbridge.db. -FullBackup also
       archives the whole data volume (uploads included) next to it.
    6. Starts the new version, waits for its healthcheck, then checks the
       public /health URL if -HealthUrl is given.
    7. Does the same for the print client in client\ if client\docker-compose.yml
       exists (skip with -SkipClient). Refuses while a native (non-Docker)
       print client is running on this machine, to avoid double printing.
    8. Removes dangling images left behind by these projects.
  On failure it prints the rollback command. It never rolls back by itself.

  -Rollback re-tags each :previous image as :latest (the replaced image is
  kept as :rolled-back) and restarts on it. No pull, no build, no backup.

  Plain ASCII on purpose: Windows PowerShell 5.1 reads scripts without a BOM
  in the system code page.

.EXAMPLE
  powershell -ExecutionPolicy Bypass -File scripts\deploy.ps1 -HealthUrl https://print.maxcheese3.win/health

.EXAMPLE
  powershell -ExecutionPolicy Bypass -File scripts\deploy.ps1 -Rollback
#>
[CmdletBinding()]
param(
  [switch]$Rollback,
  [switch]$SkipPull,
  [switch]$SkipClient,
  [switch]$FullBackup,
  [string]$BackupRoot,
  [string]$HealthUrl,
  [string[]]$ComposeFile = @('docker-compose.yml'),
  [string]$ProjectName,
  [int]$WaitSeconds = 120
)

Set-StrictMode -Version 2.0
# Native tools (docker, git) report failure through exit codes, checked after
# each call. 'Stop' would also turn their progress output on stderr into errors.
$ErrorActionPreference = 'Continue'
[Net.ServicePointManager]::SecurityProtocol = [Net.ServicePointManager]::SecurityProtocol -bor [Net.SecurityProtocolType]::Tls12

$Root      = Split-Path -Parent $PSScriptRoot
$ClientDir = Join-Path $Root 'client'
if (-not $BackupRoot) { $BackupRoot = Join-Path (Split-Path -Parent $Root) 'backups' }
$Started = Get-Date

# ---- Output helpers ---------------------------------------------------------
function Step([string]$Text) { Write-Host ''; Write-Host "==> $Text" -ForegroundColor Cyan }
function Info([string]$Text) { Write-Host "    $Text" }
function Warn([string]$Text) { Write-Host "    WARNING: $Text" -ForegroundColor Yellow }

# Throws if the last native command failed.
function Assert-Ok([string]$Action) {
  if ($LASTEXITCODE -ne 0) { throw "$Action failed (exit code $LASTEXITCODE)." }
}

# ---- Compose helpers ----------------------------------------------------------
# A compose stack: the arguments that select it, the folder to run it from,
# its project name, and the services whose images are built here.
function Get-Stack([string]$Dir, [string[]]$ComposeArgs) {
  Push-Location $Dir
  try {
    $json = docker compose @ComposeArgs config --format json 2>$null | Out-String
    Assert-Ok "Reading the compose configuration in $Dir"
  } finally { Pop-Location }
  $cfg = $json | ConvertFrom-Json
  $services = @()
  foreach ($p in $cfg.services.PSObject.Properties) {
    if (-not $p.Value.PSObject.Properties['build']) { continue }
    $image = "$($cfg.name)-$($p.Name)"
    if ($p.Value.PSObject.Properties['image'] -and $p.Value.image) { $image = $p.Value.image -replace ':latest$', '' }
    $services += [pscustomobject]@{ Name = $p.Name; Image = $image }
  }
  return [pscustomobject]@{ Dir = $Dir; Args = $ComposeArgs; Project = $cfg.name; Services = $services }
}

function Invoke-Compose($Stack, [string[]]$Arguments) {
  $composeArgs = $Stack.Args
  Push-Location $Stack.Dir
  try { docker compose @composeArgs @Arguments } finally { Pop-Location }
}

function Get-ContainerId($Stack, [string]$Service) {
  $composeArgs = $Stack.Args
  Push-Location $Stack.Dir
  try { $id = docker compose @composeArgs ps -q $Service 2>$null | Select-Object -First 1 } finally { Pop-Location }
  return $id
}

function Get-ImageLabel([string]$ImageRef, [string]$Label) {
  $json = docker image inspect $ImageRef --format '{{json .Config.Labels}}' 2>$null | Out-String
  if ($LASTEXITCODE -ne 0 -or -not $json.Trim() -or $json.Trim() -eq 'null') { return $null }
  $labels = $json | ConvertFrom-Json
  if ($labels.PSObject.Properties[$Label]) { return $labels.$Label }
  return $null
}

function Test-ImageExists([string]$ImageRef) {
  docker image inspect $ImageRef *> $null
  return ($LASTEXITCODE -eq 0)
}

# ---- Deploy steps ---------------------------------------------------------------
# Tags the image each built service is running now as :previous. Must run
# BEFORE the build: with Docker's containerd image store, an image that loses
# its last tag can no longer be referenced by ID.
function Save-Previous($Stack) {
  foreach ($s in $Stack.Services) {
    $cid = Get-ContainerId $Stack $s.Name
    if (-not $cid) { Info "$($s.Name): not running, so there is no previous image to keep."; continue }
    $imageId = docker inspect -f '{{.Image}}' $cid
    Assert-Ok "Inspecting the $($s.Name) container"
    docker tag $imageId "$($s.Image):previous" 2>$null
    if ($LASTEXITCODE -ne 0) {
      Warn "Couldn't keep the running $($s.Name) image as :previous (it no longer has a name). -Rollback can't return to it."
      continue
    }
    $v = Get-ImageLabel "$($s.Image):previous" 'org.opencontainers.image.version'
    Info "$($s.Name): kept the running image as $($s.Image):previous (version $(if ($v) { $v } else { 'unlabelled' }))."
  }
}

# Online, integrity-checked copy of the live database (server/scripts/backup-db.js).
# Copied into the container so it also works on images that predate the script.
function Save-Database($Stack, [string]$Dest) {
  $cid = Get-ContainerId $Stack 'server'
  if (-not $cid) { Warn "The server isn't running, so there is no database to snapshot."; return }
  New-Item -ItemType Directory -Force -Path $Dest | Out-Null
  $script = Join-Path $Root 'server\scripts\backup-db.js'
  docker cp $script "${cid}:/tmp/rpc-backup-db.js"
  Assert-Ok 'Copying the backup script into the server container'
  try {
    docker exec -e NODE_PATH=/app/node_modules $cid node /tmp/rpc-backup-db.js /tmp/rpc-predeploy.db
    Assert-Ok 'Database snapshot'
    docker cp "${cid}:/tmp/rpc-predeploy.db" (Join-Path $Dest 'printbridge.db')
    Assert-Ok 'Copying the snapshot out of the container'
  } finally {
    # docker cp leaves root-owned files in /tmp; remove them as root.
    docker exec -u root $cid rm -f /tmp/rpc-backup-db.js /tmp/rpc-predeploy.db *> $null
  }
  Info "Database snapshot: $(Join-Path $Dest 'printbridge.db')"

  if ($FullBackup) {
    $mounts = docker inspect -f '{{json .Mounts}}' $cid | Out-String | ConvertFrom-Json
    $data = @($mounts | Where-Object { $_.Destination -eq '/app/data' }) | Select-Object -First 1
    if (-not $data -or -not $data.Name) { Warn 'No named volume at /app/data; skipping the full backup.'; return }
    Info "Archiving volume $($data.Name) (uploads included); this can take a minute..."
    docker run --rm -v "$($data.Name):/data:ro" -v "${Dest}:/backup" alpine tar czf /backup/printbridge-data.tgz -C /data .
    Assert-Ok 'Archiving the data volume'
    Info "Volume archive: $(Join-Path $Dest 'printbridge-data.tgz')"
  }
}

function Start-Stack($Stack) {
  Invoke-Compose $Stack @('up', '-d', '--no-build', '--wait', '--wait-timeout', "$WaitSeconds")
  Assert-Ok "Starting $($Stack.Project) (containers not healthy within $WaitSeconds s?)"
}

function Show-Logs($Stack, [string]$Service, [int]$Lines) {
  Invoke-Compose $Stack @('logs', '--no-log-prefix', '--tail', "$Lines", $Service) 2>$null | ForEach-Object { Info $_ }
}

function Test-PublicHealth([string]$Url, [string]$ExpectVersion) {
  for ($i = 1; $i -le 10; $i++) {
    try {
      $r = Invoke-WebRequest -UseBasicParsing -TimeoutSec 10 -Uri $Url
      $j = $r.Content | ConvertFrom-Json
      if ($j.status -eq 'ok') {
        $v = if ($j.PSObject.Properties['version']) { $j.version } else { $null }
        if ($ExpectVersion -and $v -and $v -ne $ExpectVersion) {
          Warn "$Url answers ok but reports version $v, expected $ExpectVersion."
        } else {
          Info "$Url answers ok$(if ($v) { " (version $v)" })."
        }
        return
      }
    } catch { }
    Start-Sleep -Seconds 3
  }
  throw "$Url did not answer ok within 30 s (the tunnel may still be reconnecting; check it in a browser)."
}

# Running the native client (Startup .bat or the old Windows service) next to
# the Docker one would print every message twice.
function Assert-NoNativeClient {
  $native = @(Get-CimInstance Win32_Process -Filter "Name='node.exe'" -ErrorAction SilentlyContinue |
    Where-Object { $_.CommandLine -match '(^|[\s"\\/])client\.js(\s|"|$)' -and $_.CommandLine -notmatch '--test-page' })
  if ($native.Count -gt 0) {
    $pids = ($native | ForEach-Object { $_.ProcessId }) -join ', '
    throw "A native print client is running on this machine (node.exe PID $pids). Stop it before starting the Docker client, or both will print every message."
  }
}

function Invoke-Rollback($Stack) {
  $any = $false
  foreach ($s in $Stack.Services) {
    if (-not (Test-ImageExists "$($s.Image):previous")) { Warn "No $($s.Image):previous image; leaving $($s.Name) as it is."; continue }
    if (Test-ImageExists "$($s.Image):latest") { docker tag "$($s.Image):latest" "$($s.Image):rolled-back" *> $null }
    docker tag "$($s.Image):previous" "$($s.Image):latest"
    Assert-Ok "Restoring $($s.Image):previous"
    $v = Get-ImageLabel "$($s.Image):latest" 'org.opencontainers.image.version'
    Info "$($s.Name): back on the previous image (version $(if ($v) { $v } else { 'unlabelled' })); the replaced one is $($s.Image):rolled-back."
    $any = $true
  }
  if ($any) { Start-Stack $Stack }
}

# ---- Main -----------------------------------------------------------------------
# With `powershell -File`, "-ComposeFile a.yml,b.yml" arrives as one string.
$ComposeFile = @($ComposeFile | ForEach-Object { $_ -split ',' } | ForEach-Object { $_.Trim() } | Where-Object { $_ })
$serverArgs = @()
if ($ProjectName) { $serverArgs += @('-p', $ProjectName) }
foreach ($f in $ComposeFile) { $serverArgs += @('-f', $f) }

$rollbackHint = 'powershell -ExecutionPolicy Bypass -File scripts\deploy.ps1 -Rollback'
if ($ProjectName) { $rollbackHint += " -ProjectName $ProjectName" }
if ($ComposeFile.Count -ne 1 -or $ComposeFile[0] -ne 'docker-compose.yml') { $rollbackHint += ' -ComposeFile ' + ($ComposeFile -join ',') }
if ($SkipClient) { $rollbackHint += ' -SkipClient' }

$withClient = (-not $SkipClient) -and (Test-Path (Join-Path $ClientDir 'docker-compose.yml'))
# How far the deploy got, for the failure message: prepare, server, client.
$phase = 'prepare'

Push-Location $Root
try {
  Step 'Checking'
  docker info --format '{{.ServerVersion}}' *> $null
  Assert-Ok 'Talking to Docker (is Docker Desktop running?)'
  $server = Get-Stack $Root $serverArgs
  $client = if ($withClient) { Get-Stack $ClientDir @() } else { $null }
  Info "Server stack: project $($server.Project)$(if ($client) { "; print client: project $($client.Project)" } else { '; no Docker print client here' })"

  if ($Rollback) {
    Step 'Rolling back the server'
    Invoke-Rollback $server
    if ($client) { Step 'Rolling back the print client'; Invoke-Rollback $client }
    Step 'Rolled back'
    if ($HealthUrl) { Test-PublicHealth $HealthUrl $null }
    exit 0
  }

  $branch = (git rev-parse --abbrev-ref HEAD).Trim()
  $dirty  = [bool](git status --porcelain --untracked-files=no)
  if (-not $SkipPull) {
    if ($branch -ne 'main') { throw "The checkout is on '$branch'. Deploy from main, or pass -SkipPull to deploy what is checked out." }
    if ($dirty) { throw 'There are local changes to tracked files (see git status). Commit or stash them first.' }
    Step 'Updating the checkout (git pull --ff-only)'
    git pull --ff-only
    Assert-Ok 'git pull'
  } else {
    if ($branch -ne 'main') { Warn "Deploying branch '$branch' as it is checked out." }
    if ($dirty) { Warn 'Deploying uncommitted changes; the image revision is marked -dirty.' }
  }

  $env:APP_VERSION = (Get-Content (Join-Path $Root 'client\package.json') -Raw | ConvertFrom-Json).version
  $env:GIT_SHA     = (git rev-parse HEAD).Trim() + $(if ($dirty) { '-dirty' } else { '' })
  Info "Version $env:APP_VERSION, commit $env:GIT_SHA"

  Step 'Keeping the running server image for rollback'
  Save-Previous $server

  Step 'Building the server image (the current version keeps running)'
  Invoke-Compose $server @('build')
  Assert-Ok 'Building the server image'

  Step 'Backing up the database'
  Save-Database $server (Join-Path $BackupRoot ('predeploy_' + (Get-Date -Format 'yyyy-MM-dd_HHmmss')))

  Step "Starting server $env:APP_VERSION"
  $phase = 'server'
  Start-Stack $server
  if ($HealthUrl) { Test-PublicHealth $HealthUrl $env:APP_VERSION }
  $phase = 'client'
  foreach ($s in $server.Services) { Info "$($s.Name): running $(Get-ImageLabel "$($s.Image):latest" 'org.opencontainers.image.version')" }
  Show-Logs $server 'server' 15

  if ($client) {
    Step 'Building the print client image'
    Assert-NoNativeClient
    Save-Previous $client
    Invoke-Compose $client @('build')
    Assert-Ok 'Building the print client image'
    Step "Starting print client $env:APP_VERSION"
    Start-Stack $client
    foreach ($s in $client.Services) { Show-Logs $client $s.Name 10 }
  }

  Step 'Cleaning up dangling images from these projects'
  foreach ($stack in @($server, $client)) {
    if ($stack) { docker image prune -f --filter "label=com.docker.compose.project=$($stack.Project)" | ForEach-Object { Info $_ } }
  }

  Step "Deployed $env:APP_VERSION in $([int]((Get-Date) - $Started).TotalSeconds) s"
  Info "Undo with: $rollbackHint"
  exit 0
}
catch {
  Write-Host ''
  Write-Host "DEPLOY FAILED: $($_.Exception.Message)" -ForegroundColor Red
  if (-not $Rollback) {
    switch ($phase) {
      'prepare' { Write-Host 'Nothing was switched over; the previous version is still running.' -ForegroundColor Yellow }
      'server'  { Write-Host 'The new server did not come up healthy. Check: docker compose logs server' -ForegroundColor Yellow }
      'client'  { Write-Host 'The new server is up; the print client update did not finish.' -ForegroundColor Yellow }
    }
    if ($phase -ne 'prepare') { Write-Host "To return to the previous version: $rollbackHint" }
  }
  exit 1
}
finally {
  Pop-Location
}
