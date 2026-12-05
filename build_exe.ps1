# Build AiPhone.exe (windowless) + Neutralino shell + portable zip + update.json
# Output:
#   dist\AiPhone.exe
#   dist\telefon-portable\   (run telefon.exe here)
#   dist\telefon.zip
#   dist\update.json
#
# Flags:
#   -ShellOnly   reuse existing dist\AiPhone.exe (skip PyInstaller)
#   -SkipUpload  pack only; do not SFTP
param(
    [switch]$ShellOnly,
    [switch]$SkipUpload
)

$ErrorActionPreference = "Stop"
$Root = Split-Path -Parent $MyInvocation.MyCommand.Path
Set-Location $Root

$env:NODE_OPTIONS = "--use-system-ca"

function Import-DotEnv([string]$Path) {
    if (-not (Test-Path $Path)) { return }
    Get-Content $Path | ForEach-Object {
        $line = $_.Trim()
        if (-not $line -or $line.StartsWith("#") -or -not $line.Contains("=")) { return }
        $eq = $line.IndexOf("=")
        $key = $line.Substring(0, $eq).Trim()
        $val = $line.Substring($eq + 1).Trim()
        if ($key) { Set-Item -Path "Env:$key" -Value $val }
    }
}

function Publish-TelefonUpdate {
    if (-not $env:TELEFON_SFTP_HOST -or -not $env:TELEFON_SFTP_USER -or -not $env:TELEFON_SFTP_PASSWORD) {
        Write-Host "SFTP upload skipped (set TELEFON_SFTP_* in .env)."
        return
    }
    Write-Host "Uploading update artifacts via SFTP..."
    python -c "import paramiko" 2>$null
    if ($LASTEXITCODE -ne 0) {
        python -m pip install -q paramiko
    }
    python (Join-Path $Root "scripts\upload_telefon_update.py")
    if ($LASTEXITCODE -ne 0) { throw "SFTP upload failed" }
}

Import-DotEnv (Join-Path $Root ".env")
$UpdateBase = if ($env:TELEFON_UPDATE_BASE_URL) {
    $env:TELEFON_UPDATE_BASE_URL.TrimEnd("/")
} else {
    "https://marvar.id/media/telefon"
}
$UpdateUrl = if ($env:TELEFON_UPDATE_URL) {
    $env:TELEFON_UPDATE_URL.Trim()
} else {
    "$UpdateBase/telefon.exe"
}

function Ensure-NeutralinoBinaries {
    $Desktop = Join-Path $Root "desktop"
    $WinBin = Join-Path $Desktop "bin\neutralino-win_x64.exe"
    $Client = Join-Path $Desktop "resources\js\neutralino.js"
    if ((Test-Path $WinBin) -and (Test-Path $Client) -and ((Get-Item $Client).Length -gt 1000)) {
        return
    }
    Write-Host "Fetching Neutralino binaries..."
    $binDir = Join-Path $Desktop "bin"
    New-Item -ItemType Directory -Force -Path $binDir | Out-Null
    $zipPath = Join-Path $env:TEMP "neutralinojs-v5.5.0.zip"
    curl.exe -L --retry 3 -o $zipPath "https://github.com/neutralinojs/neutralinojs/releases/download/v5.5.0/neutralinojs-v5.5.0.zip"
    if (-not (Test-Path $zipPath) -or (Get-Item $zipPath).Length -lt 100000) {
        throw "Failed to download Neutralino binaries"
    }
    Expand-Archive -Path $zipPath -DestinationPath $binDir -Force

    if (-not (Test-Path $Client) -or (Get-Item $Client).Length -lt 1000) {
        $tmpdir = Join-Path $env:TEMP "neu-lib-npm-build"
        if (Test-Path $tmpdir) { Remove-Item -Recurse -Force $tmpdir }
        New-Item -ItemType Directory -Path $tmpdir | Out-Null
        Push-Location $tmpdir
        try {
            npm init -y | Out-Null
            npm install @neutralinojs/lib@5.5.0 --no-save | Out-Null
            Copy-Item (Join-Path $tmpdir "node_modules\@neutralinojs\lib\dist\neutralino.js") $Client -Force
        } finally {
            Pop-Location
        }
    }
    if (-not (Test-Path $WinBin)) { throw "neutralino-win_x64.exe missing after download" }
    if (-not (Test-Path $Client) -or (Get-Item $Client).Length -lt 1000) {
        throw "neutralino.js client missing after download"
    }
}

$Exe = Join-Path $Root "dist\AiPhone.exe"
if ($ShellOnly) {
    if (-not (Test-Path $Exe)) {
        throw "ShellOnly requires existing $Exe — run a full build first"
    }
    Write-Host "ShellOnly: reusing $Exe"
} else {
    Write-Host "Ensuring build + runtime deps..."
    python -c "import PyInstaller, dotenv" 2>$null
    if ($LASTEXITCODE -ne 0) {
        python -m pip install -q -r requirements-runtime.txt pyinstaller
    }

    # Remove old onedir output so it doesn't confuse deploy
    $OldDir = Join-Path $Root "dist\AiPhone"
    if (Test-Path $OldDir) {
        Write-Host "Removing old folder build dist\AiPhone ..."
        Remove-Item -Recurse -Force $OldDir
    }

    Write-Host "Running PyInstaller (onefile, windowless)..."
    python -m PyInstaller --noconfirm --clean AiPhone.spec
    if (-not (Test-Path $Exe)) {
        throw "Build failed: $Exe not found"
    }
}

Copy-Item (Join-Path $Root ".env.example") (Join-Path $Root "dist\.env.example") -Force
$LocalEnv = Join-Path $Root ".env"
if (Test-Path $LocalEnv) {
    Copy-Item $LocalEnv (Join-Path $Root "dist\.env") -Force
    Write-Host "Copied local .env into dist\ (keep private)."
}

Ensure-NeutralinoBinaries

Write-Host "Building Neutralino shell..."
Push-Location (Join-Path $Root "desktop")
try {
    # Without --release: skip neu's extra distribution zip (we pack our own).
    neu build 2>&1
    if ($LASTEXITCODE -ne 0) { throw "neu build failed with exit $LASTEXITCODE" }
} finally {
    Pop-Location
}

$NeuDist = Join-Path $Root "desktop\dist\telefon"
$NeuExe = Join-Path $NeuDist "telefon-win_x64.exe"
$NeuRes = Join-Path $NeuDist "resources.neu"
if (-not (Test-Path $NeuExe)) {
    # newer/older neu naming fallbacks
    $cand = Get-ChildItem $NeuDist -Filter "*.exe" -ErrorAction SilentlyContinue | Select-Object -First 1
    if ($cand) { $NeuExe = $cand.FullName }
}
if (-not (Test-Path $NeuExe)) { throw "Neutralino exe not found under $NeuDist" }
if (-not (Test-Path $NeuRes)) { throw "resources.neu not found under $NeuDist" }

$Portable = Join-Path $Root "dist\telefon-portable"
if (Test-Path $Portable) { Remove-Item -Recurse -Force $Portable }
New-Item -ItemType Directory -Force -Path (Join-Path $Portable "logs") | Out-Null

Copy-Item $NeuExe (Join-Path $Portable "telefon.exe") -Force
Copy-Item $NeuRes (Join-Path $Portable "resources.neu") -Force
$TrayIcon = Join-Path $Root "desktop\resources\icons\trayIcon.png"
if (Test-Path $TrayIcon) {
    Copy-Item $TrayIcon (Join-Path $Portable "trayIcon.png") -Force
}
Copy-Item $Exe (Join-Path $Portable "AiPhone.exe") -Force
Copy-Item (Join-Path $Root "dist\.env.example") (Join-Path $Portable ".env.example") -Force
if (Test-Path (Join-Path $Root "dist\.env")) {
    Copy-Item (Join-Path $Root "dist\.env") (Join-Path $Portable ".env") -Force
}

# Windows-only extras (WebView2 loader etc). Skip linux/mac neu binaries — they bloat the zip.
$skipNeu = @(
    (Split-Path $NeuExe -Leaf),
    "resources.neu",
    "telefon-linux_arm64",
    "telefon-linux_armhf",
    "telefon-linux_x64",
    "telefon-mac_arm64",
    "telefon-mac_universal",
    "telefon-mac_x64"
)
Get-ChildItem $NeuDist -File | Where-Object {
    $_.Name -notin $skipNeu -and $_.Name -notmatch '^telefon-(linux|mac)'
} | ForEach-Object {
    Copy-Item $_.FullName (Join-Path $Portable $_.Name) -Force
}

$version = "1.0.0"
$configPath = Join-Path $Root "desktop\neutralino.config.json"
if (Test-Path $configPath) {
    try {
        $raw = [System.IO.File]::ReadAllText($configPath)
        $cfg = $raw | ConvertFrom-Json
        if ($cfg.version) { $version = [string]$cfg.version }
    } catch { }
}

$Zip = Join-Path $Root "dist\telefon.zip"
Write-Host "Packing telefon.zip (fast store for binaries)..."
$zipJsonLine = python (Join-Path $Root "scripts\make_telefon_zip.py") 2>&1 | Tee-Object -Variable zipOut | Select-Object -Last 1
if ($LASTEXITCODE -ne 0) { throw "zip failed: $zipOut" }
$zipMeta = $zipJsonLine | ConvertFrom-Json
$hash = [string]$zipMeta.sha256

$manifest = [ordered]@{
    version     = $version
    sha256      = $hash
    url         = "$UpdateBase/telefon.zip"
    publishedAt = (Get-Date).ToUniversalTime().ToString("o")
}
$ManifestPath = Join-Path $Root "dist\update.json"
$manifestJson = ($manifest | ConvertTo-Json -Depth 5)
# utf8 no BOM — avoids Neutralino/client parse issues
[System.IO.File]::WriteAllText($ManifestPath, $manifestJson)

# Local portable folder: mark current build as installed
$state = [ordered]@{
    sha256    = $hash
    version   = $version
    url       = $manifest.url
    checkedAt = $manifest.publishedAt
}
[System.IO.File]::WriteAllText(
    (Join-Path $Portable "update-state.json"),
    ($state | ConvertTo-Json -Depth 5)
)

# Also stage a launcher copy name for manual / Update URL hosting
$DistTelefonExe = Join-Path $Root "dist\telefon.exe"
Copy-Item (Join-Path $Portable "telefon.exe") $DistTelefonExe -Force

$sizeMb = [math]::Round((Get-Item $Exe).Length / 1MB, 1)
$zipMb = [math]::Round((Get-Item $Zip).Length / 1MB, 1)
Write-Host ""
Write-Host "Done:"
Write-Host "  Backend : $Exe ($sizeMb MB)"
Write-Host "  Portable: $Portable"
Write-Host "  Zip     : $Zip ($zipMb MB)"
Write-Host "  Manifest: $ManifestPath"
Write-Host "  SHA-256 : $hash"
Write-Host "  Check URL: $UpdateUrl"
Write-Host ""

if ($SkipUpload) {
    Write-Host "SkipUpload: not publishing to SFTP."
} else {
    Publish-TelefonUpdate
}

Write-Host ""
Write-Host "Public check/download:"
Write-Host "  $UpdateBase/update.json"
Write-Host "  $UpdateBase/telefon.zip"
Write-Host "  $UpdateUrl"
Write-Host ""
Write-Host "Server install: unzip telefon.zip, put .env beside telefon.exe, run telefon.exe"
Write-Host "First Enable (or auto-start) runs AiPhone.exe --no-autostart; shell owns login autostart."
