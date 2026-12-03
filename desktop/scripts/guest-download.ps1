# Downloads the Windows runtime for the installer.
#
# Exit codes: 0 success, 1 failure, 2 cancelled, 3 damaged file.
param(
  [string]$Url = '',
  [string]$Destination = '',
  [string]$Sha256 = '',
  [long]$Bytes = 0,
  [string]$ReasonFile = '',
  [switch]$Silent,
  [switch]$VerifyOnly
)

$ErrorActionPreference = 'Stop'
[Net.ServicePointManager]::SecurityProtocol = [Net.SecurityProtocolType]::Tls12

function Save-Reason([string]$reason) {
  if (-not $ReasonFile) { return }
  try { Set-Content -LiteralPath $ReasonFile -Value $reason -Encoding ASCII -Force } catch { }
}

function Stop-With([int]$code, [string]$reason) {
  Save-Reason $reason
  exit $code
}

function Format-MB([double]$value) {
  return ('{0:N1} MB' -f ($value / 1MB))
}

# The installer runs this script from its own process, where the module that provides
# Get-FileHash is not always available, so the hash comes straight from .NET.
function Get-Sha256([string]$path) {
  $algorithm = [Security.Cryptography.SHA256]::Create()
  try {
    $stream = [IO.File]::OpenRead($path)
    try {
      return ([BitConverter]::ToString($algorithm.ComputeHash($stream)) -replace '-', '').ToLowerInvariant()
    } finally {
      $stream.Close()
    }
  } finally {
    $algorithm.Dispose()
  }
}

function Test-File {
  if (-not (Test-Path -LiteralPath $Destination)) { return $false }
  $actual = (Get-Item -LiteralPath $Destination).Length
  if ($Bytes -gt 0 -and $actual -ne $Bytes) { return $false }
  $hash = Get-Sha256 $Destination
  return ($hash -eq $Sha256.ToLowerInvariant())
}

if ($VerifyOnly) {
  if (Test-File) { exit 0 }
  exit 3
}

if (-not $Url) { Stop-With 1 'The installer has no download address for the private computer.' }
if (-not $Destination) { Stop-With 1 'The installer has no place to save the private computer.' }
if (-not $Sha256) { Stop-With 1 'The installer has no checksum for the private computer.' }

$form = $null
$bar = $null
$label = $null
$script:cancelled = $false

if (-not $Silent) {
  Add-Type -AssemblyName System.Windows.Forms
  Add-Type -AssemblyName System.Drawing
  $form = New-Object System.Windows.Forms.Form
  $form.Text = 'Lume'
  $form.Size = New-Object System.Drawing.Size(480, 180)
  $form.StartPosition = 'CenterScreen'
  $form.FormBorderStyle = 'FixedDialog'
  $form.MaximizeBox = $false
  $form.MinimizeBox = $false
  $form.ControlBox = $false
  $form.TopMost = $true
  $title = New-Object System.Windows.Forms.Label
  $title.Text = 'Downloading your private computer…'
  $title.AutoSize = $true
  $title.Location = New-Object System.Drawing.Point(16, 16)
  $form.Controls.Add($title)
  $bar = New-Object System.Windows.Forms.ProgressBar
  $bar.Location = New-Object System.Drawing.Point(16, 44)
  $bar.Size = New-Object System.Drawing.Size(430, 20)
  $bar.Minimum = 0
  $bar.Maximum = 1000
  $bar.Value = 0
  $form.Controls.Add($bar)
  $label = New-Object System.Windows.Forms.Label
  $label.Text = ('0.0 MB of ' + (Format-MB $Bytes))
  $label.AutoSize = $true
  $label.Location = New-Object System.Drawing.Point(16, 72)
  $form.Controls.Add($label)
  $cancel = New-Object System.Windows.Forms.Button
  $cancel.Text = 'Cancel'
  $cancel.Location = New-Object System.Drawing.Point(366, 96)
  $cancel.Add_Click({ $script:cancelled = $true })
  $form.Controls.Add($cancel)
  $form.Show()
  [System.Windows.Forms.Application]::DoEvents()
}

# A dropped connection or a short read should not cost the install: the same address is
# tried a few times, with the wait growing between tries. A 404 or a refused request is the
# server answering, so those stop at once instead of hammering it.
$buffer = New-Object byte[] (1048576)
$attempts = 3
$saved = $false
$total = [long]$Bytes

for ($attempt = 1; $attempt -le $attempts; $attempt++) {
  if ($attempt -gt 1) {
    if ($form) {
      $bar.Value = 0
      $label.Text = ('Trying again (' + $attempt + ' of ' + $attempts + ')…')
      [System.Windows.Forms.Application]::DoEvents()
    }
    Start-Sleep -Seconds ([Math]::Min(10, 2 * $attempt))
  }

  $fatalCode = 0
  $fatalReason = ''
  $retryCode = 0
  $retryReason = ''
  $response = $null

  try {
    $request = [Net.HttpWebRequest]::Create($Url)
    $request.UserAgent = 'Lume'
    $request.Timeout = 60000
    $request.ReadWriteTimeout = 120000
    $request.AllowAutoRedirect = $true
    $request.MaximumAutomaticRedirections = 10
    $response = $request.GetResponse()
  } catch [Net.WebException] {
    $status = $_.Exception.Status
    $httpCode = 0
    if ($_.Exception.Response) { $httpCode = [int]$_.Exception.Response.StatusCode }
    if ($httpCode -eq 404) {
      $fatalCode = 1
      $fatalReason = 'The release does not have the private computer file yet (the server answered 404).'
    } elseif ($httpCode -ge 400) {
      $fatalCode = 1
      $fatalReason = ('The download server refused the request (HTTP ' + $httpCode + ').')
    } elseif ($status -eq [Net.WebExceptionStatus]::TrustFailure -or $status -eq [Net.WebExceptionStatus]::CouldNotEstablishSecureChannel) {
      $fatalCode = 1
      $fatalReason = 'The download server presented a certificate this computer does not trust.'
    } else {
      $retryCode = 1
      $retryReason = ('The download could not start: ' + $_.Exception.Message)
    }
  }

  if ($fatalCode -ne 0) { Stop-With $fatalCode $fatalReason }

  if (-not $retryReason) {
    $total = [long]$response.ContentLength
    if ($total -le 0) { $total = $Bytes }
    if ($label) { $label.Text = ('0.0 MB of ' + (Format-MB $total)) }

    $stream = $null
    $file = $null
    try {
      $stream = $response.GetResponseStream()
      $file = [IO.File]::Create($Destination)
    } catch {
      if ($file) { $file.Close() }
      if ($stream) { $stream.Close() }
      if ($response) { $response.Close() }
      Remove-Item -LiteralPath $Destination -Force -ErrorAction SilentlyContinue
      $fatalCode = 1
      $fatalReason = 'Lume could not save the file. Check free disk space.'
    }
    if ($fatalCode -ne 0) { Stop-With $fatalCode $fatalReason }

    $done = [long]0
    $last = [DateTime]::MinValue
    $cancelled = $false
    $readError = ''
    try {
      while ($true) {
        $read = $stream.Read($buffer, 0, $buffer.Length)
        if ($read -le 0) { break }
        $file.Write($buffer, 0, $read)
        $done += $read
        if ($form) {
          $now = [DateTime]::UtcNow
          if (($now - $last).TotalMilliseconds -ge 200) {
            $last = $now
            $label.Text = ((Format-MB $done) + ' of ' + (Format-MB $total))
            if ($total -gt 0) {
              $value = [int][Math]::Min(1000, [Math]::Floor(($done * 1000) / $total))
              $bar.Value = $value
            }
            [System.Windows.Forms.Application]::DoEvents()
          }
          if ($script:cancelled) { $cancelled = $true; break }
        }
      }
    } catch {
      $readError = $_.Exception.Message
    }

    $file.Close()
    $stream.Close()
    if ($response) { $response.Close() }

    if ($cancelled) {
      Remove-Item -LiteralPath $Destination -Force -ErrorAction SilentlyContinue
      Stop-With 2 'The download was cancelled.'
    }

    if ($readError) {
      Remove-Item -LiteralPath $Destination -Force -ErrorAction SilentlyContinue
      $retryCode = 1
      $retryReason = ('The download stopped: ' + $readError)
    } else {
      $actual = (Get-Item -LiteralPath $Destination).Length
      if ($Bytes -gt 0 -and $actual -ne $Bytes) {
        Remove-Item -LiteralPath $Destination -Force -ErrorAction SilentlyContinue
        $retryCode = 3
        $retryReason = ('The downloaded file was incomplete (' + (Format-MB $actual) + ' of ' + (Format-MB $Bytes) + ').')
      } else {
        $hash = Get-Sha256 $Destination
        if ($hash -ne $Sha256.ToLowerInvariant()) {
          Remove-Item -LiteralPath $Destination -Force -ErrorAction SilentlyContinue
          $retryCode = 3
          $retryReason = 'The downloaded file did not match its checksum.'
        }
      }
    }
  }

  if (-not $retryReason) { $saved = $true; break }
  if ($attempt -ge $attempts) { Stop-With $retryCode $retryReason }
}

if ($form) { $form.Close(); $form.Dispose() }
if (-not $saved) { Stop-With 1 'The download did not finish.' }

Save-Reason ''
exit 0
