param([guid]$Run, [int]$OpenMode, [int]$PipeMode, [string]$AclFormat)
. "$PSScriptRoot/windows-native.ps1"
Import-Native kernel32 CreateNamedPipeW $ptr @([string],[uint32],[uint32],[uint32],[uint32],[uint32],[uint32],$ptr)
Import-Native advapi32 ConvertStringSecurityDescriptorToSecurityDescriptorW ([bool]) @([string],[uint32],$refPtr,$ptr)
Import-Native advapi32 GetSecurityInfo ([uint32]) @($ptr,[int],[uint32],$ptr,$ptr,$refPtr,$ptr,$refPtr)
Import-Native advapi32 ConvertSecurityDescriptorToStringSecurityDescriptorW ([bool]) @($ptr,[uint32],[uint32],$refPtr,$ptr)
Import-Native kernel32 LocalFree $ptr @($ptr)
$api = $type.CreateType()
$sid = [Security.Principal.WindowsIdentity]::GetCurrent().User.Value
$sd = $actual = $str = $acl = $nil
$size = 3 * [IntPtr]::Size
$attributes = $marshal::AllocHGlobal($size)
try {
    if (!$api::ConvertStringSecurityDescriptorToSecurityDescriptorW(($AclFormat -f $sid),1,[ref]$sd,$nil)) { throw 'security descriptor' }
    $marshal::WriteInt32($attributes,0,$size)
    $marshal::WriteIntPtr($attributes,[IntPtr]::Size,$sd)
    $marshal::WriteInt32($attributes,2 * [IntPtr]::Size,0)
    $handle = $api::CreateNamedPipeW("\\.\pipe\cindy-measure-$Run",$OpenMode,$PipeMode,32,32768,32768,5000,$attributes)
    if ($handle.ToInt64() -eq -1) { throw 'private pipe unavailable' }
    $safe = [Microsoft.Win32.SafeHandles.SafePipeHandle]::new($handle,$true)
    if ($api::GetSecurityInfo($handle,6,4,$nil,$nil,[ref]$acl,$nil,[ref]$actual) -ne 0) { throw 'unreadable DACL' }
    if (!$api::ConvertSecurityDescriptorToStringSecurityDescriptorW($actual,1,4,[ref]$str,$nil)) { throw 'unreadable SDDL' }
    if ($marshal::PtrToStringUni($str) -cne "D:P(A;;FA;;;$sid)") { throw 'unexpected DACL' }
    $pipe = [IO.Pipes.NamedPipeServerStream]::new('InOut',$true,$false,$safe)
    [Console]::Error.WriteLine('verified')
    $pipe.WaitForConnection()
    [Console]::Error.WriteLine('accepted')
    $inputStream = [Console]::OpenStandardInput()
    if ($inputStream.ReadByte() -ne 1) { throw 'successor unavailable' }
    $out = $pipe.CopyToAsync([Console]::OpenStandardOutput())
    $in = $inputStream.CopyToAsync($pipe)
    [void][Threading.Tasks.Task]::WaitAny([Threading.Tasks.Task[]]@($in,$out))
    if ($in.IsCompleted) { [void]$in.GetAwaiter().GetResult(); $pipe.Flush() }
} finally {
    if ($pipe) { $pipe.Dispose() }
    if ($safe) { $safe.Dispose() }
    foreach ($p in @($sd,$actual,$str)) { if ($p -ne $nil) { [void]$api::LocalFree($p) } }
    $marshal::FreeHGlobal($attributes)
}
