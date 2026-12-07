import path from 'node:path';
import { WINDOWS_PROCESS_JOB_SOURCE } from '@cindy/maker-core/windows-process-job';

const encodedCommand = (source: string) => Buffer.from(source, 'utf16le').toString('base64');

// Windows PowerShell 5 does not preserve empty or quoted native arguments.
// Give ProcessStartInfo a CRT-quoted command line and bypass the shell.
function quoteArgument(arg: string): string {
  const quoted = arg.replace(/\\+|"/g, (part: string, offset: number) => {
    if (part === '"') return '\\"';
    const next = arg[offset + part.length];
    return next === undefined || next === '"' ? part + part : part;
  });
  return `"${quoted}"`;
}

// The gate cannot launch Git until the supervisor attaches the original Process handle.
const startGit = encodedCommand(`
$ErrorActionPreference = 'Stop'
if ([Console]::ReadLine() -ne 'start') { exit 1 }
$info = New-Object System.Diagnostics.ProcessStartInfo
$info.FileName = (Get-Command git.exe -CommandType Application | Select-Object -First 1).Source
$info.UseShellExecute = $false
$info.CreateNoWindow = $true
$info.Arguments = $env:CINDY_CLONE_ARGUMENTS
Remove-Item Env:CINDY_CLONE_ARGUMENTS
$git = [Diagnostics.Process]::Start($info)
$git.WaitForExit()
exit $git.ExitCode
`);

// Reserved protocol statuses. A clean Git exit is mapped to either success or failure.
export const WINDOWS_CLONE_CANCELLED = 220;
export const WINDOWS_CLONE_EXIT_UNCONFIRMED = 221;
const superviseClone = encodedCommand(`
$ErrorActionPreference = 'Stop'
Add-Type -TypeDefinition @'
${WINDOWS_PROCESS_JOB_SOURCE}
'@
$info = New-Object System.Diagnostics.ProcessStartInfo
$info.FileName = [IO.Path]::Combine($PSHOME, 'powershell.exe')
$info.Arguments = '-NoProfile -NonInteractive -EncodedCommand ${startGit}'
$info.UseShellExecute = $false
$info.CreateNoWindow = $true
$info.RedirectStandardInput = $true
$child = [Diagnostics.Process]::Start($info)
try {
  [CindyWindowsProcessJob]::Attach($child.Handle)
  $released = $true
  $child.StandardInput.WriteLine('start')
  $child.StandardInput.Close()
  $inputStream = [Console]::OpenStandardInput()
  $cancel = $inputStream.ReadAsync((New-Object byte[] 1), 0, 1)
  while (!$child.WaitForExit(100) -and !$cancel.IsCompleted) {}
  [CindyWindowsProcessJob]::TerminateAndWait()
  $child.WaitForExit()
  if ($cancel.IsCompleted) { exit ${WINDOWS_CLONE_CANCELLED} }
  if ($child.ExitCode -ne 0) { exit 1 }
  exit 0
} catch {
  if ($released) { exit ${WINDOWS_CLONE_EXIT_UNCONFIRMED} }
  exit 1
} finally {
  $child.Dispose()
}
`);

export function windowsCloneCommand(args: readonly string[]) {
  return {
    file: path.win32.join(process.env.SystemRoot || 'C:\\Windows', 'System32', 'WindowsPowerShell', 'v1.0', 'powershell.exe'),
    args: ['-NoProfile', '-NonInteractive', '-EncodedCommand', superviseClone],
    env: { CINDY_CLONE_ARGUMENTS: args.map(quoteArgument).join(' ') },
  };
}
