# Run from a Visual Studio MSVC / Windows SDK build environment.
[CmdletBinding()]
param([switch]$SkipTests)
$ErrorActionPreference = 'Stop'
$oldPin = $env:DJ_VERIFY_KEY
$oldPath = $env:PATH
Push-Location $PSScriptRoot
function Invoke-DjCargo {
    & cargo @args
    if ($LASTEXITCODE -ne 0) { throw "cargo $args failed" }
}
try {
    if (!(Get-Command fxc.exe -ErrorAction SilentlyContinue)) {
        $sdk = Get-ChildItem -Path 'C:\Program Files (x86)\Windows Kits\10\bin\*\x64\fxc.exe' -File |
            Sort-Object FullName -Descending | Select-Object -First 1
        if (!$sdk) { throw 'Install the Windows SDK with fxc.exe.' }
        $env:Path = "$($sdk.DirectoryName);$env:Path"
    }
    $target = if ($env:CARGO_TARGET_DIR) { $env:CARGO_TARGET_DIR } else { Join-Path $PSScriptRoot 'target' }
    $output = Join-Path $PSScriptRoot 'dist\Doujiao2-Preview3-win-x64'
    $app = Join-Path $output 'Doujiao2-Preview3'
    $bundles = @('dev-toys-2.0.0','dev-toys-2.0.1','knowledge-base-2.0.0','markdown-editor-2.0.0')
    New-Item -Path "$app\bundled" -ItemType Directory -Force | Out-Null
    $env:DJ_VERIFY_KEY = (Invoke-DjCargo run -q --locked -p xtask -- public-key).Trim()
    if ($env:DJ_VERIFY_KEY -notmatch '^[a-f0-9]{64}$') { throw 'Missing dev public key.' }
    Invoke-DjCargo run -q --locked -p xtask -- plugin pack dev-toys --target x86_64-pc-windows-msvc
    Invoke-DjCargo build --release --locked -p dj-core -p dj-desktop
    if (!$SkipTests) {
        Invoke-DjCargo test --release --locked -p dj-desktop -p dj-core -p dj-markdown
        Invoke-DjCargo test --locked --workspace --exclude dj-desktop --exclude dj-core --exclude dj-markdown
        Invoke-DjCargo run -q --locked -p xtask -- plugin run dev-toys --profile fixture-check
    }
    foreach ($name in 'dj-core.exe', 'dj-desktop.exe') {
        Copy-Item -LiteralPath "$target\release\$name" -Destination $app -Force
    }
    foreach ($v in $bundles) {
        foreach ($ext in '.djp','.djp.sig') {
            Copy-Item -LiteralPath "build\bundled\$v$ext" -Destination "$app\bundled" -Force
        }
    }
    Copy-Item -LiteralPath 'README.md' -Destination $app -Force
    $deps = Invoke-DjCargo tree --locked -e normal --prefix none -p dj-core -p dj-desktop -p dj-dev-toys -p dj-documents -f '{p} {l}'
    $deps | Where-Object {$_ -notmatch '^dj-' } | ForEach-Object { $_ -replace ' \(\*\)$','' } | Sort-Object -Unique | Set-Content "$app\dependencies.txt" -Encoding utf8
    $smoke = & "$app\dj-core.exe" --self-test 2>&1 | Out-String
    if ($LASTEXITCODE -ne 0) { throw "Packaged self-test failed ($LASTEXITCODE) $smoke" }
    Set-Content -LiteralPath "$app\version.txt" -Value '2.0.0-preview.3' -Encoding ascii -NoNewline
    $files = @("$app\version.txt","$app\dj-core.exe","$app\dj-desktop.exe","$app\README.md","$app\dependencies.txt") + @(
        foreach ($v in $bundles) { "$app\bundled\$v.djp"; "$app\bundled\$v.djp.sig" }
    )
    Get-FileHash -LiteralPath $files -Algorithm SHA256 | ForEach-Object { "$($_.Hash)  $($_.Path.Substring($app.Length+1))" } |
        Set-Content "$app\SHA256SUMS.txt" -Encoding ascii
    Add-Type -AssemblyName System.IO.Compression.FileSystem
    $tmp = "$app-$([guid]::NewGuid().ToString('N')).tmp"
    $zip = [System.IO.Compression.ZipFile]::Open($tmp, 'Create')
    try {
        foreach ($path in $files + @("$app\SHA256SUMS.txt")) {
            [System.IO.Compression.ZipFileExtensions]::CreateEntryFromFile($zip,$path,('Doujiao2-Preview3/' + $path.Substring($app.Length+1).Replace('\','/'))) | Out-Null
        }
    } finally { $zip.Dispose() }
    Move-Item -LiteralPath $tmp -Destination "$output.zip" -Force
    Write-Host "Ready: $app\dj-core.exe"
} finally {
    $env:DJ_VERIFY_KEY = $oldPin
    $env:PATH = $oldPath
    Pop-Location
}
