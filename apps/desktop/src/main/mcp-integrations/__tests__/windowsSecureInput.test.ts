import { beforeEach, describe, expect, it, vi } from 'vitest';
import { probeWindowsInputTarget } from '../windowsSecureInput.js';

const execute = vi.hoisted(() => vi.fn());

vi.mock('node:child_process', async () => {
  const { promisify } = await import('node:util');
  return { execFile: Object.assign(vi.fn(), { [promisify.custom]: execute }) };
});

describe('Windows input target probe', () => {
  beforeEach(() => { execute.mockReset(); });

  it.each([0, -1, 1.5, NaN, Infinity, 2 ** 32])('rejects invalid process and window identifiers (%s)', async id => {
    expect(await probeWindowsInputTarget(id, 7)).toBe('unavailable');
    expect(await probeWindowsInputTarget(1, id)).toBe('unavailable');
    expect(execute).not.toHaveBeenCalled();
  });

  it('accepts only a complete verdict from a successful bounded probe', async () => {
    execute.mockResolvedValueOnce({ stdout: 'password\r\n' })
      .mockResolvedValueOnce({ stdout: 'ordinary\r\n' })
      .mockResolvedValueOnce({ stdout: 'ordinary\r\npassword' })
      .mockRejectedValueOnce(Object.assign(new Error('timeout'), { stdout: 'ordinary' }));
    const signal = new AbortController().signal;
    expect(await probeWindowsInputTarget(123, 7, signal)).toBe('password');
    expect(execute).toHaveBeenCalledWith(expect.stringMatching(/powershell\.exe$/i),
      ['-NoProfile', '-NonInteractive', '-Command', expect.stringContaining('$targetPid = 123\n$window = [IntPtr]7\n')],
      expect.objectContaining({ signal, windowsHide: true, timeout: 3000 }));
    expect(await probeWindowsInputTarget(123, 7)).toBe('ordinary');
    expect(await probeWindowsInputTarget(123, 7)).toBe('unavailable');
    expect(await probeWindowsInputTarget(123, 7)).toBe('unavailable');
  });

  it.each(['focus-unconfirmed', 'password-property-unsupported', 'control-type-unsupported'])(
    'reports the fixed refusal reason %s only from a completed failed probe', async reason => {
      const exit = (details: object) => Object.assign(new Error('synthetic private detail'), { code: 1, killed: false, signal: null, ...details });
      execute.mockRejectedValueOnce(exit({ stdout: `${reason}\r\n` }));
      expect(await probeWindowsInputTarget(123, 7)).toBe(reason);
      for (const details of [
        { stdout: `${reason}\r\nsynthetic private detail` }, { stdout: `${reason}\r\nordinary` },
        { stdout: reason, code: 2 }, { stdout: reason, code: null, killed: true, signal: 'SIGTERM' },
      ]) {
        execute.mockRejectedValueOnce(exit(details));
        expect(await probeWindowsInputTarget(123, 7)).toBe('unavailable');
      }
      execute.mockResolvedValueOnce({ stdout: reason });
      expect(await probeWindowsInputTarget(123, 7)).toBe('unavailable');
    });

  it.each(['ordinary', 'password', '', 'constructor', undefined])('never takes a verdict from a failed probe (%s)', async stdout => {
    execute.mockRejectedValueOnce(Object.assign(new Error('synthetic private detail'), { code: 1, killed: false, stdout }));
    expect(await probeWindowsInputTarget(123, 7)).toBe('unavailable');
  });

  it('propagates cancellation instead of a refusal reason', async () => {
    const controller = new AbortController();
    execute.mockImplementationOnce(async () => {
      controller.abort();
      throw Object.assign(new Error('aborted'), { code: 1, stdout: 'focus-unconfirmed' });
    });
    await expect(probeWindowsInputTarget(123, 7, controller.signal)).rejects.toMatchObject({ name: 'AbortError' });
  });

  const edit = {
    pid: 123, parentPid: 123, parentHandle: 7, handle: 0, edit: true,
    enabled: true, focused: true, password: false, readOnly: false, id: [42, 9],
  };

  it.each([
    [{}, 'ordinary'],
    [{ edit: false }, 'unavailable'],
    [{ password: true }, 'password'],
    [{ password: null }, 'unavailable'],
    [{ readOnly: true }, 'unavailable'],
    [{ readOnly: undefined }, 'unavailable'],
    [{ enabled: false }, 'unavailable'],
    [{ focused: false }, 'unavailable'],
    [{ pid: 456 }, 'unavailable'],
    [{ parentPid: 456 }, 'unavailable'],
    [{ parentHandle: 8 }, 'unavailable'],
    [{ handle: 8 }, 'unavailable'],
    [{ id: [] }, 'unavailable'],
    [{ id: [42, 10] }, 'unavailable'],
  ] as const)('checks both virtual focus samples with %j', async (change, expected) => {
    for (const samples of [[edit, { ...edit, ...change }], [{ ...edit, ...change }, edit]]) {
      execute.mockResolvedValueOnce({ stdout: JSON.stringify(samples) });
      expect(await probeWindowsInputTarget(123, 7)).toBe(expected);
    }
  });

  it('keeps runtime id arrays when PowerShell serializes both virtual focus samples', async () => {
    const samples = [edit, { ...edit }];
    execute.mockImplementationOnce(async (_file: string, args: string[]) => {
      const depth = Number(/\s-Depth\s+(\d+)/.exec(args[3])?.[1] ?? 2);
      const serialized = samples.map(sample => depth < 3 ? { ...sample, id: 'System.Int32[]' } : sample);
      return { stdout: JSON.stringify(serialized) };
    });
    expect(await probeWindowsInputTarget(123, 7)).toBe('ordinary');
  });

  it('keeps every refusal guard before the ordinary verdict and exits unsuccessfully', async () => {
    execute.mockResolvedValueOnce({ stdout: 'ordinary' });
    await probeWindowsInputTarget(123, 7);
    const script: string = execute.mock.calls[0][1][3];
    const checks = script.slice(script.indexOf('$focus = [InputTarget]')).trim().split('\n').map(line => line.trim());
    expect(checks).toEqual([
      '$focus = [InputTarget]::Resolve($targetPid, $window)',
      "if ($focus -eq [IntPtr]::Zero) { 'focus-unconfirmed'; exit 1 }",
      '$native = [InputTarget]::NativeEdit($focus)',
      "if ($native -eq 'password') { 'password'; exit }",
      "if ($native -eq 'unavailable') { exit 1 }",
      '$element = [Windows.Automation.AutomationElement]::FromHandle($focus)',
      'if ($element.Current.ProcessId -ne $targetPid -or $element.Current.NativeWindowHandle -ne $focus.ToInt64()) { exit 1 }',
      '$password = $element.GetCurrentPropertyValue([Windows.Automation.AutomationElement]::IsPasswordProperty, $true)',
      "if ($password -is [bool] -and $password) { 'password'; exit }",
      "if ($native -ne 'ordinary') {",
      "if ($password -isnot [bool]) { 'password-property-unsupported'; exit 1 }",
      "if ($focus -eq $window -and $element.Current.ControlType -eq [Windows.Automation.ControlType]::Window) {",
      "if ([InputTarget]::GetForegroundWindow() -ne $window) { 'focus-unconfirmed'; exit 1 }",
      "$first = [Windows.Automation.AutomationElement]::FocusedElement",
      "$before = Read-VirtualFocus $first",
      "$last = [Windows.Automation.AutomationElement]::FocusedElement",
      "if (![Windows.Automation.Automation]::Compare($first, $last)) { 'focus-unconfirmed'; exit 1 }",
      "$after = Read-VirtualFocus $last",
      "if ([InputTarget]::Resolve($targetPid, $window) -ne $focus -or [InputTarget]::GetForegroundWindow() -ne $window) { 'focus-unconfirmed'; exit 1 }",
      "if (![Windows.Automation.Automation]::Compare($last, [Windows.Automation.AutomationElement]::FocusedElement)) { 'focus-unconfirmed'; exit 1 }",
      "ConvertTo-Json -InputObject @($before, $after) -Compress -Depth 6",
      "exit",
      "}",
      "if (!$element.Current.HasKeyboardFocus) { 'focus-unconfirmed'; exit 1 }",
      '$type = $element.Current.ControlType',
      "if ($type -ne [Windows.Automation.ControlType]::Edit -and $type -ne [Windows.Automation.ControlType]::Document) { 'control-type-unsupported'; exit 1 }",
      '}',
      "if ([InputTarget]::Resolve($targetPid, $window) -ne $focus) { 'focus-unconfirmed'; exit 1 }",
      "'ordinary'",
    ]);
  });
});
