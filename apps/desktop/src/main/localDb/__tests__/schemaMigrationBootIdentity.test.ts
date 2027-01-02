import { describe, expect, it } from 'vitest';
import {
  bootIdentityFormatVersion,
  isProvenDifferentBoot,
  isValidStoredWindowsBootIdentity,
  isWindowsBootIdentityV2,
  parseWindowsKernelBootEventXml,
} from '../schemaMigrationBootIdentity';

function makeKernelEvent12Xml(overrides: Partial<{
  provider: string;
  eventId: string;
  channel: string;
  processId: string;
  userId: string;
  recordId: string;
  timeCreated: string;
  startTime: string;
}> = {}): string {
  const provider = overrides.provider ?? 'Microsoft-Windows-Kernel-General';
  const eventId = overrides.eventId ?? '12';
  const channel = overrides.channel ?? 'System';
  const processId = overrides.processId ?? '4';
  const userId = overrides.userId ?? 'S-1-5-18';
  const recordId = overrides.recordId ?? '4708';
  const timeCreated = overrides.timeCreated ?? '2026-12-30T08:56:48.0314296Z';
  const startTime = overrides.startTime ?? '2026-12-30T08:56:47.5000000Z';
  return `<Event xmlns='http://schemas.microsoft.com/win/2004/08/events/event'><System><Provider Name='${provider}' Guid='{a68ca8b7-004f-d7b6-a698-07e2de0f1f5d}'/><EventID>${eventId}</EventID><Version>0</Version><Level>4</Level><Task>1</Task><Opcode>0</Opcode><Keywords>0x8000000000000080</Keywords><TimeCreated SystemTime='${timeCreated}'/><EventRecordID>${recordId}</EventRecordID><Correlation/><Execution ProcessID='${processId}' ThreadID='8'/><Channel>${channel}</Channel><Computer>DESKTOP-4KB5K9I</Computer><Security UserID='${userId}'/></System><EventData><Data Name='MajorVersion'>10</Data><Data Name='MinorVersion'>0</Data><Data Name='BuildVersion'>26100</Data><Data Name='QfeVersion'>9974</Data><Data Name='ServiceVersion'>0</Data><Data Name='BootMode'>0</Data><Data Name='StartTime'>${startTime}</Data></EventData></Event>`;
}

describe('schemaMigrationBootIdentity', () => {
  it('derives distinct deterministic win32:v2 identities across real cold restarts', () => {
    const boot1 = parseWindowsKernelBootEventXml(
      makeKernelEvent12Xml({
        recordId: '3378',
        timeCreated: '2026-12-10T15:38:43.0000000Z',
        startTime: '2026-12-10T15:38:42.5000000Z',
      }),
    );
    const boot2 = parseWindowsKernelBootEventXml(
      makeKernelEvent12Xml({
        recordId: '4533',
        timeCreated: '2026-12-30T08:42:37.0311589Z',
        startTime: '2026-12-30T08:42:36.5000000Z',
      }),
    );
    const boot3 = parseWindowsKernelBootEventXml(
      makeKernelEvent12Xml({
        recordId: '4708',
        timeCreated: '2026-12-30T08:56:48.0314296Z',
        startTime: '2026-12-30T08:56:47.5000000Z',
      }),
    );
    const boot3Again = parseWindowsKernelBootEventXml(
      makeKernelEvent12Xml({
        recordId: '4708',
        timeCreated: '2026-12-30T08:56:48.0314296Z',
        startTime: '2026-12-30T08:56:47.5000000Z',
      }),
    );

    expect(boot1).toBeTruthy();
    expect(boot2).toBeTruthy();
    expect(boot3).toBeTruthy();
    expect(isWindowsBootIdentityV2(boot1!)).toBe(true);
    expect(isWindowsBootIdentityV2(boot2!)).toBe(true);
    expect(isWindowsBootIdentityV2(boot3!)).toBe(true);
    expect(boot3).toBe(boot3Again);
    expect(new Set([boot1, boot2, boot3]).size).toBe(3);
  });

  it('still changes across cold restart when the system clock is rolled back to the prior boot time', () => {
    const first = parseWindowsKernelBootEventXml(
      makeKernelEvent12Xml({
        recordId: '4533',
        timeCreated: '2026-12-30T08:42:37.0311589Z',
        startTime: '2026-12-30T08:42:36.5000000Z',
      }),
    );
    const afterRollbackRestart = parseWindowsKernelBootEventXml(
      makeKernelEvent12Xml({
        recordId: '4708',
        timeCreated: '2026-12-30T08:42:37.0311589Z',
        startTime: '2026-12-30T08:42:36.5000000Z',
      }),
    );

    expect(first).toBeTruthy();
    expect(afterRollbackRestart).toBeTruthy();
    expect(isProvenDifferentBoot(first, afterRollbackRestart)).toBe(true);
  });

  it('fails closed (returns null) when Event 12 XML is missing, malformed, forged, or multi-event', () => {
    expect(parseWindowsKernelBootEventXml('')).toBeNull();
    expect(parseWindowsKernelBootEventXml('   ')).toBeNull();
    expect(parseWindowsKernelBootEventXml(makeKernelEvent12Xml({ provider: 'Other-Provider' }))).toBeNull();
    expect(parseWindowsKernelBootEventXml(makeKernelEvent12Xml({ eventId: '13' }))).toBeNull();
    expect(parseWindowsKernelBootEventXml(makeKernelEvent12Xml({ channel: 'Application' }))).toBeNull();
    expect(parseWindowsKernelBootEventXml(makeKernelEvent12Xml({ processId: '1234' }))).toBeNull();
    expect(parseWindowsKernelBootEventXml(makeKernelEvent12Xml({ userId: 'S-1-5-21-1000' }))).toBeNull();
    expect(parseWindowsKernelBootEventXml(makeKernelEvent12Xml({ recordId: '0' }))).toBeNull();
    expect(parseWindowsKernelBootEventXml(makeKernelEvent12Xml({ startTime: 'not-a-timestamp' }))).toBeNull();
    expect(parseWindowsKernelBootEventXml(makeKernelEvent12Xml({ timeCreated: '2026-12-30' }))).toBeNull();
    const single = makeKernelEvent12Xml();
    expect(parseWindowsKernelBootEventXml(`${single}${single}`)).toBeNull();
  });

  it('never compares legacy win32:<guid> directly against win32:v2:<uuid>', () => {
    const legacy = 'win32:d0cd612f-ecf6-11f1-bddc-b08027d179ae';
    const v2A = 'win32:v2:11111111-1111-5111-8111-111111111111';
    const v2B = 'win32:v2:22222222-2222-5222-8222-222222222222';
    const malformed = 'win32:v3:33333333-3333-5333-8333-333333333333';

    expect(bootIdentityFormatVersion(legacy)).toBe('win32:v1');
    expect(bootIdentityFormatVersion(v2A)).toBe('win32:v2');
    expect(bootIdentityFormatVersion(malformed)).toBe('win32:unknown');

    expect(isWindowsBootIdentityV2(legacy)).toBe(false);
    expect(isWindowsBootIdentityV2(v2A)).toBe(true);
    expect(isValidStoredWindowsBootIdentity(legacy)).toBe(true);
    expect(isValidStoredWindowsBootIdentity(v2A)).toBe(true);
    expect(isValidStoredWindowsBootIdentity(malformed)).toBe(false);

    expect(isProvenDifferentBoot(legacy, v2A)).toBe(false);
    expect(isProvenDifferentBoot(v2A, legacy)).toBe(false);
    expect(isProvenDifferentBoot(v2A, v2A)).toBe(false);
    expect(isProvenDifferentBoot(v2A, v2B)).toBe(true);
    expect(isProvenDifferentBoot(null, v2A)).toBe(false);
    expect(isProvenDifferentBoot(v2A, null)).toBe(false);
    expect(isProvenDifferentBoot(malformed, v2A)).toBe(false);
    expect(isProvenDifferentBoot(malformed, 'win32:v3:44444444-4444-5444-8444-444444444444')).toBe(false);
    expect(isProvenDifferentBoot('darwin:11111111-1111-4111-8111-111111111111', 'darwin:22222222-2222-4222-8222-222222222222')).toBe(true);
    expect(isProvenDifferentBoot('linux:11111111-1111-4111-8111-111111111111', 'linux:22222222-2222-4222-8222-222222222222')).toBe(true);
  });
});
