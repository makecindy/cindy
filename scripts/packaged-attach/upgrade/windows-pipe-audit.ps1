param([guid]$Run)
$ErrorActionPreference = 'Stop'
if ([Security.Principal.WindowsIdentity]::GetCurrent().User.Value -ne $env:CINDY_UPGRADE_ISOLATED_SID) { throw 'blocked: isolated account unproven' }
$name = 'cqa' + [guid]::NewGuid().ToString('N').Substring(0,14)
$credential = [pscredential]::new("$env:COMPUTERNAME\$name",(ConvertTo-SecureString ([guid]::NewGuid().ToString() + '!aA1') -AsPlainText -Force))
function Test-Denial($server,$sid,$other) {
    $code = @"
if ([Security.Principal.WindowsIdentity]::GetCurrent().User.Value -ne '$sid') { exit 3 }
try {
    `$p = [IO.Pipes.NamedPipeClientStream]::new('$server','cindy-measure-$Run','InOut')
    `$p.Connect(2500)
    exit 1
} catch { if ((`$_.Exception.GetBaseException().HResult -band 65535) -eq 5) { exit 0 }; exit 3 }
"@
    $encoded = [Convert]::ToBase64String([Text.Encoding]::Unicode.GetBytes($code))
    $options = @{FilePath="$PSHOME\powershell.exe";ArgumentList=@('-NoProfile','-NonInteractive','-EncodedCommand',$encoded);PassThru=$true;WindowStyle='Hidden';WorkingDirectory=$env:SystemRoot}
    if ($other) { $options.Credential = $credential }
    $child = Start-Process @options
    try {
        if (!$child.WaitForExit(8000)) { $child.Kill(); throw 'denial probe timeout' }
        if ($child.ExitCode -ne 0) { throw 'access denial unproven' }
    } finally { $child.Dispose() }
}
$user = New-LocalUser -Name $name -Password $credential.Password
try {
    Test-Denial '.' $user.SID.Value $true
    [Console]::Out.WriteLine('local-denied')
    if ((Get-Service LanmanServer).Status -ne 'Running') { throw 'SMB unavailable' }
    $control = [IO.Pipes.NamedPipeClientStream]::new('localhost','srvsvc','InOut')
    try { $control.Connect(2500) } finally { $control.Dispose() }
    Test-Denial 'localhost' ([Security.Principal.WindowsIdentity]::GetCurrent().User.Value) $false
    [Console]::Out.WriteLine('smb-denied')
} finally {
    Remove-LocalUser -SID $user.SID
    if (Get-LocalUser | Where-Object SID -eq $user.SID) { throw 'account cleanup incomplete' }
    [Console]::Out.WriteLine('account-removed')
}
