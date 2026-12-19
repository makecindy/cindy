import { describe, expect, it } from 'vitest';
import { parseExternalRemoteAssertions } from '../externalRemoteAssertions';

const uu = 'pid 50(UURemoteServer): [0x01] 00:00:04 PreventUserIdleDisplaySleep named: "UURemote Disable Display Sleep"';
const apple = 'pid 51(screensharingd): [0x02] 00:03:12 PreventSystemSleep named: "Remote user is connected"';
const active = 'pid 51(screensharingd): [0x04] 00:01:12 UserIsActive named: "Remote user active"';
const yosei = 'pid 53(Yosei): [0x08] 00:00:54 PreventUserIdleDisplaySleep named: "Yosei: a device is showing this display"';
const reachable = 'pid 53(Yosei): [0x09] 10:51:19 PreventUserIdleSystemSleep named: "Yosei: keeping this Mac reachable"';
const input = 'pid 53(Yosei): [0x0a] 00:00:01 UserIsActive named: "Yosei: viewer input"';
const idle = { uu: false, yosei: false, apple: false, appleActive: false };

function snapshot(...rows: string[]): string {
  return [
    '2026-12-16 12:00:00 +0800',
    'Assertion status system-wide:',
    '   PreventSystemSleepSecurityIndicator 0',
    '   PreventUserIdleDisplaySleep    ' + Number(rows.some((s) => / (PreventUserIdleDisplaySleep|NoDisplaySleepAssertion) /.test(s))),
    '   PreventSystemSleep             ' + Number(rows.some((s) => s.includes(' PreventSystemSleep '))),
    'Listed by owning process:',
    ...rows.map((row) => '   ' + row),
    'Kernel Assertions: 0x4=USB',
    '   id=7  level=255 0x4=USB',
    '',
  ].join('\n');
}

describe('parseExternalRemoteAssertions', () => {
  it('distinguishes Apple and UU incoming sessions, including overlap and multiple owners', () => {
    expect(parseExternalRemoteAssertions(snapshot(uu))).toEqual({ ...idle, uu: true });
    expect(parseExternalRemoteAssertions(snapshot(apple))).toEqual({ ...idle, apple: true });
    const multi = snapshot(apple, uu, uu.replace('0x01', '0x03'));
    expect(parseExternalRemoteAssertions(multi.replaceAll('\n', '\r\n'))).toEqual({ ...idle, uu: true, apple: true });
  });

  it('tracks a displayed Yosei session independently of reachability and viewer activity', () => {
    expect(parseExternalRemoteAssertions(snapshot(reachable))).toEqual(idle);
    expect(parseExternalRemoteAssertions(snapshot(input, reachable))).toEqual(idle);
    expect(parseExternalRemoteAssertions(snapshot(yosei, reachable))).toEqual({ ...idle, yosei: true });
    expect(parseExternalRemoteAssertions(snapshot(reachable, yosei, input, apple, active, uu))).toEqual({
      uu: true, yosei: true, apple: true, appleActive: true,
    });
    expect(parseExternalRemoteAssertions(snapshot(yosei.replace('(Yosei)', '(Yosei Helper)')))).toEqual(idle);
  });

  it('keeps Yosei active until the last display assertion is released', () => {
    const otherDisplay = yosei.replace('0x08', '0x0b');
    expect(parseExternalRemoteAssertions(snapshot(yosei, otherDisplay))?.yosei).toBe(true);
    expect(parseExternalRemoteAssertions(snapshot(otherDisplay, reachable))?.yosei).toBe(true);
    expect(parseExternalRemoteAssertions(snapshot(reachable, input))?.yosei).toBe(false);
  });

  it.each([
    [active, true],
    [active.replace('00:01:12', '00:03:12'), true],
    [active.replace('00:01:12', '00:03:13'), false],
    [active.replace('51(', '52('), false],
    [active.replace('screensharingd', 'UURemoteServer'), false],
    [active.replace('Remote user active', 'Other'), false],
    [active.replace('UserIsActive', 'BackgroundTask'), false],
  ] as const)('only pairs current Apple activity from the same process (%#)', (row, expected) => {
    expect(parseExternalRemoteAssertions(snapshot(row, apple))).toEqual({
      ...idle, apple: true, appleActive: expected,
    });
  });

  it('pairs any matching connection despite newer sessions and older stale activity', () => {
    const fresh = apple.replace('0x02', '0x05').replace('00:03:12', '00:00:02');
    const stale = active.replace('0x04', '0x06').replace('00:01:12', '03:05:01');
    const other = apple.replace('51(', '53(').replace('0x02', '0x07');
    expect(parseExternalRemoteAssertions(snapshot(apple, fresh, stale, active, other))).toEqual({
      ...idle, apple: true, appleActive: true,
    });
    expect(parseExternalRemoteAssertions(snapshot(fresh, other, active, stale))?.appleActive).toBe(false);
    expect(parseExternalRemoteAssertions(snapshot(active))).toEqual(idle);
  });

  it('accepts idle snapshots and ignores resident and post-session wake assertions', () => {
    expect(parseExternalRemoteAssertions(snapshot().split('Kernel')[0] + 'No kernel assertions.\n')).toEqual(idle);
    expect(parseExternalRemoteAssertions(snapshot(
      'pid 50(UURemoteServer): [0x01] 00:15:00 UserIsActive named: "Wake Up Display"',
      'pid 51(screensharingd): [0x02] 00:15:00 UserIsActive named: "Remote user active"',
      'pid 52(UURemote): [0x03] 120:03:12 PreventUserIdleSystemSleep named: "background"',
    ))).toEqual(idle);
  });

  it('requires exact owners, ignores metadata and accepts unrelated legacy assertions', () => {
    expect(parseExternalRemoteAssertions(snapshot(
      uu.replace('UURemoteServer', 'OtherUURemoteServer'),
      apple.replace('screensharingd', 'screensharingd Helper'),
      'pid 53(Process (Worker)): [0x03] 01:00:00 NoDisplaySleepAssertion named: "playback"',
      '\tDetails: example',
      '\tTimeout will fire in 30 secs Action=TimeoutActionRelease',
      '\tCreated for PID: 1',
      '\tResources: audio',
      '\tLocalized= Media',
    ))).toEqual(idle);
  });

  it.each([
    yosei.replace('this display', 'an unknown display'),
    yosei.replace('PreventUserIdleDisplaySleep', 'UserIsActive'),
    yosei.replace('PreventUserIdleDisplaySleep', 'NoDisplaySleepAssertion'),
    yosei.slice(0, -2),
    uu.replace('Disable Display Sleep', 'Other Reason'),
    uu.replace('PreventUserIdleDisplaySleep', 'NoDisplaySleepAssertion'),
    uu.replace('PreventUserIdleDisplaySleep', 'UserIsActive'),
    apple.replace('connected', 'active'),
    apple.replace('PreventSystemSleep', 'UserIsActive'),
    apple.slice(0, -2),
    'Unrecognized line',
  ])('rejects unexpected remote assertions or malformed rows (%#)', (row) => {
    expect(parseExternalRemoteAssertions(snapshot(row))).toBeNull();
  });

  it.each([
    '',
    '\0' + snapshot(),
    snapshot(uu + '\uFFFD'),
    snapshot(uu, uu),
    snapshot() + snapshot(apple),
    snapshot(uu).split('Kernel')[0],
    snapshot(apple).replace('Listed by owning process:', ''),
    snapshot(uu).replace('PreventUserIdleDisplaySleep    1', 'PreventUserIdleDisplaySleep    0'),
    snapshot(apple).replace('PreventSystemSleep             1', 'PreventSystemSleep             0'),
    snapshot().replace('PreventSystemSleep             0', 'PreventSystemSleep             1'),
    snapshot().replace('PreventSystemSleep             0', ''),
    snapshot().replace('PreventUserIdleDisplaySleep    0', 'PreventUserIdleDisplaySleep    2'),
  ])('rejects truncated or inconsistent samples (%#)', (text) => {
    expect(parseExternalRemoteAssertions(text)).toBeNull();
  });
});
