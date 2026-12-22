#requires -Version 7.2
[CmdletBinding()]
param(
    [switch]$InitializeKey,
    [switch]$Beta,
    [string]$ServerUrl,
    [string]$Sdk = $env:ANDROID_HOME,
    [string]$BuildTools = "35.0.0",
    [switch]$Offline
)
$ErrorActionPreference = 'Stop'
if (-not $IsWindows) { throw 'This script uses Windows DPAPI.' }
$android = Split-Path -Parent $PSScriptRoot
$tools = Join-Path $Sdk "build-tools/$BuildTools"
$variant = if ($Beta) { 'beta' } else { 'release' }
$taskName = if ($Beta) { 'Beta' } else { 'Release' }
$keyAlias = if ($Beta) { 'remotepocket-beta' } else { 'remotepocket' }
$commonName = if ($Beta) { 'RemotePocket Beta' } else { 'RemotePocket' }
$applicationId = if ($Beta) { 'com.ercoliconsulting.mydesk.beta' } else { 'com.ercoliconsulting.mydesk' }
if ($Beta -and $ServerUrl) { throw 'The Beta origin is defined in the beta build type.' }
$keys = Join-Path $HOME $(if ($Beta) { '.android/RemotePocketBeta' } else { '.android/RemotePocket' })
$store = Join-Path $keys 'release.p12'
$secret = Join-Path $keys 'release.password.dpapi'
$apkDir = Join-Path $android "app/build/outputs/apk/$variant"
$unsigned = Join-Path $apkDir "app-$variant-unsigned.apk"
$signed = Join-Path $apkDir $(if ($Beta) { 'RemotePocket-Beta.apk' } else { 'RemotePocket.apk' })
$publish = if ($Beta) { Join-Path $apkDir 'publish' } else { Join-Path $android '../Server/downloads/android' }

function Invoke-Checked([string]$Program, [string[]]$Arguments) {
    & $Program @Arguments
    if ($LASTEXITCODE -ne 0) { throw "$Program exited with code $LASTEXITCODE" }
}

if ($InitializeKey -and (Test-Path -LiteralPath $keys)) {
    throw 'Signing directory already exists. Omit -InitializeKey to reuse it.'
}
if (!$InitializeKey -and (!(Test-Path -LiteralPath $store) -or !(Test-Path -LiteralPath $secret))) {
    throw 'Restore the signing key and password, or use -InitializeKey for the first release only.'
}

Push-Location $android
try {
    $tasks = @(":app:assemble$taskName", ":app:test${taskName}UnitTest")
    if ($Offline) { $tasks += '--offline' }
    if ($ServerUrl) { $tasks += "-PremotePocketServerUrl=$ServerUrl" }
    Invoke-Checked '.\gradlew.bat' $tasks
    $config = Get-Content -Raw "app/build/generated/source/buildConfig/$variant/com/ercoliconsulting/mydesk/BuildConfig.java"
    if ($config -cnotmatch 'DEFAULT_SERVER_URL = "(https://[^"]+)";') { throw 'Missing server URL' }
    $origin = $Matches[1]
    if ($Beta -and $origin -cne 'https://test.remotepocket.ercoliconsulting.eu') { throw 'Unexpected Beta server URL' }
    $badging = Invoke-Checked "$tools/aapt.exe" @('dump', 'badging', $unsigned)
    if ($badging -match '^application-debuggable' -or
        $badging[0] -cnotmatch "^package: name='$([regex]::Escape($applicationId))' versionCode='(\d+)' versionName='(\d+\.\d+\.\d+)'") {
        throw 'Unexpected application ID, version or debuggable APK'
    }
    $code = [int]$Matches[1]
    $version = $Matches[2]
    Invoke-Checked "$tools/zipalign.exe" @('-c', '4', $unsigned)
    if ($InitializeKey) {
        New-Item -ItemType Directory -Path $keys | Out-Null
        $user = [Security.Principal.WindowsIdentity]::GetCurrent().Name
        Invoke-Checked icacls.exe @($keys, '/inheritance:r', '/grant:r', ($user + ':(OI)(CI)F'))
        $env:RP_SIGN_PASS = [Convert]::ToBase64String([Security.Cryptography.RandomNumberGenerator]::GetBytes(36))
        ConvertTo-SecureString $env:RP_SIGN_PASS -AsPlainText -Force | ConvertFrom-SecureString |
            Set-Content -LiteralPath $secret -NoNewline
        Invoke-Checked keytool.exe @('-genkeypair', '-storetype', 'PKCS12', '-keyalg', 'RSA', '-keysize', '4096',
            '-sigalg', 'SHA256withRSA', '-validity', '12000', '-dname', "CN=$commonName, O=Ercoli Consulting",
            '-alias', $keyAlias, '-keystore', $store, '-storepass:env', 'RP_SIGN_PASS')
    }
    $password = Get-Content -Raw -LiteralPath $secret | ConvertTo-SecureString
    $env:RP_SIGN_PASS = ConvertFrom-SecureString $password -AsPlainText
    Invoke-Checked "$tools/apksigner.bat" @('sign', '--ks', $store, '--ks-key-alias', $keyAlias,
        '--ks-pass', 'env:RP_SIGN_PASS', '--out', $signed, $unsigned)
    $certs = Invoke-Checked "$tools/apksigner.bat" @('verify', '--verbose', '--print-certs', $signed)
    $digest = $certs | Where-Object { $_ -match '^Signer #1 certificate SHA-256 digest:' }
    if ($digest -cnotmatch ' ([a-f0-9]{64})$') { throw 'Cannot read signing certificate fingerprint' }
    $release = [ordered]@{
        version = $version
        version_code = $code
        server_url = $origin
        sha256 = (Get-FileHash -LiteralPath $signed -Algorithm SHA256).Hash.ToLowerInvariant()
        signer_sha256 = $Matches[1]
    }
    New-Item -ItemType Directory -Path $publish -Force | Out-Null
    Copy-Item -LiteralPath $signed -Destination "$publish/RemotePocket.apk.tmp"
    $release | ConvertTo-Json | Set-Content -Encoding utf8NoBOM -LiteralPath "$publish/release.json.tmp"
    Move-Item -LiteralPath "$publish/RemotePocket.apk.tmp" -Destination "$publish/RemotePocket.apk" -Force
    Move-Item -LiteralPath "$publish/release.json.tmp" -Destination "$publish/release.json" -Force
    $release | ConvertTo-Json
} finally {
    Remove-Item -LiteralPath Env:RP_SIGN_PASS -ErrorAction SilentlyContinue
    Pop-Location
}
