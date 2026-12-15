# Installs the standalone `filecoin` CLI executable on Windows (x64).
#
# Usage:
#   powershell -c "irm https://api.filecoin.io/install.ps1 | iex"
#
# Environment variables:
#   FILECOIN_INSTALL_DIR       Target directory (default: %USERPROFILE%\.local\bin)
#   FILECOIN_VERSION           Install a specific version (for example 0.9.0)
#   FILECOIN_MANIFEST_URL      Override manifest URL (default: https://api.filecoin.io/latest.json)
#   FILECOIN_RELEASES_BASE_URL Override GitHub release download base URL
#   FILECOIN_NO_MODIFY_PATH    Set to 1 to skip updating the User PATH

& {
  Set-StrictMode -Version Latest
  $ErrorActionPreference = 'Stop'
  $ProgressPreference = 'SilentlyContinue'

  # Windows PowerShell 5.1 may default to TLS 1.0/1.1; require TLS 1.2+.
  if (-not $PSVersionTable.ContainsKey('PSEdition') -or $PSVersionTable['PSEdition'] -ne 'Core') {
    [Net.ServicePointManager]::SecurityProtocol = [Net.ServicePointManager]::SecurityProtocol -bor [Net.SecurityProtocolType]::Tls12
  }

  function Fail([string]$Message) {
    throw "error: $Message"
  }

  function Assert-SafeUrl([string]$Url) {
    $uri = $null
    if (-not [Uri]::TryCreate($Url, [UriKind]::Absolute, [ref]$uri)) {
      Fail "refusing invalid download URL: $Url"
    }
    if (-not [string]::IsNullOrEmpty($uri.UserInfo)) {
      Fail "refusing download URL with userinfo: $Url"
    }
    if ($uri.Scheme -eq 'https') {
      return
    }
    if ($uri.Scheme -eq 'http' -and ($uri.Host -eq '127.0.0.1' -or $uri.Host -eq 'localhost')) {
      return
    }
    Fail "refusing non-HTTPS download URL: $Url"
  }

  function Assert-Sha256Format([string]$Hash) {
    if ($Hash -cnotmatch '^[0-9a-f]{64}$') {
      Fail "invalid SHA-256 checksum: $Hash"
    }
  }

  # Hash with .NET directly so an inherited PowerShell 7 PSModulePath cannot
  # break module autoloading in Windows PowerShell 5.1.
  function Get-FileSha256([string]$Path) {
    $stream = [System.IO.File]::OpenRead($Path)
    try {
      $sha = [System.Security.Cryptography.SHA256]::Create()
      try {
        return ([BitConverter]::ToString($sha.ComputeHash($stream)) -replace '-', '').ToLowerInvariant()
      } finally {
        $sha.Dispose()
      }
    } finally {
      $stream.Dispose()
    }
  }

  function Get-Utf8Text([string]$Url, [hashtable]$Headers = @{}) {
    $resp = Invoke-WebRequest -UseBasicParsing -Uri $Url -Headers $Headers
    if ($resp.Content -is [byte[]]) {
      return [System.Text.Encoding]::UTF8.GetString($resp.Content)
    }
    return [string]$resp.Content
  }

  function Get-JsonProperty([object]$Object, [string]$Name) {
    if ($null -eq $Object) {
      return $null
    }
    $prop = $Object.PSObject.Properties[$Name]
    if ($null -eq $prop) {
      return $null
    }
    return $prop.Value
  }

  function Normalize-PathEntry([string]$Entry) {
    return $Entry.Trim().TrimEnd('\', '/')
  }

  function Broadcast-EnvironmentChange {
    try {
      $signature = @'
[DllImport("user32.dll", SetLastError = true, CharSet = CharSet.Auto)]
public static extern IntPtr SendMessageTimeout(
  IntPtr hWnd, uint Msg, UIntPtr wParam, string lParam,
  uint fuFlags, uint uTimeout, out UIntPtr lpdwResult);
'@
      if (-not ('FilecoinInstaller.NativeMethods' -as [type])) {
        Add-Type -Namespace 'FilecoinInstaller' -Name 'NativeMethods' -MemberDefinition $signature | Out-Null
      }
      $result = [UIntPtr]::Zero
      [void][FilecoinInstaller.NativeMethods]::SendMessageTimeout(
        [IntPtr]0xffff, 0x001A, [UIntPtr]::Zero, 'Environment', 0x0002, 5000, [ref]$result
      )
    } catch {
      # Best-effort broadcast; new terminals still read the registry on start.
    }
  }

  function Get-FilecoinTarget {
    if ((Test-Path -Path 'variable:IsWindows') -and -not $IsWindows) {
      Fail 'this installer is for Windows; on macOS and Linux run: curl -fsSL https://api.filecoin.io/install | sh'
    }

    $arch = $null
    try {
      $arch = [System.Runtime.InteropServices.RuntimeInformation]::OSArchitecture.ToString()
    } catch {
      $arch = $null
    }

    if ([string]::IsNullOrWhiteSpace($arch)) {
      if (-not [string]::IsNullOrWhiteSpace($env:PROCESSOR_ARCHITEW6432)) {
        $arch = $env:PROCESSOR_ARCHITEW6432
      } else {
        $arch = $env:PROCESSOR_ARCHITECTURE
      }
    }

    if ([string]::IsNullOrWhiteSpace($arch)) {
      Fail 'could not detect Windows CPU architecture'
    }

    switch ($arch.ToUpperInvariant()) {
      'X64' { return 'windows-x64' }
      'AMD64' { return 'windows-x64' }
      default {
        Fail "unsupported Windows CPU architecture: $arch. Standalone Windows binaries currently support x64 only; download filecoin-windows-x64.exe from GitHub Releases or install via npm (npm install --global filecoin)"
      }
    }
  }

  $manifestUrl = if (-not [string]::IsNullOrWhiteSpace($env:FILECOIN_MANIFEST_URL)) {
    $env:FILECOIN_MANIFEST_URL
  } else {
    'https://api.filecoin.io/latest.json'
  }

  $releasesBaseUrl = if (-not [string]::IsNullOrWhiteSpace($env:FILECOIN_RELEASES_BASE_URL)) {
    $env:FILECOIN_RELEASES_BASE_URL.TrimEnd('/')
  } else {
    'https://github.com/filecoin-project/agents/releases/download'
  }

  $defaultHome = if (-not [string]::IsNullOrWhiteSpace($env:USERPROFILE)) {
    $env:USERPROFILE
  } else {
    $HOME
  }

  if ([string]::IsNullOrWhiteSpace($env:FILECOIN_INSTALL_DIR)) {
    if ([string]::IsNullOrWhiteSpace($defaultHome)) {
      Fail 'could not determine user home directory; set FILECOIN_INSTALL_DIR explicitly'
    }
    $installDir = Join-Path (Join-Path $defaultHome '.local') 'bin'
  } else {
    $installDir = $env:FILECOIN_INSTALL_DIR
  }

  $target = Get-FilecoinTarget
  $binaryName = "filecoin-$target.exe"

  if (-not [string]::IsNullOrWhiteSpace($env:FILECOIN_VERSION)) {
    $rawVersion = $env:FILECOIN_VERSION
    $version = $rawVersion -creplace '^v', ''
    if ([string]::IsNullOrEmpty($version) -or $version.Contains('..') -or $version -cnotmatch '^[0-9A-Za-z.+-]+$') {
      Fail "invalid FILECOIN_VERSION: $rawVersion"
    }
    Assert-SafeUrl $releasesBaseUrl
    $tag = "filecoin-cli-v$version"
    $checksumsUrl = "$releasesBaseUrl/$tag/checksums.txt"
    $downloadUrl = "$releasesBaseUrl/$tag/$binaryName"
    try {
      $checksumsText = Get-Utf8Text $checksumsUrl
    } catch {
      Fail "failed to download ${checksumsUrl}: $($_.Exception.Message)"
    }
    $expectedSha256 = $null
    foreach ($line in ($checksumsText -split "\r?\n")) {
      $trimmed = $line.Trim()
      if ([string]::IsNullOrEmpty($trimmed)) {
        continue
      }
      $parts = @($trimmed -split '\s+')
      if ($parts.Count -ge 2) {
        $entryName = $parts[1].TrimStart('*')
        if ($entryName -eq $binaryName) {
          $expectedSha256 = $parts[0].ToLowerInvariant()
          break
        }
      }
    }
    if ([string]::IsNullOrEmpty($expectedSha256)) {
      Fail "no checksum found for $binaryName in $checksumsUrl"
    }
  } else {
    Assert-SafeUrl $manifestUrl
    try {
      $manifestText = Get-Utf8Text $manifestUrl @{ Accept = 'application/json' }
    } catch {
      Fail "failed to fetch release manifest from ${manifestUrl}: $($_.Exception.Message)"
    }
    try {
      $manifest = $manifestText | ConvertFrom-Json
    } catch {
      Fail "failed to parse release manifest from ${manifestUrl}: $($_.Exception.Message)"
    }
    $version = [string](Get-JsonProperty $manifest 'version')
    $platforms = Get-JsonProperty $manifest 'platforms'
    $asset = Get-JsonProperty $platforms $target
    $downloadUrl = [string](Get-JsonProperty $asset 'url')
    $rawSha256 = [string](Get-JsonProperty $asset 'sha256')
    if ([string]::IsNullOrWhiteSpace($version) -or [string]::IsNullOrWhiteSpace($downloadUrl) -or [string]::IsNullOrWhiteSpace($rawSha256)) {
      Fail "no release asset found for $target in $manifestUrl"
    }
    $expectedSha256 = $rawSha256.ToLowerInvariant()
  }

  Assert-SafeUrl $downloadUrl
  Assert-Sha256Format $expectedSha256

  New-Item -ItemType Directory -Path $installDir -Force | Out-Null
  $destPath = Join-Path $installDir 'filecoin.exe'
  $tmpFile = Join-Path $installDir ('.filecoin.install.{0}.{1}.tmp' -f $PID, [Guid]::NewGuid().ToString('N'))

  try {
    Write-Host "Downloading filecoin $version ($target)..."
    try {
      Invoke-WebRequest -UseBasicParsing -Uri $downloadUrl -OutFile $tmpFile
    } catch {
      Fail "failed to download ${downloadUrl}: $($_.Exception.Message)"
    }

    $actualSha256 = Get-FileSha256 $tmpFile
    if ($actualSha256 -ne $expectedSha256) {
      Fail "SHA-256 checksum mismatch for ${binaryName}: expected ${expectedSha256}, got ${actualSha256}"
    }

    Move-Item -LiteralPath $tmpFile -Destination $destPath -Force
    $tmpFile = $null
  } finally {
    if ($null -ne $tmpFile -and (Test-Path -LiteralPath $tmpFile)) {
      Remove-Item -LiteralPath $tmpFile -Force -ErrorAction SilentlyContinue
    }
  }

  Write-Host "Installed filecoin $version to $destPath"

  $noModifyPath = -not [string]::IsNullOrWhiteSpace($env:FILECOIN_NO_MODIFY_PATH) -and
    $env:FILECOIN_NO_MODIFY_PATH -ne '0' -and
    $env:FILECOIN_NO_MODIFY_PATH -ine 'false'

  if (-not $noModifyPath) {
    $expandedInstallDir = [Environment]::ExpandEnvironmentVariables($installDir)
    $normalizedInstallDir = Normalize-PathEntry $expandedInstallDir

    # Read and write HKCU\Environment directly so `%VAR%` entries stay unexpanded
    # and REG_EXPAND_SZ is preserved instead of being flattened to REG_SZ.
    $envKey = [Microsoft.Win32.Registry]::CurrentUser.CreateSubKey('Environment')
    $userPathUpdated = $false
    try {
      $pathValueName = @($envKey.GetValueNames() | Where-Object { $_ -ieq 'Path' }) | Select-Object -First 1
      $hasPathValue = -not [string]::IsNullOrEmpty($pathValueName)
      if (-not $hasPathValue) {
        $pathValueName = 'Path'
      }
      $rawUserPath = $envKey.GetValue(
        $pathValueName,
        '',
        [Microsoft.Win32.RegistryValueOptions]::DoNotExpandEnvironmentNames
      )
      $userPath = if ($null -eq $rawUserPath) { '' } else { [string]$rawUserPath }
      $userEntries = @()
      if (-not [string]::IsNullOrWhiteSpace($userPath)) {
        $userEntries = @($userPath -split ';' | Where-Object { -not [string]::IsNullOrWhiteSpace($_) })
      }
      $inUserPath = $false
      foreach ($entry in $userEntries) {
        $expandedEntry = [Environment]::ExpandEnvironmentVariables($entry)
        if ((Normalize-PathEntry $expandedEntry) -ieq $normalizedInstallDir) {
          $inUserPath = $true
          break
        }
      }
      if (-not $inUserPath) {
        $newUserPath = if ($userEntries.Count -gt 0) {
          ($userEntries -join ';') + ';' + $installDir
        } else {
          $installDir
        }
        $kind = if ($hasPathValue) {
          $envKey.GetValueKind($pathValueName)
        } else {
          [Microsoft.Win32.RegistryValueKind]::ExpandString
        }
        if ($newUserPath.Contains('%') -and $kind -eq [Microsoft.Win32.RegistryValueKind]::String) {
          $kind = [Microsoft.Win32.RegistryValueKind]::ExpandString
        }
        $envKey.SetValue($pathValueName, $newUserPath, $kind)
        $userPathUpdated = $true
      }
    } finally {
      if ($null -ne $envKey) {
        $envKey.Dispose()
      }
    }
    if ($userPathUpdated) {
      Broadcast-EnvironmentChange
      Write-Host "Added $installDir to your User PATH. Restart your terminal if 'filecoin' is not found."
    }

    $processEntries = @()
    if (-not [string]::IsNullOrWhiteSpace($env:PATH)) {
      $processEntries = @($env:PATH -split ';' | Where-Object { -not [string]::IsNullOrWhiteSpace($_) })
    }
    $inProcessPath = $false
    foreach ($entry in $processEntries) {
      if ((Normalize-PathEntry $entry) -ieq $normalizedInstallDir) {
        $inProcessPath = $true
        break
      }
    }
    if (-not $inProcessPath) {
      $env:PATH = if ($processEntries.Count -gt 0) {
        $expandedInstallDir + ';' + $env:PATH
      } else {
        $expandedInstallDir
      }
    }
  }
}
