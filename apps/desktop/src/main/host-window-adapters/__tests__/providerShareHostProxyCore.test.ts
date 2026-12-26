import { EventEmitter } from 'node:events';
import { mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { IpcMainInvokeEvent } from 'electron';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { HostIpcEntry, HostIpcOwnerStamp } from '@cindy/maker-shared/host-ipc-registry';
import { createIpcError } from '../../../shared/ipc-errors';
import { PROVIDER_SHARE_IPC } from '../../../shared/providerShare';
import { registerHostIpcProxies } from '../../host-ipc-proxy';
import { createProviderShareHostProxy, isProviderShareHostProxyChannel } from '../providerShareHostProxyCore';
import { providerShareRosterCsv, type ProviderShareRosterSnapshot } from '../providerShareRosterSaveCore';
import { createProviderShareWindowDispatch } from '../providerShareWindowDispatchCore';

vi.mock('electron', () => ({ BrowserWindow: {} }));

const NOW = Date.parse('2026-12-25T00:00:00.000Z');
const OWNER = { dataOwnerId: 'owner-a', ownerGeneration: 3 };
const NEXT = { dataOwnerId: 'owner-b', ownerGeneration: 4 };
const LINK = `https://cindy.example/provider-share/join#${'B'.repeat(43)}`;
const CREATE = { action: 'create-link', providerId: 'anthropic' };
const created = (over: Record<string, unknown> = {}) =>
  ({ linkId: 'l-1', link: LINK, expiresAt: new Date(NOW + 60_000).toISOString(), ...over });
const roster = (over: Partial<ProviderShareRosterSnapshot> = {}): ProviderShareRosterSnapshot => ({
  providerId: 'anthropic', generation: 'share-runtime:1', membership: '[["m-1"]]',
  rows: [{ shareId: 's-1', memberId: 'm-1', displayName: '=Mia', note: 'lead', status: 'active' }], ...over,
});

const base = { contractVersion: 1, audience: ['local'], nativeOnly: true, sender: 'trusted-app-renderer', documentScope: 'connection' } as const;
const COMMAND_ENTRY: HostIpcEntry = { ...base, access: 'write', channel: PROVIDER_SHARE_IPC.COMMAND, params: [{ type: 'json' }], result: { type: 'json' } };
const ROSTER_ENTRY: HostIpcEntry = {
  ...base, access: 'read', channel: PROVIDER_SHARE_IPC.EXPORT_ROSTER, params: [{ type: 'string' }, { type: 'json' }], result: { type: 'json' },
};

type Stage = 'command' | 'read-1' | 'pick' | 'read-2';
type Win = { name: string };

const dirs: string[] = [];
afterEach(() => {
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

function harness() {
  const dir = mkdtempSync(join(tmpdir(), 'share-proxy-'));
  dirs.push(dir);
  const target = join(dir, 'roster.csv');
  const state = {
    owner: OWNER as HostIpcOwnerStamp | null,
    owns: true,
    trusted: true,
    window: true,
    pick: target as string | null,
    command: async (): Promise<unknown> => created(),
    reads: [roster(), roster()] as unknown[],
    during: undefined as ((stage: Stage) => void) | undefined,
  };
  const destroyed = { value: false };
  const sender = Object.assign(new EventEmitter(), { id: 1, isDestroyed: () => destroyed.value });
  const event = { sender, senderFrame: { url: 'app://cindy/', parent: null } } as unknown as IpcMainInvokeEvent;
  const rememberIssued = vi.fn();
  const dispatch = createProviderShareWindowDispatch<{ webContents: { send(): void } }>({
    windows: () => [],
    role: () => 'app',
    currentOwner: () => state.owner,
    focusMain: () => null,
    notify: vi.fn(),
    translate: key => key,
    notesChanged: () => false,
    rememberIssued,
    now: () => NOW,
    hostOwnsShareEvents: () => state.owns,
  });
  const caller: Win = { name: 'caller' };
  const pickFile = vi.fn(async (_win: Win, _name: string) => {
    state.during?.('pick');
    return state.pick;
  });
  const adapter = createProviderShareHostProxy<IpcMainInvokeEvent, Win>({
    assertTrusted: candidate => {
      if (!state.trusted || candidate.sender.isDestroyed()) throw createIpcError('PERMISSION_DENIED', 'Untrusted caller');
    },
    currentOwner: () => state.owner,
    issuedLink: (command, result, owner) => dispatch.issuedLink(command, result, owner),
    window: () => (state.window ? caller : null),
    pickFile,
    now: () => NOW,
    tempName: () => 'fixed',
  });
  let readCount = 0;
  const host = vi.fn(async (entry: HostIpcEntry, args: readonly unknown[], _document?: { signal: AbortSignal }) => {
    if (entry.channel === PROVIDER_SHARE_IPC.COMMAND) {
      const result = await state.command();
      state.during?.('command');
      return result;
    }
    readCount += 1;
    const next = state.reads.shift();
    state.during?.(readCount === 1 ? 'read-1' : 'read-2');
    if (next instanceof Error) throw next;
    return next;
  });
  const handlers = new Map<string, (event: IpcMainInvokeEvent, ...args: unknown[]) => unknown>();
  const admit = vi.fn(() => {
    if (!state.trusted) throw createIpcError('PERMISSION_DENIED', 'Untrusted caller');
  });
  registerHostIpcProxies({
    ipcMain: { removeHandler: vi.fn(), handle: (name: string, fn: never) => handlers.set(name, fn) } as never,
    entries: [COMMAND_ENTRY, ROSTER_ENTRY],
    proxy: { invoke: host, captureEvent: () => async () => {}, invalidate: () => {} },
    admit: { 'trusted-app-renderer': admit, 'trusted-main-shell-renderer': admit, 'trusted-main-window-main-frame': admit },
    invoke: (ipcEvent, entry, args, document) => isProviderShareHostProxyChannel(entry.channel)
      ? adapter.invoke(ipcEvent, entry.channel, args, document, wire => host(entry, wire, document))
      : host(entry, args, document),
  });
  const close = () => { destroyed.value = true; sender.emit('destroyed'); };
  const navigate = () => sender.emit('did-navigate');
  return {
    state, target, host, pickFile, rememberIssued, caller, close, navigate,
    command: (...args: unknown[]) => handlers.get(PROVIDER_SHARE_IPC.COMMAND)!(event, ...args),
    exportRoster: (...args: unknown[]) => handlers.get(PROVIDER_SHARE_IPC.EXPORT_ROSTER)!(event, ...args),
    hostReads: () => host.mock.calls.filter(([entry]) => entry === ROSTER_ENTRY).map(([, args]) => args),
    files: () => readdirSync(dir).sort(),
  };
}

describe('provider share command through the Host proxy', () => {
  it('forwards create-link once unchanged and registers the issued link once for the owner that asked', async () => {
    const h = harness();
    const answer = created();
    h.state.command = async () => answer;
    await expect(h.command(CREATE)).resolves.toBe(answer);
    expect(h.host).toHaveBeenCalledExactlyOnceWith(COMMAND_ENTRY, [CREATE], expect.objectContaining({ signal: expect.any(AbortSignal) }));
    expect(h.rememberIssued).toHaveBeenCalledExactlyOnceWith(LINK, answer.expiresAt);
  });

  it.each([
    ['the account switches while the Host creates the link', (h: ReturnType<typeof harness>) => {
      h.state.during = stage => { if (stage === 'command') h.state.owner = NEXT; };
    }],
    ['the account boundary is pending when the command starts', (h: ReturnType<typeof harness>) => {
      h.state.owner = null;
      h.state.during = stage => { if (stage === 'command') h.state.owner = OWNER; };
    }],
    ['the window closes before the answer arrives', (h: ReturnType<typeof harness>) => {
      h.state.during = stage => { if (stage === 'command') h.close(); };
    }],
    ['the window navigates away before the answer arrives', (h: ReturnType<typeof harness>) => {
      h.state.during = stage => { if (stage === 'command') h.navigate(); };
    }],
    ['the link the Host returns has already expired', (h: ReturnType<typeof harness>) => {
      h.state.command = async () => created({ expiresAt: new Date(NOW).toISOString() });
    }],
    ['Host events are still owned by the local runtime', (h: ReturnType<typeof harness>) => {
      h.state.owns = false;
    }],
  ])('does not register a copyable link when %s', async (_name, arrange) => {
    const h = harness();
    arrange(h);
    await h.command(CREATE);
    expect(h.host).toHaveBeenCalledOnce();
    expect(h.rememberIssued).not.toHaveBeenCalled();
  });

  it('keeps the Host failure as the answer and other actions never register a link', async () => {
    const h = harness();
    const failure = createIpcError('PRECONDITION_FAILED', 'The account changed during provider management');
    h.state.command = async () => { throw failure; };
    await expect(h.command(CREATE)).rejects.toBe(failure);
    h.state.command = async () => created();
    const revoke = { action: 'revoke-link', providerId: 'anthropic', linkId: 'l-1' };
    await h.command(revoke);
    expect(h.host.mock.calls.map(([, args]) => args)).toEqual([[CREATE], [revoke]]);
    expect(h.rememberIssued).not.toHaveBeenCalled();
  });

  it('rejects an untrusted caller before the Host sees the command', async () => {
    const h = harness();
    h.state.trusted = false;
    await expect(h.command(CREATE)).rejects.toMatchObject({ code: 'PERMISSION_DENIED' });
    expect(h.host).not.toHaveBeenCalled();
    expect(h.rememberIssued).not.toHaveBeenCalled();
  });
});

describe('provider share roster export through the Host proxy', () => {
  it('reads the roster from the Host twice with the renderer owner and saves it from the calling window', async () => {
    const h = harness();
    writeFileSync(h.target, 'old');
    await expect(h.exportRoster(' anthropic ', OWNER)).resolves.toBeUndefined();
    expect(h.hostReads()).toEqual([['anthropic', OWNER], ['anthropic', OWNER]]);
    expect(h.pickFile).toHaveBeenCalledExactlyOnceWith(h.caller, 'cindy-member-roster-2026-12-25T00-00-00-000Z.csv');
    expect(readFileSync(h.target, 'utf8')).toBe(providerShareRosterCsv(roster().rows, new Date(NOW).toISOString()));
    expect(h.files()).toEqual(['roster.csv']);
  });

  type Arrange = ((h: ReturnType<typeof harness>) => void) | null;
  it.each<[string, unknown[], string, Arrange]>([
    ['a blank provider', ['  ', OWNER], 'INVALID_PARAMS', null],
    ['a malformed owner stamp', ['anthropic', { dataOwnerId: 'owner-a', ownerGeneration: -1 }], 'INVALID_PARAMS', null],
    ['an owner stamp from another account', ['anthropic', NEXT], 'PRECONDITION_FAILED', null],
    ['an account boundary in progress', ['anthropic', OWNER], 'PRECONDITION_FAILED', h => { h.state.owner = null; }],
    ['a caller without a window', ['anthropic', OWNER], 'PERMISSION_DENIED', h => { h.state.window = false; }],
    ['an untrusted caller', ['anthropic', OWNER], 'PERMISSION_DENIED', h => { h.state.trusted = false; }],
  ])('refuses %s before reading the Host or opening a dialog', async (_name, args, code, arrange) => {
    const h = harness();
    arrange?.(h);
    await expect(h.exportRoster(...args)).rejects.toMatchObject({ code });
    expect(h.host).not.toHaveBeenCalled();
    expect(h.pickFile).not.toHaveBeenCalled();
  });

  it.each([
    ['read-1', 'switches account', 'PRECONDITION_FAILED', 1, 0],
    ['pick', 'switches account', 'PRECONDITION_FAILED', 1, 1],
    ['read-2', 'switches account', 'PRECONDITION_FAILED', 2, 1],
    ['read-1', 'closes the window', 'CONNECTION_CANCELLED', 1, 0],
    ['pick', 'closes the window', 'CONNECTION_CANCELLED', 1, 1],
    ['read-2', 'navigates away', 'CONNECTION_CANCELLED', 2, 1],
    ['pick', 'loses trust', 'PERMISSION_DENIED', 1, 1],
  ] as const)('keeps the existing file when the caller %2$s during %1$s', async (stage, change, code, reads, picks) => {
    const h = harness();
    writeFileSync(h.target, 'old');
    h.state.during = current => {
      if (current !== stage) return;
      if (change === 'switches account') h.state.owner = NEXT;
      else if (change === 'closes the window') h.close();
      else if (change === 'navigates away') h.navigate();
      else h.state.trusted = false;
    };
    await expect(h.exportRoster('anthropic', OWNER)).rejects.toMatchObject({ code });
    expect(h.hostReads()).toHaveLength(reads);
    expect(h.pickFile).toHaveBeenCalledTimes(picks);
    expect(readFileSync(h.target, 'utf8')).toBe('old');
    expect(h.files()).toEqual(['roster.csv']);
  });

  it('leaves the target alone when the dialog is cancelled, the Host read fails or the roster changes before replace', async () => {
    const h = harness();
    writeFileSync(h.target, 'old');
    h.state.pick = null;
    await expect(h.exportRoster('anthropic', OWNER)).resolves.toBeUndefined();
    h.state.pick = h.target;
    h.state.reads = [new Error('socket closed')];
    await expect(h.exportRoster('anthropic', OWNER)).rejects.toMatchObject({ code: 'PRECONDITION_FAILED' });
    h.state.reads = [roster(), roster({ membership: '[["m-1"],["m-2"]]' })];
    await expect(h.exportRoster('anthropic', OWNER)).rejects.toMatchObject({ code: 'PRECONDITION_FAILED', message: expect.stringContaining('roster changed') });
    expect(h.hostReads()).toHaveLength(4);
    expect(h.pickFile).toHaveBeenCalledTimes(2);
    expect(readFileSync(h.target, 'utf8')).toBe('old');
    expect(h.files()).toEqual(['roster.csv']);
  });
});
