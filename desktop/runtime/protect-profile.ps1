# Harden a Lume folder against other users. This is defence in depth, not a
# requirement: a folder on a drive that refuses the ACL write (exFAT or FAT32, a
# network path, a folder this account does not own) must not stop setup, so the
# failure is reported on stdout and the script still exits 0.
$ErrorActionPreference = 'Stop'
$root = $env:NOD_PROFILE_PATH
try {
  $item = Get-Item -LiteralPath $root -Force
  $format = ''
  try { $format = [System.IO.DriveInfo]::new($item.Root.FullName).DriveFormat } catch { $format = '' }
  if ($format -and $format -ne 'NTFS') {
    Write-Output "skipped: $format volume"
    exit 0
  }
  # The owner is left alone on purpose: writing it needs WRITE_OWNER, which an
  # unelevated account does not have on a folder it did not create. The DACL is
  # what keeps other users out, and the owner keeps it by WRITE_DAC.
  $owner = [System.Security.Principal.WindowsIdentity]::GetCurrent().User
  $acl = New-Object System.Security.AccessControl.DirectorySecurity
  $acl.SetAccessRuleProtection($true, $false)
  foreach ($sid in @($owner, (New-Object System.Security.Principal.SecurityIdentifier 'S-1-5-18'), (New-Object System.Security.Principal.SecurityIdentifier 'S-1-5-32-544'))) {
    $rule = New-Object System.Security.AccessControl.FileSystemAccessRule($sid, 'FullControl', 'ContainerInherit,ObjectInherit', 'None', 'Allow')
    $acl.AddAccessRule($rule)
  }
  $item.SetAccessControl($acl)
  Write-Output 'hardened'
} catch {
  Write-Output ("skipped: " + $_.Exception.GetType().Name + ": " + $_.Exception.Message)
}
exit 0
