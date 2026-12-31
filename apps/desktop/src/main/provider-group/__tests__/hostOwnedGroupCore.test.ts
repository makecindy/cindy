import { execFile } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { promisify } from 'node:util';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { HOST_IPC_ENTRIES, type HostIpcEntry, type HostIpcOwnerStamp } from '@cindy/maker-shared/host-ipc-registry';
import { PROVIDER_GROUP_IPC } from '../../../shared/providerGroup.js';
import { setHostClientMode } from '../../host-client-mode.js';
import { createGroupFastPolicyStore } from '../fastPolicyStore.js';
import { isDesktopProviderGroupHostOwned } from '../hostOwnedGroup.desktop.js';
import {
  canDeliverHostGroupChangedToWindow,
  createHostGroupChangedBridge,
  deliverHostGroupChangedToWindows,
  hostOwnedGroupWrite,
  type HostGroupChangePayload,
  type HostGroupPushWindow,
  type HostGroupWindowDeliveryCheck,
} from '../hostOwnedGroupCore.js';
import {
  createProviderGroupCutover,
  isProviderGroupHostOwned,
  providerGroupHostDeclaresCommand,
} from '../providerGroupCutoverCore.js';

const execFileAsync = promisify(execFile);

if (process.env.CINDY_TEST_SLOW_FS === '1') {
  vi.setConfig({ testTimeout: 60_000, hookTimeout: 60_000 });
}

const OWNER_A: HostIpcOwnerStamp = { dataOwnerId: 'owner-a', ownerGeneration: 3 };
const OWNER_B: HostIpcOwnerStamp = { dataOwnerId: 'owner-b', ownerGeneration: 4 };
const GROUP_STANDIN_ENTRIES: readonly HostIpcEntry[] = [
  {
    contractVersion: 1,
    audience: ['local'],
    nativeOnly: true,
    sender: 'trusted-app-renderer',
    documentScope: 'connection',
    access: 'write',
    channel: PROVIDER_GROUP_IPC.COMMAND,
    params: [{ type: 'json' }],
    result: { type: 'json' },
  },
];

const MODES = [
  { name: 'client mode with group command declared', hostClientMode: true, entries: GROUP_STANDIN_ENTRIES, cutover: true },
  { name: 'client mode with the contract that ships today', hostClientMode: true, entries: HOST_IPC_ENTRIES, cutover: true },
  { name: 'client mode with empty contract', hostClientMode: true, entries: [] as readonly HostIpcEntry[], cutover: false },
  { name: 'standalone desktop with group command declared', hostClientMode: false, entries: GROUP_STANDIN_ENTRIES, cutover: false },
  { name: 'standalone desktop with the contract that ships today', hostClientMode: false, entries: HOST_IPC_ENTRIES, cutover: false },
  { name: 'standalone desktop with empty contract', hostClientMode: false, entries: [] as readonly HostIpcEntry[], cutover: false },
];

const tempDirs: string[] = [];

afterEach(() => {
  setHostClientMode(false);
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop()!;
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

describe('provider group desktop cutover switch', () => {
  it('keeps the groups with a standalone desktop and hands them to the Host only in client mode, on the contract that ships today', () => {
    expect(providerGroupHostDeclaresCommand(HOST_IPC_ENTRIES)).toBe(true);
    expect(isProviderGroupHostOwned(false, HOST_IPC_ENTRIES)).toBe(false);
    expect(isProviderGroupHostOwned(true, HOST_IPC_ENTRIES)).toBe(true);
    setHostClientMode(false);
    expect(isDesktopProviderGroupHostOwned()).toBe(false);
    setHostClientMode(true);
    expect(isDesktopProviderGroupHostOwned()).toBe(true);
  });

  it.each(MODES)('evaluates the single switch consistently in $name', (mode) => {
    const deliver = vi.fn();
    const groupChanged = vi.fn();
    const catalogChanged = vi.fn();
    const onGroupChanged = vi.fn();
    const cutover = createProviderGroupCutover({
      hostClientMode: mode.hostClientMode,
      entries: mode.entries,
      push: { currentOwner: () => OWNER_A, deliver, groupChanged, catalogChanged },
    });

    expect(cutover.hostOwnsGroups).toBe(mode.cutover);
    if (mode.cutover) {
      expect(cutover.remoteHandlerOptions(onGroupChanged)).toEqual({});
      expect(cutover.receivePush(PROVIDER_GROUP_IPC.CHANGED, { providerId: 'openai' }, OWNER_A)).toBe(true);
      expect(deliver).toHaveBeenCalledTimes(1);
      expect(deliver).toHaveBeenCalledWith(PROVIDER_GROUP_IPC.CHANGED, { providerId: 'openai' }, OWNER_A);
      expect(catalogChanged).toHaveBeenCalledTimes(1);
      expect(groupChanged).toHaveBeenCalledWith('openai');
    } else {
      expect(cutover.remoteHandlerOptions(onGroupChanged)).toEqual({ onGroupChanged });
      expect(cutover.receivePush(PROVIDER_GROUP_IPC.CHANGED, { providerId: 'openai' }, OWNER_A)).toBe(false);
      expect(deliver).not.toHaveBeenCalled();
      expect(catalogChanged).not.toHaveBeenCalled();
      expect(groupChanged).not.toHaveBeenCalled();
    }
  });
});

describe('host-owned provider group writes and disk handoff', () => {
  it('allows writes while desktop owns groups and rejects with PRECONDITION_FAILED once host owns them', async () => {
    let hostOwned = false;
    const write = vi.fn(async (value: string) => `saved:${value}`);
    const guarded = hostOwnedGroupWrite(() => hostOwned, write);

    await expect(guarded('a')).resolves.toBe('saved:a');
    hostOwned = true;
    await expect(guarded('b')).rejects.toMatchObject({ code: 'PRECONDITION_FAILED' });
    expect(write).toHaveBeenCalledTimes(1);
  });

  it('refuses fast-policy writes across main and binding shard files without mutating host-written bytes', async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'cindy-u2-group-handoff-'));
    tempDirs.push(dir);
    const filePath = path.join(dir, 'provider-group-fast-policy.json');
    let hostOwned = false;
    const fast = createGroupFastPolicyStore({
      filePath: () => filePath,
      scopeKey: () => 'owner-a',
      hostOwned: () => hostOwned,
    });

    const prepared = await fast.prepare('openai', true, ['device-b', 'device-c'], () => undefined, true);
    expect(prepared.revision).toBe(1);
    await fast.receive(
      'device-b',
      {
        group: 'openai',
        revision: 1,
        allowFast: true,
        binding: { controllerDeviceId: 'device-b', sessionId: 'sess-1' },
      },
      'device-a',
      () => undefined,
      'sess-1',
    );
    await fast.acknowledge('openai', 'device-b', 1, () => undefined);

    const bindingsDir = `${filePath}.bindings`;
    const shardNamesBefore = fs.readdirSync(bindingsDir).sort();
    expect(shardNamesBefore.length).toBe(1);
    const mainBytesBefore = fs.readFileSync(filePath, 'utf8');
    const shardPath = path.join(bindingsDir, shardNamesBefore[0]!);
    const shardBytesBefore = fs.readFileSync(shardPath, 'utf8');

    hostOwned = true;
    const attempts = await Promise.allSettled([
      fast.prepare('openai', false, ['device-b', 'device-c'], () => undefined, true),
      fast.receive(
        'device-b',
        {
          group: 'openai',
          revision: 2,
          allowFast: false,
          binding: { controllerDeviceId: 'device-b', sessionId: 'sess-2' },
        },
        'device-a',
        () => undefined,
      ),
      fast.acknowledge('openai', 'device-c', 1, () => undefined),
      fast.forgetSessions(['sess-1'], () => undefined),
    ]);
    expect(attempts.every(result => result.status === 'rejected')).toBe(true);
    for (const result of attempts) {
      if (result.status === 'rejected') expect(result.reason).toMatchObject({ code: 'PRECONDITION_FAILED' });
    }

    expect(fs.readFileSync(filePath, 'utf8')).toBe(mainBytesBefore);
    expect(fs.readFileSync(shardPath, 'utf8')).toBe(shardBytesBefore);
    expect(fs.readdirSync(bindingsDir).sort()).toEqual(shardNamesBefore);
    expect(fs.readdirSync(dir).filter(name => name.includes('.tmp'))).toEqual([]);
  });

  it('commits real disk writes before cutover and fences concurrent writes immediately after handoff', async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'cindy-u2-group-fence-'));
    tempDirs.push(dir);
    const target = path.join(dir, 'provider-group-prefs.json');
    let hostOwned = false;
    const persist = hostOwnedGroupWrite(
      () => hostOwned,
      async (revision: number) => {
        const tmp = `${target}.${revision}.tmp`;
        await fs.promises.writeFile(tmp, JSON.stringify({ revision }), 'utf8');
        await fs.promises.rename(tmp, target);
        return revision;
      },
    );

    await expect(persist(1)).resolves.toBe(1);
    const committed = fs.readFileSync(target, 'utf8');
    expect(JSON.parse(committed)).toEqual({ revision: 1 });

    hostOwned = true;
    const burst = await Promise.allSettled([persist(2), persist(3), persist(4), persist(5)]);
    expect(burst.every(r => r.status === 'rejected')).toBe(true);
    for (const r of burst) {
      if (r.status === 'rejected') expect(r.reason).toMatchObject({ code: 'PRECONDITION_FAILED' });
    }
    expect(fs.readFileSync(target, 'utf8')).toBe(committed);
    expect(fs.readdirSync(dir).sort()).toEqual(['provider-group-prefs.json']);
  });
});

describe('provider-group:changed bridge and window delivery', () => {
  it('ignores non-group channels and drops stale, cross-owner, boundary, or malformed group pushes', () => {
    let active: HostIpcOwnerStamp | null = OWNER_A;
    const deliver = vi.fn();
    const groupChanged = vi.fn();
    const catalogChanged = vi.fn();
    const bridge = createHostGroupChangedBridge({
      currentOwner: () => active,
      deliver,
      groupChanged,
      catalogChanged,
    });

    expect(bridge.receive('maker:provider:changed', {}, OWNER_A)).toBe(false);
    expect(bridge.receive(PROVIDER_GROUP_IPC.CHANGED, { providerId: 'openai' }, OWNER_B)).toBe(true);
    expect(bridge.receive(PROVIDER_GROUP_IPC.CHANGED, { providerId: 'openai' }, { dataOwnerId: 'owner-a', ownerGeneration: 2 })).toBe(true);
    expect(bridge.receive(PROVIDER_GROUP_IPC.CHANGED, { providerId: '' }, OWNER_A)).toBe(true);
    expect(bridge.receive(PROVIDER_GROUP_IPC.CHANGED, { providerId: 'openai', extra: 1 }, OWNER_A)).toBe(true);
    expect(bridge.receive(PROVIDER_GROUP_IPC.CHANGED, { refreshProviders: false }, OWNER_A)).toBe(true);
    expect(bridge.receive(PROVIDER_GROUP_IPC.CHANGED, null, OWNER_A)).toBe(true);

    active = null;
    expect(bridge.receive(PROVIDER_GROUP_IPC.CHANGED, { providerId: 'openai' }, OWNER_A)).toBe(true);
    expect(deliver).not.toHaveBeenCalled();
    expect(groupChanged).not.toHaveBeenCalled();
    expect(catalogChanged).not.toHaveBeenCalled();

    active = OWNER_A;
    expect(bridge.receive(PROVIDER_GROUP_IPC.CHANGED, { providerId: 'anthropic' }, OWNER_A)).toBe(true);
    expect(bridge.receive(PROVIDER_GROUP_IPC.CHANGED, { refreshProviders: true }, OWNER_A)).toBe(true);
    expect(bridge.receive(PROVIDER_GROUP_IPC.CHANGED, {}, OWNER_A)).toBe(true);
    expect(deliver).toHaveBeenCalledTimes(3);
    expect(catalogChanged).toHaveBeenCalledTimes(3);
    expect(groupChanged).toHaveBeenCalledTimes(1);
    expect(groupChanged).toHaveBeenCalledWith('anthropic');
  });

  it('evaluates window delivery eligibility for destroyed, prewarmed, sidebar, and app windows', () => {
    const cases: Array<{ name: string; input: HostGroupWindowDeliveryCheck; expected: boolean }> = [
      {
        name: 'trusted main app window',
        input: { destroyed: false, prewarmed: false, sidebar: false, trustedApp: true, trustedRenderer: false },
        expected: true,
      },
      {
        name: 'untrusted non-sidebar window even if trustedRenderer is true',
        input: { destroyed: false, prewarmed: false, sidebar: false, trustedApp: false, trustedRenderer: true },
        expected: false,
      },
      {
        name: 'trusted sidebar window',
        input: { destroyed: false, prewarmed: false, sidebar: true, trustedApp: false, trustedRenderer: true },
        expected: true,
      },
      {
        name: 'untrusted sidebar window even if trustedApp is true',
        input: { destroyed: false, prewarmed: false, sidebar: true, trustedApp: true, trustedRenderer: false },
        expected: false,
      },
      {
        name: 'prewarmed app window',
        input: { destroyed: false, prewarmed: true, sidebar: false, trustedApp: true, trustedRenderer: true },
        expected: false,
      },
      {
        name: 'prewarmed sidebar window',
        input: { destroyed: false, prewarmed: true, sidebar: true, trustedApp: true, trustedRenderer: true },
        expected: false,
      },
      {
        name: 'destroyed app window',
        input: { destroyed: true, prewarmed: false, sidebar: false, trustedApp: true, trustedRenderer: true },
        expected: false,
      },
      {
        name: 'destroyed sidebar window',
        input: { destroyed: true, prewarmed: false, sidebar: true, trustedApp: true, trustedRenderer: true },
        expected: false,
      },
    ];
    for (const item of cases) {
      expect(canDeliverHostGroupChangedToWindow(item.input), item.name).toBe(item.expected);
    }

    const received: string[] = [];
    const live = cases.map(item => ({
      name: item.name,
      check: item.input,
      webContents: { send() { received.push(item.name); } },
    }));
    const count = deliverHostGroupChangedToWindows({
      channel: PROVIDER_GROUP_IPC.CHANGED,
      payload: { providerId: 'openai' },
      ownerStamp: OWNER_A,
      windows: live,
      acceptsWindow: win => canDeliverHostGroupChangedToWindow(win.check),
      currentOwner: () => OWNER_A,
    });
    expect(count).toBe(2);
    expect(received).toEqual(['trusted main app window', 'trusted sidebar window']);
  });

  it('delivers to trusted main and sidebar windows, skips untrusted ones, and halts if owner changes mid-loop', () => {
    const sent: Array<{ name: string; channel: string; payload: HostGroupChangePayload; stamp: HostIpcOwnerStamp }> = [];
    let active: HostIpcOwnerStamp | null = OWNER_A;
    const makeWindow = (name: string, accepted: boolean, onSend?: () => void): HostGroupPushWindow & { name: string; accepted: boolean } => ({
      name,
      accepted,
      webContents: {
        send(channel: string, payload: unknown, stamp: unknown) {
          onSend?.();
          sent.push({
            name,
            channel,
            payload: payload as HostGroupChangePayload,
            stamp: stamp as HostIpcOwnerStamp,
          });
        },
      },
    });

    const broken = makeWindow('broken', true, () => { throw new Error('destroyed'); });
    const main = makeWindow('main', true);
    const prewarmed = makeWindow('prewarmed', false);
    const sidebar = makeWindow('sidebar', true, () => { active = OWNER_B; });
    const afterSwitch = makeWindow('after-switch', true);

    const delivered = deliverHostGroupChangedToWindows({
      channel: PROVIDER_GROUP_IPC.CHANGED,
      payload: { providerId: 'openai' },
      ownerStamp: OWNER_A,
      windows: [broken, main, prewarmed, sidebar, afterSwitch],
      acceptsWindow: win => win.accepted,
      currentOwner: () => active,
    });

    expect(delivered).toBe(2);
    expect(sent.map(item => item.name)).toEqual(['main', 'sidebar']);
    expect(sent.every(item => item.channel === PROVIDER_GROUP_IPC.CHANGED && item.stamp === OWNER_A)).toBe(true);
  });

  it('skips catalog and group invalidation when owner switches mid-delivery and survives destroyed-window check throws', () => {
    let active: HostIpcOwnerStamp | null = OWNER_A;
    const groupChanged = vi.fn();
    const catalogChanged = vi.fn();
    const bridge = createHostGroupChangedBridge({
      currentOwner: () => active,
      deliver: () => { active = OWNER_B; },
      groupChanged,
      catalogChanged,
    });
    expect(bridge.receive(PROVIDER_GROUP_IPC.CHANGED, { providerId: 'openai' }, OWNER_A)).toBe(true);
    expect(catalogChanged).not.toHaveBeenCalled();
    expect(groupChanged).not.toHaveBeenCalled();

    const received: string[] = [];
    active = OWNER_A;
    const windows = [
      { id: 'destroyed', webContents: { send() { received.push('destroyed'); } } },
      { id: 'live', webContents: { send() { received.push('live'); } } },
    ];
    const count = deliverHostGroupChangedToWindows({
      channel: PROVIDER_GROUP_IPC.CHANGED,
      payload: { providerId: 'openai' },
      ownerStamp: OWNER_A,
      windows,
      acceptsWindow: win => {
        if (win.id === 'destroyed') throw new Error('Object has been destroyed');
        return true;
      },
      currentOwner: () => active,
    });
    expect(count).toBe(1);
    expect(received).toEqual(['live']);
  });

  it('hands off group file ownership across separate desktop and host processes under slow-fs without stale overwrite or leftover temp files', async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'cindy-u2-group-proc-handoff-'));
    tempDirs.push(dir);
    const prefsFile = path.join(dir, 'provider-group-prefs.json');
    const desktopRoot = path.resolve(import.meta.dirname, '../../../..');
    const slowArgs = process.env.CINDY_TEST_SLOW_FS === '1'
      ? ['--import', '../host/src/loaders/test-slow-fs.ts']
      : [];

    const desktopScript = `
      import { open, rename, unlink } from 'node:fs/promises';
      import { hostOwnedGroupWrite } from './src/main/provider-group/hostOwnedGroupCore.ts';
      import { isDesktopProviderGroupHostOwned } from './src/main/provider-group/hostOwnedGroup.desktop.ts';
      import { setHostClientMode } from './src/main/host-client-mode.ts';
      const [file] = process.argv.slice(1);
      setHostClientMode(false);
      if (isDesktopProviderGroupHostOwned()) throw new Error('a desktop that is not switched to the Host keeps its groups');
      async function writeAtomic(payload) {
        const tmp = file + '.' + process.pid + '.' + Math.random().toString(16).slice(2) + '.tmp';
        const handle = await open(tmp, 'wx', 0o600);
        try {
          try { await handle.writeFile(JSON.stringify(payload), 'utf8'); } finally { await handle.close(); }
          await rename(tmp, file);
        } catch (err) {
          await unlink(tmp).catch(() => {});
          throw err;
        }
      }
      const preWrite = hostOwnedGroupWrite(isDesktopProviderGroupHostOwned, writeAtomic);
      await preWrite({ writer: 'desktop-pre', rev: 1 });
      setHostClientMode(true);
      if (!isDesktopProviderGroupHostOwned()) throw new Error('the shipped contract must hand the groups to the Host');
      const postWrite = hostOwnedGroupWrite(isDesktopProviderGroupHostOwned, writeAtomic);
      const refused = await Promise.allSettled(
        Array.from({ length: 4 }, (_, idx) => postWrite({ writer: 'desktop-stale-' + idx, rev: 10 + idx })),
      );
      for (const r of refused) {
        if (r.status !== 'rejected' || r.reason?.code !== 'PRECONDITION_FAILED') {
          throw new Error('expected PRECONDITION_FAILED, got ' + JSON.stringify(r));
        }
      }
      const trace = globalThis[Symbol.for('cindy.testSlowFs')];
      const first = trace?.first ?? [];
      const positive = first.filter(ms => ms > 0);
      if (process.env.CINDY_TEST_SLOW_FS === '1' && positive.length === 0) throw new Error('missing positive slowfs delay in desktop child');
      process.stdout.write('# slowfs-exit-trace role=desktop pid=' + process.pid + ' seed=' + (trace?.seed ?? 'none') + ' recorded=' + first.length + ' positive=' + positive.length + ' maxMs=' + (positive.length ? Math.max(...positive) : 0) + ' refused=' + refused.length + '\\n');
    `;

    const hostScript = `
      import { open, readFile, rename, unlink } from 'node:fs/promises';
      import { isDesktopProviderGroupHostOwned } from './src/main/provider-group/hostOwnedGroup.desktop.ts';
      const [file] = process.argv.slice(1);
      if (isDesktopProviderGroupHostOwned()) throw new Error('host process must never see desktop hostOwned=true');
      const before = JSON.parse(await readFile(file, 'utf8'));
      if (before.writer !== 'desktop-pre' || before.rev !== 1) throw new Error('unexpected pre state: ' + JSON.stringify(before));
      for (let rev = 2; rev <= 5; rev += 1) {
        const tmp = file + '.' + process.pid + '.' + rev + '.tmp';
        const handle = await open(tmp, 'wx', 0o600);
        try {
          try { await handle.writeFile(JSON.stringify({ writer: 'host', rev }), 'utf8'); } finally { await handle.close(); }
          await rename(tmp, file);
        } catch (err) {
          await unlink(tmp).catch(() => {});
          throw err;
        }
      }
      const trace = globalThis[Symbol.for('cindy.testSlowFs')];
      const first = trace?.first ?? [];
      const positive = first.filter(ms => ms > 0);
      if (process.env.CINDY_TEST_SLOW_FS === '1' && positive.length === 0) throw new Error('missing positive slowfs delay in host child');
      process.stdout.write('# slowfs-exit-trace role=host pid=' + process.pid + ' seed=' + (trace?.seed ?? 'none') + ' recorded=' + first.length + ' positive=' + positive.length + ' maxMs=' + (positive.length ? Math.max(...positive) : 0) + '\\n');
    `;

    const env = { ...process.env, TSX_DISABLE_CACHE: '1' };
    const desktop = await execFileAsync(process.execPath, ['--import', 'tsx', ...slowArgs, '--input-type=module', '-e', desktopScript, prefsFile], { cwd: desktopRoot, env });
    process.stdout.write(desktop.stdout);
    const host = await execFileAsync(process.execPath, ['--import', 'tsx', ...slowArgs, '--input-type=module', '-e', hostScript, prefsFile], { cwd: desktopRoot, env });
    process.stdout.write(host.stdout);

    expect(JSON.parse(fs.readFileSync(prefsFile, 'utf8'))).toEqual({ writer: 'host', rev: 5 });
    expect(fs.readdirSync(dir).filter(name => name.endsWith('.tmp'))).toEqual([]);

    if (process.env.CINDY_TEST_SLOW_FS === '1') {
      expect(desktop.stdout).toMatch(/role=desktop pid=\d+ seed=\d+ recorded=[1-9]\d* positive=[1-9]\d* maxMs=[1-9]\d* refused=4/);
      expect(host.stdout).toMatch(/role=host pid=\d+ seed=\d+ recorded=[1-9]\d* positive=[1-9]\d* maxMs=[1-9]\d*/);
    } else {
      expect(desktop.stdout).toMatch(/role=desktop pid=\d+ seed=none recorded=0 positive=0 maxMs=0 refused=4/);
      expect(host.stdout).toMatch(/role=host pid=\d+ seed=none recorded=0 positive=0 maxMs=0/);
    }
  }, 60_000);
});
