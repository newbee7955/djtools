#requires -Version 5.1
[CmdletBinding()]
param(
    [ValidateSet('all','host','runtime','knowledge-base','file-workspace','markdown-editor','dev-toys','settings','video-downloader','samba-manager','time-album')]
    [string]$Plugin = 'all',
    [switch]$SkipTests,
    [switch]$UpgradeSample
)
$ErrorActionPreference = 'Stop'
$oldKey = $env:DJ_VERIFY_KEY
$oldPath = $env:Path
Push-Location $PSScriptRoot
function Invoke-DoujiaoCargo {
    & cargo @args
    if ($LASTEXITCODE -ne 0) { throw "cargo $args failed" }
}
function Invoke-DoujiaoTool {
    param([string]$Exe, [string[]]$Parameters)
    $prev = $ErrorActionPreference
    $ErrorActionPreference = 'Continue'
    try {
        $result = & $Exe @Parameters 2>&1 | Out-String
        if ($LASTEXITCODE -ne 0) { throw "$Exe $Parameters returned $LASTEXITCODE. $result" }
        return $result
    } finally {
        $ErrorActionPreference = $prev
    }
}
# Only the UI SDK, renderer and native view use dynamic Rust linkage. Keep
# controllers, the management host and the sandbox workers self-contained.
function Invoke-DoujiaoUi {
    param([string]$Mode, [string]$Operation='build')
    $prior = $env:RUSTC_WORKSPACE_WRAPPER
    try {
        $env:RUSTC_WORKSPACE_WRAPPER = $wrapper
        $features = ($Mode.Split(',') | ForEach-Object { "dj-plugin-window/$_" }) -join ','
        $flags = @($Operation,'--release','--locked','-p','dj-gpui','-p','dj-ui','-p','dj-plugin-window','--no-default-features','--features',$features)
        if ($Operation -eq 'test') { $flags += @('--lib','--bins') }
        Invoke-DoujiaoCargo @flags
    } finally { $env:RUSTC_WORKSPACE_WRAPPER=$prior }
}
try {
    if (!(Get-Command fxc.exe -ErrorAction SilentlyContinue)) {
        $sdk = Get-ChildItem -Path 'C:\Program Files (x86)\Windows Kits\10\bin\*\x64\fxc.exe' -File |
            Sort-Object FullName -Descending | Select-Object -First 1
        if (!$sdk) { throw 'Windows SDK fxc.exe is required' }
        $env:Path = "$($sdk.DirectoryName);$env:Path"
    }
    $modes = [ordered]@{'knowledge-base'='knowledge'; 'file-workspace'='files'; 'markdown-editor'='markdown'; 'dev-toys'='tools'; 'settings'='settings'; 'video-downloader'='downloader'; 'samba-manager'='samba'; 'time-album'='album'}
    $target = if ($env:CARGO_TARGET_DIR) { [IO.Path]::GetFullPath($env:CARGO_TARGET_DIR) } else { Join-Path $PSScriptRoot 'target' }
    $nativeTarget = if ($env:DJ_HOST_TARGET) { $env:DJ_HOST_TARGET } else { Join-Path $target 'host' }
    $env:DJ_VERIFY_KEY = (Invoke-DoujiaoCargo run --release --locked -q -p xtask '--' public-key).Trim()
    if ($env:DJ_VERIFY_KEY -notmatch '^[a-f0-9]{64}$') { throw 'Missing public key' }
    $core = "$nativeTarget/release/dj-core.exe"
    $pack = "$nativeTarget/release/dj-pack.exe"
    $dest = "$PSScriptRoot/dist"
    $signed = "$dest/Preview9-Packages"
    New-Item -ItemType Directory -Force -Path $signed | Out-Null
    $bins = @('--bin','dj-pack')
    if ($Plugin -in 'all','host') { $bins += @('--bin','dj-core') }
    Invoke-DoujiaoCargo build --locked --release --manifest-path native/Cargo.toml --target-dir $nativeTarget @bins
    if (!$SkipTests) {
        & "$PSScriptRoot/tests/native-split.ps1"
        Invoke-DoujiaoCargo test --manifest-path native/Cargo.toml --locked --target-dir $nativeTarget
    }
    $appName = 'Doujiao2-Preview9'
    $export = "$dest/$appName-win-x64"
    $base = "$export/$appName"
    if ($Plugin -in 'all','host') {
        New-Item -ItemType Directory -Force -Path "$base/plugins" | Out-Null
        Copy-Item -LiteralPath $core -Destination "$base/dj-core.exe" -Force
        Copy-Item -LiteralPath $core -Destination "$dest/dj-core-preview9.exe" -Force
        if ($Plugin -eq 'host') { Write-Host "Host  $dest/dj-core-preview9.exe"; return }
    }
    $runtime='runtime/2.1.0'
    $wrapper=Join-Path $PSScriptRoot 'build/ui-rustc.exe'
    $kit="$target/release/dj_gpui_v1.dll"
    if ($Plugin -notin 'file-workspace','dev-toys') {
        if (!(Test-Path -LiteralPath $wrapper) -or
            (Get-Item -LiteralPath tools/ui-rustc.rs).LastWriteTime -gt (Get-Item -LiteralPath $wrapper).LastWriteTime) {
            & rustc --edition=2021 tools/ui-rustc.rs -o $wrapper
            if ($LASTEXITCODE) { throw 'UI compiler wrapper build failed' }
        }
    }
    if ($Plugin -in 'all','runtime') {
        Invoke-DoujiaoUi 'markdown'
        $std = @(Get-ChildItem -Path (Join-Path (rustc --print target-libdir) 'std-*.dll'))
        if ($std.Count -ne 1) { throw 'Expected the matching Rust std DLL' }
        $stdlib=$std[0].Name
        New-Item -ItemType Directory -Force -Path "$base/$runtime" | Out-Null
        Copy-Item -LiteralPath "$target/release/dj-ui.exe",$kit,$std[0].FullName -Destination "$base/$runtime" -Force
        Invoke-DoujiaoTool $pack @("$PSScriptRoot/build/local.key",'--runtime',"$base/$runtime",'2.1.0') | Out-Null
        if ($Plugin -eq 'runtime') { Write-Host "Runtime $base/$runtime"; return }
    }
    if ($Plugin -in 'all','knowledge-base','markdown-editor','dev-toys') {
        Invoke-DoujiaoCargo run --release --locked -q -p xtask '--' workers $Plugin
    }
    $files = @()
    foreach ($id in $modes.Keys) {
        if ($Plugin -notin 'all',$id) { continue }
        $mode = $modes[$id]
        $meta = "$PSScriptRoot/plugins/$id/app.json"
        $data = Get-Content -Encoding UTF8 $meta -Raw | ConvertFrom-Json
        if ($data.id -ne $id) { throw "ID mismatch for $id" }
        $parts = @()
        $versions = switch ($mode) { 'knowledge' {'2.0.1'} 'markdown' {'2.0.0'} 'tools' {'2.0.0';'2.0.1'} }
        foreach ($v in $versions) {
            $parts += "$PSScriptRoot/build/bundled/$id-$v.djp", "$PSScriptRoot/build/bundled/$id-$v.djp.sig"
        }
        $rich = $mode -in 'knowledge','markdown','settings','downloader','samba','album'
        $binary=if($rich){'dj-plugin-service'}else{'dj-panel'}
        if ($rich) { $parts += "$target/release/view.dll" }
        $editions = @($false)
        if ($UpgradeSample) { $editions += $true }
        foreach ($sample in $editions) {
            $features=if ($sample) { "$mode,sample" } else { $mode }
            $data = Get-Content -Encoding UTF8 -LiteralPath $meta -Raw | ConvertFrom-Json
            if ($sample) {
                $data.version = '2.4.1'
                $data.summary += '  ·  2.4.1 独立升级测试版'
            }
            if ($rich) {
                Invoke-DoujiaoUi $features
                $abi=(Get-FileHash -LiteralPath $kit).Hash.ToLowerInvariant()
                $deployed="$base/$runtime/dj_gpui_v1.dll"
                if ((Test-Path -LiteralPath $deployed) -and (Get-FileHash -LiteralPath $deployed).Hash -ne $abi) {
                    throw 'GPUI SDK mismatch. Build with the same UI SDK or release a compatible runtime.'
                }
                $data.runtime | Add-Member -NotePropertyName abi -NotePropertyValue $abi
            }
            $manifest="$PSScriptRoot/build/app-$id-$($data.version).json"
            [IO.File]::WriteAllText($manifest, ($data | ConvertTo-Json -Depth 5), [Text.UTF8Encoding]::new($false))
            Invoke-DoujiaoCargo build --release --locked -p $binary --no-default-features --features $features
            $output="$signed/$id-$($data.version).djn"
            $params=@("$PSScriptRoot/build/local.key",$manifest,"$target/release/$binary.exe",$output)+$parts
            Invoke-DoujiaoTool $pack $params | Out-Null
            Write-Host "Packaged  $output"
            if ($Plugin -eq 'all' -and !$sample) {
                Copy-Item -LiteralPath $output -Destination "$base/plugins/" -Force
                $files += "plugins/$([IO.Path]::GetFileName($output))"
            }
        }
    }
    if ($Plugin -ne 'all') { return }
    if (!$SkipTests) {
        Invoke-DoujiaoCargo test --locked --release --workspace --exclude dj-gpui --exclude dj-ui --exclude dj-plugin-window
        foreach ($mode in 'knowledge','markdown','settings','downloader','samba','album') {
            Invoke-DoujiaoUi $mode 'test'
            if ($mode -ne 'knowledge') {
                Invoke-DoujiaoCargo test --release --locked -p dj-plugin-service --no-default-features --features $mode
            }
        }
        Invoke-DoujiaoCargo test --release --locked -p dj-panel --no-default-features --features tools
    }
    Copy-Item -LiteralPath README.md -Destination $base -Force
    $deps = Invoke-DoujiaoCargo tree --locked -e normal --prefix none --workspace -f '{p} {l}'
    $depsLines = ($deps | Where-Object { $_ -notmatch '^dj-|xtask' } | ForEach-Object { $_ -replace ' \(\*\)$','' } | Sort-Object -Unique) -join "`r`n"
    [IO.File]::WriteAllText("$base/dependencies.txt", "$depsLines`r`n", [Text.UTF8Encoding]::new($false))
    Set-Content -LiteralPath "$base/version.txt" -Value '2.0.0-preview.9' -Encoding ascii -NoNewline
    $files += "$runtime/dj-ui.exe","$runtime/dj_gpui_v1.dll","$runtime/$stdlib","$runtime/ui.sig",'dj-core.exe' ,'README.md','dependencies.txt','version.txt'
    $sums = foreach ($file in $files) {
        $hash = Get-FileHash -LiteralPath "$base/$file" -Algorithm SHA256
        "$($hash.Hash)  $file"
    }
    $sums | Set-Content "$base/SHA256SUMS.txt" -Encoding ascii
    Invoke-DoujiaoTool "$base/dj-core.exe" @('--self-test','--batch') | Out-Null
    if (!$SkipTests) {
        & "$PSScriptRoot/tests/portable.ps1" -Base $base -Packages $signed
        $oldFixture = $env:DJ_PORTABLE_FIXTURE
        try {
            $env:DJ_PORTABLE_FIXTURE = "$base/dj-core.exe"
            Invoke-DoujiaoCargo test --manifest-path native/Cargo.toml --locked --target-dir $nativeTarget --test activation '--' --ignored
        } finally {
            $env:DJ_PORTABLE_FIXTURE = $oldFixture
        }
    }
    Add-Type -AssemblyName System.IO.Compression.FileSystem
    $tmp = "$export-$([guid]::NewGuid().ToString('N')).tmp"
    $zip = [IO.Compression.ZipFile]::Open($tmp,'Create')
    try {
        foreach ($file in $files + 'SHA256SUMS.txt') {
            [IO.Compression.ZipFileExtensions]::CreateEntryFromFile($zip,"$base/$file","$appName/$file") | Out-Null
        }
    } finally { $zip.Dispose() }
    Move-Item -LiteralPath $tmp -Destination "$export.zip" -Force
    Get-FileHash -LiteralPath "$export.zip" -Algorithm SHA256
} finally {
    $env:DJ_VERIFY_KEY = $oldKey
    $env:Path = $oldPath
    Pop-Location
}
