import path from 'node:path';
import { WINDOWS_PROCESS_JOB_SOURCE } from '@cindy/maker-core/windows-process-job';

const encodedCommand = (source: string) => Buffer.from(source, 'utf16le').toString('base64');

function quoteArgument(arg: string): string {
  const quoted = arg.replace(/\\+|"/g, (part: string, offset: number) => {
    if (part === '"') return '\\"';
    const next = arg[offset + part.length];
    return next === undefined || next === '"' ? part + part : part;
  });
  return `"${quoted}"`;
}

export const WINDOWS_CLONE_GIT_MISSING = 221;

const startGit = encodedCommand(`
$ErrorActionPreference = 'Stop'
if ([Console]::ReadLine() -ne 'start') { exit 1 }
$info = New-Object System.Diagnostics.ProcessStartInfo
try {
  $info.FileName = (Get-Command git.exe -CommandType Application | Select-Object -First 1).Source
} catch [System.Management.Automation.CommandNotFoundException] {
  exit ${WINDOWS_CLONE_GIT_MISSING}
}
$info.UseShellExecute = $false
$info.CreateNoWindow = $true
$info.RedirectStandardError = $true
$info.Arguments = $env:CINDY_CLONE_ARGUMENTS
Remove-Item Env:CINDY_CLONE_ARGUMENTS
$git = [Diagnostics.Process]::Start($info)
$stderr = $git.StandardError.BaseStream.CopyToAsync([Console]::OpenStandardError())
$git.WaitForExit()
[void]$stderr.Wait(500)
if ($git.ExitCode -ne 0) { exit 1 }
exit 0
`);

export const WINDOWS_CLONE_CANCELLED = 220;
const superviseClone = encodedCommand(`
$ErrorActionPreference = 'Stop'
$child = $null
$released = $false
try {
  Add-Type -TypeDefinition @'
${WINDOWS_PROCESS_JOB_SOURCE}
'@
  $info = New-Object System.Diagnostics.ProcessStartInfo
  $info.FileName = [IO.Path]::Combine($PSHOME, 'powershell.exe')
  $info.Arguments = '-NoProfile -NonInteractive -EncodedCommand ${startGit}'
  $info.UseShellExecute = $false
  $info.CreateNoWindow = $true
  $info.RedirectStandardInput = $true
  $info.RedirectStandardOutput = $true
  $info.RedirectStandardError = $true
  $child = [Diagnostics.Process]::Start($info)
  $drain = $child.StandardOutput.BaseStream.CopyToAsync([IO.Stream]::Null)
  $stderr = $child.StandardError.BaseStream.CopyToAsync([Console]::OpenStandardError())
  [CindyWindowsProcessJob]::Attach($child.Handle)
  $released = $true
  $child.StandardInput.WriteLine('start')
  $child.StandardInput.Close()
  $inputStream = [Console]::OpenStandardInput()
  $cancel = $inputStream.ReadAsync((New-Object byte[] 1), 0, 1)
  while (!$child.WaitForExit(100) -and !$cancel.IsCompleted) {}
  [CindyWindowsProcessJob]::TerminateAndWait()
  $child.WaitForExit()
  if (!$cancel.IsCompleted) { [void]$stderr.Wait(500) }
  $status = 0
  if ($cancel.IsCompleted) { $status = ${WINDOWS_CLONE_CANCELLED} }
  elseif ($child.ExitCode -eq ${WINDOWS_CLONE_GIT_MISSING}) { $status = ${WINDOWS_CLONE_GIT_MISSING} }
  elseif ($child.ExitCode -ne 0) { $status = 1 }
} catch {
  if ($released) { exit 1 }
  $status = 1
} finally {
  if ($null -ne $child) { $child.Dispose() }
}
$receipt = [Console]::OpenStandardOutput()
$receipt.WriteByte($status)
$receipt.Flush()
exit $status
`);

export function windowsCloneCommand(args: readonly string[]) {
  return {
    file: path.win32.join(process.env.SystemRoot || 'C:\\Windows', 'System32', 'WindowsPowerShell', 'v1.0', 'powershell.exe'),
    args: ['-NoProfile', '-NonInteractive', '-EncodedCommand', superviseClone],
    env: { CINDY_CLONE_ARGUMENTS: args.map(quoteArgument).join(' ') },
  };
}
