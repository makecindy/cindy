import { describe, expect, it, vi } from 'vitest';

import {
  buildWindowsNetworkDriveProbeScript,
  buildWindowsPathKindProbeScript,
  buildWindowsRegistryProbeScript,
  countWindowsPowerShellDiagnostics,
  maxWindowsPathKindProbeBatchCount,
  warnWindowsGitPathProbeDiagnostics,
  warnWindowsGitPathProbeFailure,
} from './windows-git-path-powershell.js';

describe('Windows Git PATH PowerShell probes', () => {
  it('locks the registry probe command and distinguishes missing keys from real failures', () => {
    const script = buildWindowsRegistryProbeScript([
      'Registry::HKEY_CURRENT_USER\\SOFTWARE\\GitForWindows',
      'Registry::HKEY_LOCAL_MACHINE\\SOFTWARE\\GitForWindows',
    ]);

    expect(script).toContain("Get-ItemPropertyValue -LiteralPath $key -Name 'InstallPath' -ErrorAction Stop");
    expect(script).toContain('[Text.Encoding]::Unicode.GetBytes([string]$value)');
    expect(script).toContain('catch [System.Management.Automation.ItemNotFoundException]');
    expect(script).toContain('WriteLine("__CINDY_WINDOWS_GIT_PATH_DIAGNOSTIC__`tregistry")');
    expect(script).not.toContain('catch {}');
  });

  it('locks the mapped-drive classification probe and emits an unexpected-failure record', () => {
    const script = buildWindowsNetworkDriveProbeScript();

    expect(script).toContain('[System.IO.DriveInfo]::GetDrives()');
    expect(script).toContain('[System.IO.DriveType]::Network');
    expect(script).toContain('WriteLine("__CINDY_WINDOWS_GIT_PATH_DIAGNOSTIC__`tnetwork-drives")');
    expect(script).not.toContain('catch {}');
  });

  it('locks the single-candidate UTF-8 JSON and path metadata probe', () => {
    const script = buildWindowsPathKindProbeScript(1, 3_000);

    expect(script).toContain('[Console]::OpenStandardInput()');
    expect(script).toContain('[Text.Encoding]::UTF8.GetString($memory.ToArray())');
    expect(script).toContain('$candidate = [string]($json | ConvertFrom-Json)');
    expect(script).toContain('Get-Item -LiteralPath $candidate -Force -ErrorAction Stop');
    expect(script).toContain('"__CINDY_WINDOWS_GIT_PATH_DIAGNOSTIC__`tpath-kind"');
    expect(script).not.toContain('catch {}');
  });

  it('locks the bounded install-root process coordinator for multiple candidates', () => {
    const script = buildWindowsPathKindProbeScript(8, 3_000);

    expect(script).toContain('$allGroups = @($json | ConvertFrom-Json)');
    expect(script).toContain('$groups = @($allGroups | Select-Object -First 8)');
    expect(script).toContain('$clock = [Diagnostics.Stopwatch]::StartNew()');
    expect(script).toContain('$maxConcurrency = 4');
    expect(script).toContain('$operationTimeoutMs = 1250');
    expect(script).toContain('$operations.Count -lt $maxConcurrency');
    expect(script).toContain('$nextGroupIndex -lt $groups.Count -or $operations.Count -gt 0');
    expect(script).toContain("$startInfo.FileName = [IO.Path]::Combine($PSHOME, 'powershell.exe')");
    expect(script).toContain("$startInfo.EnvironmentVariables['CINDY_WINDOWS_GIT_PATH_CANDIDATES']");
    expect(script).toContain('[void]$process.Start()');
    expect(script).toContain('$expired = @($operations | Where-Object');
    expect(script).toContain('$operation.Process.Kill()');
    expect(script).toContain('Write-ProbeOutput $operation.Process');
    expect(script).toContain('$budgetMs = 2750');
    expect(script).toContain('if ($nextGroupIndex -lt $groups.Count -or $operations.Count -gt 0) {');
    for (const phase of ['output', 'start', 'exit', 'complete', 'timeout', 'budget', 'coordinator', 'cleanup']) {
      expect(script).toContain(`WriteLine("__CINDY_WINDOWS_GIT_PATH_DIAGNOSTIC__\`tpath-process-${phase}")`);
    }
    expect(script).not.toContain('foreach ($candidate in $paths)');
    expect(script).not.toContain('[RunspaceFactory]');
    expect(script.indexOf('$clock = [Diagnostics.Stopwatch]::StartNew()'))
      .toBeLessThan(script.indexOf('[void]$process.Start()'));
    expect(script.indexOf('$completed = @($operations | Where-Object { $_.Process.HasExited })'))
      .toBeLessThan(script.indexOf('foreach ($operation in $completed)'));
    expect(script).not.toContain('catch {}');

    const encodedProbeCommand = script.match(/\$probeCommand = '([^']+)'/)?.[1];
    expect(encodedProbeCommand).toBeTruthy();
    const probeCommand = Buffer.from(encodedProbeCommand ?? '', 'base64').toString('utf16le');
    expect(probeCommand).toContain('$env:CINDY_WINDOWS_GIT_PATH_CANDIDATES | ConvertFrom-Json');
    expect(probeCommand).toContain('foreach ($pathValue in $paths)');
    expect(probeCommand).toContain('Get-Item -LiteralPath $candidate -Force -ErrorAction Stop');
    expect(probeCommand).toContain('WriteLine($kind + "`t" + $encoded)');
  });

  it('caps queued install roots instead of shrinking PowerShell startup time', () => {
    const script = buildWindowsPathKindProbeScript(25, 3_000, 25);

    expect(script).toContain('$maxConcurrency = 4');
    expect(script).toContain('$operationTimeoutMs = 1250');
    expect(script).toContain('$groups = @($allGroups | Select-Object -First 8)');
    expect(script).toContain('__CINDY_WINDOWS_GIT_PATH_DIAGNOSTIC__`tpath-budget');
    expect(script).toContain('$nextGroupIndex += 1');
  });

  it('attaches the coordinator to its owned job before starting any nested probe', () => {
    const script = buildWindowsPathKindProbeScript(2, 3_000);

    expect(script).toContain('limits.Basic.Flags = 0x2000; // JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE');
    expect(script).toContain('AssignProcessToJobObject(job, GetCurrentProcess())');
    expect(script.indexOf('[CindyWindowsPathProbeJob]::Attach()')).toBeLessThan(
      script.indexOf('[void]$process.Start()'),
    );
    expect(script).toContain('__CINDY_WINDOWS_GIT_PATH_DIAGNOSTIC__`tpath-process-job');
    expect(script).not.toContain('Get-CimInstance');
  });

  it('bounds an explicit child budget and queue admission by the coordinator budget', () => {
    expect(maxWindowsPathKindProbeBatchCount(3_000)).toBe(8);
    expect(maxWindowsPathKindProbeBatchCount(10_000, 10_000)).toBe(4);
    const script = buildWindowsPathKindProbeScript(25, 10_000, 25, { operationTimeoutMs: 10_000 });
    expect(script).toContain('$operationTimeoutMs = 9500');
    expect(script).toContain('$budgetMs = 9750');
    expect(script).toContain('$groups = @($allGroups | Select-Object -First 4)');
    expect(script).toContain('$maxConcurrency = 4');
  });

  it('reports recoverable script failures only when a logger is supplied', () => {
    const warn = vi.fn();
    const output = [
      '__CINDY_WINDOWS_GIT_PATH_DIAGNOSTIC__\tpath-kind',
      '__CINDY_WINDOWS_GIT_PATH_DIAGNOSTIC__\tpath-runspace',
      'F\tignored-record',
    ].join('\r\n');

    expect(countWindowsPowerShellDiagnostics(output)).toBe(2);
    warnWindowsGitPathProbeDiagnostics({ warn }, 'path-kinds', output);
    warnWindowsGitPathProbeDiagnostics(undefined, 'path-kinds', output);

    expect(warn).toHaveBeenCalledOnce();
    expect(warn).toHaveBeenCalledWith(
      'windows git path probe completed with recoverable PowerShell errors',
      { probe: 'path-kinds', failures: 2 },
    );
  });

  it('reports bounded subprocess failures without logging candidate paths', () => {
    const warn = vi.fn();
    const error = Object.assign(new Error('command included C:\\Users\\alice\\Git'), {
      code: 'ETIMEDOUT',
      signal: 'SIGTERM',
      killed: true,
    });

    warnWindowsGitPathProbeFailure({ warn }, 'registry', error);

    expect(warn).toHaveBeenCalledWith(
      'windows git path probe failed; continuing without unavailable metadata',
      {
        probe: 'registry',
        errorName: 'Error',
        code: 'ETIMEDOUT',
        signal: 'SIGTERM',
        killed: true,
      },
    );
    expect(JSON.stringify(warn.mock.calls)).not.toContain('alice');
  });
});
