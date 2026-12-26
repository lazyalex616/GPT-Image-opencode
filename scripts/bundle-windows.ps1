# Import only in the ephemeral signing job. The PFX and password never appear in a command line.
$ErrorActionPreference = 'Stop'
$cert = $null
$pfx = Join-Path $env:RUNNER_TEMP 'desktop-signing.pfx'
Push-Location desktop/app
try {
  if (-not $env:WINDOWS_CERTIFICATE -and -not $env:WINDOWS_CERTIFICATE_PASSWORD) {
    Write-Output 'Unsigned test build.'
    npm run tauri -- bundle --ci --bundles nsis,msi --no-sign
  } else {
    if (-not $env:WINDOWS_CERTIFICATE -or -not $env:WINDOWS_CERTIFICATE_PASSWORD) { throw 'Incomplete signing configuration' }
    [IO.File]::WriteAllBytes($pfx, [Convert]::FromBase64String($env:WINDOWS_CERTIFICATE))
    $password = ConvertTo-SecureString $env:WINDOWS_CERTIFICATE_PASSWORD -AsPlainText -Force
    $env:WINDOWS_CERTIFICATE = $null
    $env:WINDOWS_CERTIFICATE_PASSWORD = $null
    $cert = Import-PfxCertificate -FilePath $pfx -CertStoreLocation Cert:\CurrentUser\My -Password $password | Where-Object HasPrivateKey
    if (@($cert).Count -ne 1) { throw 'Expected one signing identity' }
    $file = Join-Path $env:RUNNER_TEMP 'signing.json'
    @{bundle=@{windows=@{certificateThumbprint=$cert.Thumbprint;digestAlgorithm='sha256';timestampUrl='http://timestamp.digicert.com'}}} | ConvertTo-Json -Depth 4 | Set-Content -LiteralPath $file -Encoding utf8NoBOM
    'DESKTOP_SIGNED=true' | Out-File -FilePath $env:GITHUB_ENV -Append -Encoding utf8
    npm run tauri -- bundle --ci --bundles nsis,msi --config $file
  }
  if ($LASTEXITCODE) { throw "Windows bundler failed ($LASTEXITCODE)" }
} finally {
  if (Test-Path -LiteralPath $pfx) { Remove-Item -LiteralPath $pfx }
  foreach ($item in $cert) { Remove-Item -LiteralPath $item.PSPath -DeleteKey }
  Pop-Location
}
