<#
.SYNOPSIS
  Publishes the release running on this host to members: tags it vX.Y.Z and
  moves the `stable` branch to it.

.DESCRIPTION
  Run this once a release has run well here for a while (a day or so).
  Members' print clients track `stable` (git pull, then
  docker compose up -d --build), so moving it is what offers them the update.

  The commit promoted is the one the RUNNING server image was built from (its
  org.opencontainers.image.revision label, set by scripts\deploy.ps1), not
  whatever happens to be checked out. Before pushing, it checks that:
    - the commit is on <remote>/main;
    - <remote>/stable is an ancestor of it (a fast-forward), or doesn't exist yet;
    - the version at that commit (client/package.json) matches the newest
      CHANGELOG.md entry;
    - the tag vX.Y.Z doesn't exist yet, or already points at that commit.
  Then it shows what members will get and asks before pushing. -WhatIf does
  everything except create and push. In a non-interactive shell the question
  can't be asked, so nothing is pushed.

  Plain ASCII on purpose (Windows PowerShell 5.1).

.EXAMPLE
  powershell -ExecutionPolicy Bypass -File scripts\promote.ps1 -WhatIf

.EXAMPLE
  powershell -ExecutionPolicy Bypass -File scripts\promote.ps1
#>
[CmdletBinding(SupportsShouldProcess = $true, ConfirmImpact = 'High')]
param(
  [string]$Remote = 'origin',
  [string]$Container = 'printbridge-server',
  [string]$Commit
)

Set-StrictMode -Version 2.0
$ErrorActionPreference = 'Continue'   # git/docker report through exit codes

$Root = Split-Path -Parent $PSScriptRoot

function Stop-Promote([string]$Message) {
  Write-Host "PROMOTE STOPPED: $Message" -ForegroundColor Red
  exit 1
}
function Assert-Ok([string]$Action) {
  if ($LASTEXITCODE -ne 0) { Stop-Promote "$Action failed (exit code $LASTEXITCODE)." }
}
function Test-GitRef([string]$Ref) {
  git rev-parse --verify --quiet $Ref *> $null
  return ($LASTEXITCODE -eq 0)
}

Push-Location $Root
try {
  Write-Host "==> Fetching $Remote" -ForegroundColor Cyan
  git fetch $Remote --tags
  Assert-Ok "git fetch $Remote"

  # ---- Which commit ----------------------------------------------------------
  if ($Commit) {
    $rev = $Commit
    $source = '-Commit'
  } else {
    $imageId = docker inspect -f '{{.Image}}' $Container 2>$null
    if ($LASTEXITCODE -ne 0) { Stop-Promote "No container named $Container is running. Pass -Container or -Commit." }
    $json = docker image inspect $imageId --format '{{json .Config.Labels}}' | Out-String
    $labels = if ($json.Trim() -and $json.Trim() -ne 'null') { $json | ConvertFrom-Json } else { $null }
    $rev = if ($labels -and $labels.PSObject.Properties['org.opencontainers.image.revision']) { $labels.'org.opencontainers.image.revision' } else { $null }
    if (-not $rev -or $rev -eq 'unknown') {
      Stop-Promote "The running server image has no revision label (it wasn't deployed with scripts\deploy.ps1). Pass -Commit <sha> to choose the commit."
    }
    if ($rev -like '*-dirty') { Stop-Promote "The running server was built from uncommitted changes ($rev). Deploy a clean commit first." }
    $source = "the running $Container image"
  }
  $sha = git rev-parse --verify --quiet "$rev^{commit}"
  if ($LASTEXITCODE -ne 0 -or -not $sha) { Stop-Promote "Commit $rev isn't in this repository." }
  $sha = $sha.Trim()
  $short = $sha.Substring(0, 7)
  Write-Host "    Commit $short (from $source)"

  # ---- Checks ----------------------------------------------------------------
  git merge-base --is-ancestor $sha "refs/remotes/$Remote/main"
  if ($LASTEXITCODE -ne 0) { Stop-Promote "$short is not on $Remote/main. Merge and push main first." }

  $hasStable = Test-GitRef "refs/remotes/$Remote/stable"
  $stableSha = $null
  if ($hasStable) {
    $stableSha = (git rev-parse "refs/remotes/$Remote/stable").Trim()
    git merge-base --is-ancestor $stableSha $sha
    if ($LASTEXITCODE -ne 0) {
      Stop-Promote "$Remote/stable ($($stableSha.Substring(0, 7))) is not an ancestor of $short, so moving it would rewrite what members already have."
    }
  }

  $version = ((git show "${sha}:client/package.json" | Out-String) | ConvertFrom-Json).version
  $top = git show "${sha}:CHANGELOG.md" | Select-String -Pattern '^## \[([^\]]+)\]' | Select-Object -First 1
  if (-not $top) { Stop-Promote "CHANGELOG.md at $short has no '## [version]' entry." }
  $changelogVersion = $top.Matches[0].Groups[1].Value
  if ($changelogVersion -ne $version) {
    Stop-Promote "Version mismatch at ${short}: client/package.json says $version, the newest CHANGELOG.md entry is $changelogVersion."
  }

  $tag = "v$version"
  $hasTag = Test-GitRef "refs/tags/$tag"
  if ($hasTag) {
    $tagSha = (git rev-parse "$tag^{commit}").Trim()
    if ($tagSha -ne $sha) {
      Stop-Promote "Tag $tag already exists on $($tagSha.Substring(0, 7)), not $short. A new release needs a new version number."
    }
  }
  if ($hasStable -and $stableSha -eq $sha -and $hasTag) {
    Write-Host "Already promoted: $Remote/stable and $tag are both at $short." -ForegroundColor Green
    exit 0
  }

  # ---- What members get --------------------------------------------------------
  Write-Host ''
  Write-Host "==> Release $tag ($short)" -ForegroundColor Cyan
  if ($hasStable) {
    Write-Host "    Changes since $Remote/stable ($($stableSha.Substring(0, 7))):"
    git log --oneline "$stableSha..$sha" | ForEach-Object { Write-Host "      $_" }
  } else {
    Write-Host "    First promotion: $Remote/stable will be created at $short. Recent history:"
    git log --oneline -10 $sha | ForEach-Object { Write-Host "      $_" }
  }
  Write-Host ''

  $action = $(if ($hasTag) { "push tag $tag" } else { "create and push tag $tag" }) + " and move stable to $short"
  if ($PSCmdlet.ShouldProcess("$Remote ($((git remote get-url $Remote).Trim()))", $action)) {
    if (-not $hasTag) {
      git tag -a $tag $sha -m "ReceiptPrinterClub $tag"
      Assert-Ok "Creating tag $tag"
    }
    git push $Remote "refs/tags/${tag}"
    Assert-Ok "Pushing tag $tag"
    # No --force: anything but a fast-forward is rejected by git itself.
    git push $Remote "${sha}:refs/heads/stable"
    Assert-Ok 'Moving stable'
    Write-Host "Promoted $tag. Members on stable get it with: git pull, then docker compose up -d --build" -ForegroundColor Green
  }
}
finally {
  Pop-Location
}
