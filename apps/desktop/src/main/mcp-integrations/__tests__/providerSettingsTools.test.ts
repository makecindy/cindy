import { describe, expect, it, vi } from 'vitest';
import type { ProviderSettingsRequest } from '@cindy/mcps';
import { applyProviderGroupPatch, runProviderSettingsRequest } from '../providerSettingsTools.js';
import type { ProviderManagementRequest } from '../../../shared/providerManagement.js';
import type { ProviderGroupCandidate, ProviderGroupConfig, ProviderGroupMember } from '../../../shared/providerGroup.js';

// Unit: provider-groups.md §3/§10 and the settings page (ProviderGroupSection,
// ProviderGroupAddDialog, SubscriptionFastSetting). The management commands own
// storage and conflicts; these cases pin the caller adapter's settings-page rules
// and that every write is a conditional save of the snapshot it just read.
const member = (key: string, patch: Partial<ProviderGroupMember> = {}): ProviderGroupMember => ({
  key, kind: key === 'local' ? 'local' : key.startsWith('share:') ? 'share' : 'device',
  agentDeviceId: key === 'local' ? null : key.startsWith('share:') ? `share:${key.split(':')[1]}` : key.split(':')[1]!,
  providerId: 'anthropic', limit: 4, weight: 1, paused: false, ...patch,
});
const config = (members: ProviderGroupMember[], patch: Partial<ProviderGroupConfig> = {}): ProviderGroupConfig =>
  ({ strategy: 'expiring', autoSwitch: true, members, ...patch });
const candidate = (key: string, patch: Partial<ProviderGroupCandidate> = {}): ProviderGroupCandidate => ({
  key, kind: 'device', agentDeviceId: key.split(':')[1]!, providerId: 'anthropic', label: 'Studio', providerName: 'Claude · someone@example.com', ...patch,
});

function setup(current: ProviderGroupConfig | null, options: { fast?: boolean; candidates?: ProviderGroupCandidate[] } = {}) {
  let live = true;
  const guard = () => { if (!live) throw new Error('REVOKED'); };
  const local = vi.fn(async (request: ProviderManagementRequest, assertCurrent: () => void): Promise<unknown> => {
    assertCurrent();
    const command = request.command;
    switch (command.action) {
      case 'get': return { providerId: 'anthropic', config: current, members: [] };
      case 'candidates': return options.candidates ?? [];
      case 'save-if-current': return { providerId: 'anthropic', config: command.config, members: [] };
      case 'delete-if-current': return { providerId: 'anthropic', config: null, members: [] };
      case 'get-fast-policy': return { supported: options.fast ?? false, allowFast: true };
      case 'set-fast-policy': return { supported: true, allowFast: command.allowFast };
      case 'get-visibility': return { quota: true, usage: false };
      case 'set-visibility': return { quota: true, usage: command.visibility.usage ?? false };
      default: throw new Error('unexpected');
    }
  });
  const remote = vi.fn(async (_device: string, request: ProviderManagementRequest, assertCurrent: () => void) => local(request, assertCurrent));
  return { local, remote, guard, revoke: () => { live = false; } };
}
const commands = (fn: ReturnType<typeof setup>['local']) => fn.mock.calls.map(([request]) => request.command.action);
const run = (request: ProviderSettingsRequest, s: ReturnType<typeof setup>, redact = false) =>
  runProviderSettingsRequest(request, s, s.guard, redact);

describe('provider group settings adapter', () => {
  it('saves a patch against the exact group it read, so a concurrent edit becomes a conflict', async () => {
    const current = config([member('local'), member('device:pc-2:anthropic')]);
    const s = setup(current);
    const result = await run({ target: 'group', providerId: 'anthropic', change: { action: 'save', autoSwitch: false,
      update: [{ key: 'device:pc-2:anthropic', paused: true, limit: 2 }, { key: 'local', limit: null }] } }, s);
    expect(commands(s.local)).toEqual(['get', 'save-if-current']);
    const save = s.local.mock.calls[1]![0].command;
    expect(save).toMatchObject({ action: 'save-if-current', providerId: 'anthropic', expectedConfig: current });
    expect(save).toMatchObject({ config: { autoSwitch: false, members: [
      expect.not.objectContaining({ limitSet: true }), { key: 'device:pc-2:anthropic', paused: true, limit: 2, limitSet: true },
    ] } });
    expect(result).toMatchObject({ scope: 'local', deviceId: 'local', saved: true });
  });

  it('creates a group from candidates like the add dialog, with the local computer included', async () => {
    const s = setup(null, { candidates: [candidate('device:pc-2:anthropic', { hostDeviceId: 'ignored' })] });
    await run({ target: 'group', providerId: 'anthropic', change: { action: 'save', add: ['device:pc-2:anthropic'] } }, s);
    expect(commands(s.local)).toEqual(['get', 'candidates', 'save-if-current']);
    expect(s.local.mock.calls[2]![0].command).toMatchObject({ expectedConfig: null, config: { strategy: 'expiring', autoSwitch: true,
      members: [{ key: 'local', kind: 'local', paused: false }, { key: 'device:pc-2:anthropic', label: 'Studio', limit: 4, weight: 1 }] } });
  });

  it.each([
    ['blocked candidate', null, { add: ['device:pc-2:anthropic'] }, [candidate('device:pc-2:anthropic', { blocked: 'offline' })]],
    ['no group and nothing to add', null, { autoSwitch: false }, []],
    ['removing the local computer', config([member('local'), member('device:pc-2:anthropic')]), { remove: ['local'] }, []],
    ['removing the last member', config([member('device:pc-2:anthropic')]), { remove: ['device:pc-2:anthropic'] }, []],
    ['weight outside weighted strategy', config([member('local')]), { update: [{ key: 'local', weight: 5 }] }, []],
    ['weight after switching away from weighted', config([member('local')], { strategy: 'weighted' }),
      { strategy: 'order', update: [{ key: 'local', weight: 5 }] }, []],
    ['unknown member', config([member('local')]), { update: [{ key: 'device:x:anthropic', paused: true }] }, []],
    ['incomplete order', config([member('local'), member('device:pc-2:anthropic')]), { order: ['local'] }, []],
    ['local swapped with another computer', config([member('local'), member('device:pc-2:anthropic')]),
      { order: ['device:pc-2:anthropic', 'local'] }, []],
  ] as const)('rejects %s without writing', (_name, current, patch, candidates) => {
    expect(() => applyProviderGroupPatch('anthropic', current, { action: 'save', ...patch } as never, [...candidates]))
      .toThrow('[INVALID_CHANGE]');
  });

  it('edits weights under weighted and keeps one computer\'s accounts together when reordering', () => {
    const current = config([member('local'), member('device:pc-2:anthropic'), member('device:pc-3:anthropic'),
      member('device:pc-2:anthropic-2', { providerId: 'anthropic-2' })], { strategy: 'weighted' });
    const next = applyProviderGroupPatch('anthropic', current, { action: 'save', update: [{ key: 'device:pc-3:anthropic', weight: 20 }],
      order: ['local', 'device:pc-3:anthropic', 'device:pc-2:anthropic-2', 'device:pc-2:anthropic'] });
    expect(next.members.map(entry => entry.key)).toEqual(['local', 'device:pc-3:anthropic', 'device:pc-2:anthropic-2', 'device:pc-2:anthropic']);
    expect(next.members[1]).toMatchObject({ weight: 20 });
    expect(current.members[2]).toMatchObject({ weight: 1 });
  });

  it('only changes the group Fast switch where the provider offers it', async () => {
    const current = config([member('local')]);
    const unsupported = setup(current, { fast: false });
    await expect(run({ target: 'group', providerId: 'anthropic', change: { action: 'save', allowFast: false } }, unsupported))
      .rejects.toThrow('UNSUPPORTED_CAPABILITY');
    expect(commands(unsupported.local)).toEqual(['get', 'get-fast-policy']);
    const supported = setup(current, { fast: true });
    await run({ target: 'group', providerId: 'anthropic', change: { action: 'save', allowFast: false } }, supported);
    expect(supported.local.mock.calls.at(-1)![0].command).toMatchObject({ action: 'save-if-current', config: { allowFast: false } });
  });

  it('deletes only the snapshot it read and reports a missing group', async () => {
    const current = config([member('local')]);
    const s = setup(current);
    expect(await run({ target: 'group', providerId: 'anthropic', change: { action: 'delete' } }, s)).toMatchObject({ deleted: true });
    expect(s.local.mock.calls[1]![0].command).toEqual({ action: 'delete-if-current', providerId: 'anthropic', expectedConfig: current });
    await expect(run({ target: 'group', providerId: 'anthropic', change: { action: 'delete' } }, setup(null))).rejects.toThrow('NOT_FOUND');
  });

  it('routes only to the explicit computer and redacts account identities for plugins', async () => {
    const s = setup(config([member('device:pc-2:anthropic', { providerName: 'Claude · someone@example.com' })]),
      { candidates: [candidate('device:pc-3:anthropic')] });
    const read = await run({ target: 'group', device: 'pc-1', providerId: 'anthropic', change: { action: 'get' } }, s, true);
    expect(read).toMatchObject({ scope: 'remote', deviceId: 'pc-1', group: { config: { members: [{ providerName: 'Claude' }] } } });
    const list = await run({ target: 'group', device: 'pc-1', providerId: 'anthropic', change: { action: 'candidates' } }, s, true);
    expect(JSON.stringify(list)).not.toContain('someone@example.com');
    expect(s.remote).toHaveBeenCalledTimes(2);
    expect(s.remote.mock.calls[0]![0]).toBe('pc-1');
  });

  it('stops before writing when the caller is revoked after the read', async () => {
    const s = setup(config([member('local')]));
    s.local.mockImplementationOnce(async () => { s.revoke(); return { providerId: 'anthropic', config: config([member('local')]), members: [] }; });
    await expect(run({ target: 'group', providerId: 'anthropic', change: { action: 'save', autoSwitch: false } }, s)).rejects.toThrow('REVOKED');
    expect(s.local).toHaveBeenCalledTimes(1);
  });
});

describe('provider policy adapter', () => {
  it('reads Fast and share visibility independently', async () => {
    const s = setup(null, { fast: true });
    expect(await run({ target: 'policy', providerId: 'anthropic', change: { action: 'get' } }, s)).toEqual({
      scope: 'local', deviceId: 'local', providerId: 'anthropic',
      allowFast: { supported: true, allowFast: true }, shareVisibility: { quota: true, usage: false },
    });
    const old = setup(null);
    old.local.mockRejectedValueOnce(new Error('[UNSUPPORTED_CAPABILITY] old computer'));
    expect(await run({ target: 'policy', providerId: 'anthropic', change: { action: 'get' } }, old))
      .toMatchObject({ allowFast: { error: 'UNSUPPORTED_CAPABILITY' }, shareVisibility: { quota: true } });
    expect(await run({ target: 'policy', providerId: 'custom', change: { action: 'get' } }, setup(null, { fast: false })))
      .toMatchObject({ allowFast: { supported: false } });
  });

  it('sets Fast only where the switch is shown and patches only the given visibility field', async () => {
    const unsupported = setup(null, { fast: false });
    await expect(run({ target: 'policy', providerId: 'custom', change: { action: 'set', setting: 'allowFast', value: false } }, unsupported))
      .rejects.toThrow('UNSUPPORTED_CAPABILITY');
    expect(commands(unsupported.local)).toEqual(['get-fast-policy']);
    const s = setup(null, { fast: true });
    expect(await run({ target: 'policy', providerId: 'anthropic', change: { action: 'set', setting: 'allowFast', value: false } }, s))
      .toMatchObject({ setting: 'allowFast', allowFast: { supported: true, allowFast: false } });
    expect(s.local.mock.calls[1]![0]).toEqual({ action: 'manage-share', command: { action: 'set-fast-policy', providerId: 'anthropic', allowFast: false } });
    await run({ target: 'policy', providerId: 'anthropic', change: { action: 'set', setting: 'shareVisibility', value: { usage: true } } }, s);
    expect(s.local.mock.calls.at(-1)![0].command).toEqual({ action: 'set-visibility', providerId: 'anthropic', visibility: { usage: true } });
  });
});
