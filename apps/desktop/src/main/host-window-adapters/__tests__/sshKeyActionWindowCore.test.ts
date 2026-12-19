import { randomUUID } from 'node:crypto';
import { EventEmitter } from 'node:events';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import type { HostIpcEntry } from '@cindy/maker-shared/host-ipc-registry';
import { afterEach, expect, it } from 'vitest';
import { captureSshKeySelection, createSshKeyOperations } from '../../remote-ssh/sshKeyOperationsCore.js';
import type { AddKeyToAgentResult, LocalSshKey } from '../../remote-ssh/ssh-keys.js';
import { throwIpcError } from '../../utils/ipcValidate.js';
import { createSshKeyActionWindowCore, isSshKeyAction } from '../sshKeyActionWindowCore.js';

const cleanups: (() => unknown)[] = [];
afterEach(async () => { for (const cleanup of cleanups.splice(0).reverse()) await cleanup(); });

const listEntry = { channel: 'maker:remote-ssh:list-local-keys' } as HostIpcEntry;
const readPubkeyEntry = { channel: 'maker:remote-ssh:read-pubkey' } as HostIpcEntry;
const buildInstallCmdEntry = { channel: 'maker:remote-ssh:build-install-cmd' } as HostIpcEntry;
const generateEntry = { channel: 'maker:remote-ssh:generate-key' } as HostIpcEntry;
const loadEntry = { channel: 'maker:remote-ssh:add-key-to-agent' } as HostIpcEntry;
const loaded: AddKeyToAgentResult = { success: true, failureReason: null, errorHint: null, stderr: '' };

function makeFixture() {
  const root = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), 'kw-')));
  cleanups.push(() => fs.rmSync(root, { recursive: true, force: true }));
  const directory = path.join(root, '.ssh');
  fs.mkdirSync(directory, { recursive: true });
  const streamAbort = new AbortController();
  const callerAbort = new AbortController();
  const owner = { dataOwnerId: 'owner-a', ownerGeneration: 1 };
  const frame = { frameToken: 'frame-1', detached: false };
  const sender = Object.assign(new EventEmitter(), { id: 1, mainFrame: frame, isDestroyed: () => false });
  const event = { sender, senderFrame: frame };
  const caller = { id: 'doc-1', signal: callerAbort.signal };
  const state = {
    owner: { ...owner } as { dataOwnerId: string; ownerGeneration: number } | null,
    session: 'login-1' as string | null,
    stream: { id: 'conn-1', instance: 'host-1', owner: { ...owner }, signal: streamAbort.signal },
    agentAvailable: true,
    agentReleases: 0,
    listSkipAgentProbe: [] as (boolean | undefined)[],
    invokeCallers: [] as { channel: string; signal: AbortSignal }[],
    phases: [] as string[],
    writes: 0,
    loads: 0,
    onListHost: undefined as (() => Promise<void> | void) | undefined,
    onSettleAfter: undefined as (() => void) | undefined,
    generateBehavior: undefined as ((onExecuted?: () => void) => Promise<void>) | undefined,
    loadBehavior: undefined as ((onExecuted?: () => void) => Promise<AddKeyToAgentResult | void>) | undefined,
  };

  function writeKey(name: string, pub = `ssh-ed25519 AAAA ${name}`) {
    const priv = path.join(directory, name);
    fs.writeFileSync(priv, `priv-${name}`);
    fs.writeFileSync(priv + '.pub', pub + '\n');
    return { privateKeyPath: priv, pubkeyPath: priv + '.pub' };
  }

  function scanHostKeys(): LocalSshKey[] {
    return fs.readdirSync(directory)
      .filter(file => file.endsWith('.pub'))
      .sort()
      .map(pubName => {
        const pubkeyPath = path.join(directory, pubName);
        const privateKeyPath = pubkeyPath.slice(0, -4);
        const text = fs.readFileSync(pubkeyPath, 'utf8').trim();
        return {
          privateKeyPath,
          pubkeyPath,
          type: 'ed25519',
          comment: pubName,
          fingerprintSha256: `SHA256:${text}`,
          inAgent: false,
          mtimeIso: null,
        };
      });
  }

  const run = createSshKeyActionWindowCore<typeof event>({
    trusted: e => e.sender === sender,
    owner: () => state.owner,
    session: () => state.session,
    connection: () => state.stream,
    captureAgent() {
      let alive = state.agentAvailable;
      const check = () => { if (!alive || !state.agentAvailable) throwIpcError('PRECONDITION_FAILED', 'SSH agent unavailable'); };
      return Object.assign(check, {
        release() {
          if (!alive) return;
          alive = false;
          state.agentReleases++;
        },
      });
    },
    createOperations: createSshKeyOperations,
    keys: {
      directory,
      async list(options) {
        state.listSkipAgentProbe.push(options?.skipAgentProbe);
        const items: LocalSshKey[] = [];
        for (const name of fs.readdirSync(directory).filter(file => file.endsWith('.pub')).sort()) {
          options?.check();
          const pubkeyPath = path.join(directory, name);
          const selection = captureSshKeySelection(directory, pubkeyPath);
          const text = fs.readFileSync(pubkeyPath, 'utf8').trim();
          options?.selected(selection);
          items.push({
            privateKeyPath: selection.privateKeyPath,
            pubkeyPath,
            type: 'ed25519',
            comment: name,
            fingerprintSha256: `SHA256:${text}`,
            inAgent: false,
            mtimeIso: null,
          });
        }
        return items;
      },
      async generate(input, admitted, target = directory, onExecuted?: () => void) {
        admitted?.();
        if (state.generateBehavior) await state.generateBehavior(onExecuted);
        state.writes++;
        const priv = path.join(target, input.name ?? 'cindy');
        fs.writeFileSync(priv, 'generated-priv');
        fs.writeFileSync(priv + '.pub', 'ssh-ed25519 AAAA generated\n');
        onExecuted?.();
        return {
          privateKeyPath: priv,
          pubkeyPath: priv + '.pub',
          pubkeyContent: 'ssh-ed25519 AAAA generated',
          fingerprintSha256: 'SHA256:ssh-ed25519 AAAA generated',
        };
      },
      async load(input, dispatch, onExecuted?: () => void) {
        dispatch?.();
        if (state.loadBehavior) {
          const override = await state.loadBehavior(onExecuted);
          if (override) return override;
        }
        state.loads++;
        onExecuted?.();
        return { ...loaded };
      },
    } as Parameters<typeof createSshKeyActionWindowCore>[0]['keys'],
    async invoke(entry, args, invokedCaller) {
      state.invokeCallers.push({ channel: entry.channel, signal: invokedCaller.signal });
      if (entry.channel === listEntry.channel) {
        await state.onListHost?.();
        return { keys: scanHostKeys(), agentAvailable: state.agentAvailable };
      }
      if (entry.channel === readPubkeyEntry.channel) {
        const { pubkeyPath } = args[0] as { pubkeyPath: string };
        return { content: fs.readFileSync(pubkeyPath, 'utf8').trim() };
      }
      if (entry.channel === buildInstallCmdEntry.channel) {
        const { pubkeyPath } = args[0] as { id: string; pubkeyPath: string };
        return { command: `ssh-copy-id -i ${pubkeyPath}`, platform: process.platform };
      }
      const step = args[1] as { phase: string; requestId?: string };
      state.phases.push(step.phase);
      if (step.phase === 'offer') return { requestId: randomUUID() };
      if (step.phase === 'begin') return { requestId: step.requestId!, begun: true };
      if (step.phase === 'settle') {
        state.onSettleAfter?.();
        return { requestId: step.requestId!, settled: true };
      }
      throw new Error('Unexpected phase');
    },
  });

  return { run, event, caller, sender, state, writeKey, directory, streamAbort, callerAbort };
}

it('identifies list, read, display, generate and load channels', () => {
  expect(isSshKeyAction('maker:remote-ssh:list-local-keys')).toBe(true);
  expect(isSshKeyAction('maker:remote-ssh:read-pubkey')).toBe(true);
  expect(isSshKeyAction('maker:remote-ssh:build-install-cmd')).toBe(true);
  expect(isSshKeyAction('maker:remote-ssh:generate-key')).toBe(true);
  expect(isSshKeyAction('maker:remote-ssh:add-key-to-agent')).toBe(true);
  expect(isSshKeyAction('maker:remote-ssh:check-codex-auth')).toBe(false);
});

it('passes the original caller signal, skips Desktop agent probe, and invalidates reads when refresh fails after Host call', async () => {
  const f = makeFixture();
  const key = f.writeKey('alpha');
  await expect(f.run(f.event, listEntry, [], f.caller)).resolves.toMatchObject({ agentAvailable: true });
  expect(f.state.listSkipAgentProbe).toEqual([true]);
  expect(f.state.invokeCallers[0]).toEqual({ channel: listEntry.channel, signal: f.caller.signal });
  await expect(f.run(f.event, readPubkeyEntry, [{ pubkeyPath: key.pubkeyPath }], f.caller))
    .resolves.toEqual({ content: 'ssh-ed25519 AAAA alpha' });
  expect(f.state.invokeCallers[1]).toEqual({ channel: readPubkeyEntry.channel, signal: f.caller.signal });

  f.state.onListHost = () => {
    fs.writeFileSync(key.pubkeyPath, 'ssh-ed25519 BBBB mutated\n');
  };
  await expect(f.run(f.event, listEntry, [], f.caller)).rejects.toMatchObject({ code: 'PRECONDITION_FAILED' });
  await expect(f.run(f.event, readPubkeyEntry, [{ pubkeyPath: key.pubkeyPath }], f.caller))
    .rejects.toMatchObject({ code: 'PRECONDITION_FAILED' });
  await expect(f.run(f.event, buildInstallCmdEntry, [{ id: 'h1', pubkeyPath: key.pubkeyPath }], f.caller))
    .rejects.toMatchObject({ code: 'PRECONDITION_FAILED' });
  await expect(f.run(f.event, loadEntry, [{ privateKeyPath: key.privateKeyPath }], f.caller))
    .rejects.toMatchObject({ code: 'PRECONDITION_FAILED' });
  expect(f.state.loads).toBe(0);
});

it('allows list-local-keys without an agent, then recovers via generate or refresh once an agent starts', async () => {
  const f = makeFixture();
  const key = f.writeKey('id_ed25519');
  f.state.agentAvailable = false;
  await expect(f.run(f.event, listEntry, [], f.caller)).resolves.toMatchObject({ agentAvailable: false });

  f.state.agentAvailable = true;
  await expect(f.run(f.event, loadEntry, [{ privateKeyPath: key.privateKeyPath }], f.caller))
    .rejects.toMatchObject({ code: 'PRECONDITION_FAILED' });
  expect(f.state.loads).toBe(0);
  expect(f.state.phases).toEqual(['offer', 'settle']);

  await expect(f.run(f.event, generateEntry, [{ name: 'created' }], f.caller))
    .resolves.toMatchObject({ agentLoaded: true });
  expect(f.state.writes).toBe(1);
  await expect(f.run(f.event, readPubkeyEntry, [{ pubkeyPath: key.pubkeyPath }], f.caller))
    .resolves.toEqual({ content: 'ssh-ed25519 AAAA id_ed25519' });
  await expect(f.run(f.event, loadEntry, [{ privateKeyPath: key.privateKeyPath }], f.caller))
    .rejects.toMatchObject({ code: 'PRECONDITION_FAILED' });
  expect(f.state.loads).toBe(1);

  await expect(f.run(f.event, listEntry, [], f.caller)).resolves.toMatchObject({ agentAvailable: true });
  await expect(f.run(f.event, loadEntry, [{ privateKeyPath: key.privateKeyPath }], f.caller))
    .resolves.toMatchObject({ result: { success: true } });
  expect(f.state.loads).toBe(2);
});

it('generates keys without an agent from a cold window or after listing and preserves listed read selections', async () => {
  const cold = makeFixture();
  cold.state.agentAvailable = false;
  const generated = await cold.run(cold.event, generateEntry, [{ name: 'solo' }], cold.caller) as {
    result: { privateKeyPath: string; pubkeyPath: string };
    agentLoaded: boolean;
    agentFailureReason: string | null;
  };
  expect(generated.agentLoaded).toBe(false);
  expect(generated.agentFailureReason).toBe('agent_unavailable');
  expect(cold.state.writes).toBe(1);
  expect(cold.state.loads).toBe(0);
  expect(cold.state.phases).toEqual(['offer', 'begin', 'settle']);
  await expect(cold.run(cold.event, loadEntry, [{ privateKeyPath: generated.result.privateKeyPath }], cold.caller))
    .rejects.toMatchObject({ code: 'PRECONDITION_FAILED' });
  expect(cold.state.phases).toEqual(['offer', 'begin', 'settle', 'offer', 'settle']);

  const listed = makeFixture();
  const alpha = listed.writeKey('alpha');
  listed.state.agentAvailable = false;
  await expect(listed.run(listed.event, listEntry, [], listed.caller)).resolves.toMatchObject({ agentAvailable: false });
  await expect(listed.run(listed.event, generateEntry, [{ name: 'beta' }], listed.caller))
    .resolves.toMatchObject({ agentLoaded: false, agentFailureReason: 'agent_unavailable' });
  await expect(listed.run(listed.event, readPubkeyEntry, [{ pubkeyPath: alpha.pubkeyPath }], listed.caller))
    .resolves.toEqual({ content: 'ssh-ed25519 AAAA alpha' });
  await expect(listed.run(listed.event, buildInstallCmdEntry, [{ id: 'h1', pubkeyPath: alpha.pubkeyPath }], listed.caller))
    .resolves.toMatchObject({ command: `ssh-copy-id -i ${alpha.pubkeyPath}` });
  await expect(listed.run(listed.event, loadEntry, [{ privateKeyPath: alpha.privateKeyPath }], listed.caller))
    .rejects.toMatchObject({ code: 'PRECONDITION_FAILED' });
  expect(listed.state.loads).toBe(0);

  const dropped = makeFixture();
  const existing = dropped.writeKey('existing');
  await expect(dropped.run(dropped.event, listEntry, [], dropped.caller)).resolves.toMatchObject({ agentAvailable: true });
  dropped.state.agentAvailable = false;
  await expect(dropped.run(dropped.event, generateEntry, [{ name: 'after-drop' }], dropped.caller))
    .resolves.toMatchObject({ agentLoaded: false, agentFailureReason: 'agent_unavailable' });
  await expect(dropped.run(dropped.event, readPubkeyEntry, [{ pubkeyPath: existing.pubkeyPath }], dropped.caller))
    .resolves.toEqual({ content: 'ssh-ed25519 AAAA existing' });
  await expect(dropped.run(dropped.event, loadEntry, [{ privateKeyPath: existing.privateKeyPath }], dropped.caller))
    .rejects.toMatchObject({ code: 'PRECONDITION_FAILED' });
  expect(dropped.state.loads).toBe(0);
});

it('rejects superseded concurrent list, rejects list during writes, and cleans up on abort', async () => {
  const f = makeFixture();
  f.writeKey('primary');
  const enteredFirst = Promise.withResolvers<void>();
  const gate = Promise.withResolvers<void>();
  let calls = 0;
  f.state.onListHost = async () => {
    calls++;
    if (calls === 1) {
      enteredFirst.resolve();
      await gate.promise;
    }
  };
  const first = f.run(f.event, listEntry, [], f.caller).then(
    () => ({ ok: true as const }),
    error => ({ ok: false as const, error }),
  );
  await enteredFirst.promise;
  await f.run(f.event, listEntry, [], f.caller);
  gate.resolve();
  const firstOutcome = await first;
  expect(firstOutcome.ok).toBe(false);
  if (!firstOutcome.ok) expect(firstOutcome.error).toMatchObject({ code: 'PRECONDITION_FAILED' });
  expect(f.state.agentReleases).toBe(1);

  const writeGate = Promise.withResolvers<void>();
  f.state.generateBehavior = async () => { await writeGate.promise; };
  const pendingWrite = f.run(f.event, generateEntry, [{ name: 'busy' }], f.caller);
  await expect(f.run(f.event, listEntry, [], f.caller)).rejects.toMatchObject({ code: 'PRECONDITION_FAILED' });
  writeGate.resolve();
  await pendingWrite;

  f.callerAbort.abort();
  expect(f.sender.eventNames()).toEqual([]);
  expect(f.state.agentReleases).toBeGreaterThanOrEqual(2);
});

it('normalizes raw filesystem errors during list-local-keys and rejects stale connection owner cleanly', async () => {
  const f = makeFixture();
  const key = f.writeKey('vanishing');
  f.state.onListHost = () => { fs.rmSync(key.privateKeyPath); };
  const err = await f.run(f.event, listEntry, [], f.caller).catch(error => error);
  expect(err).toMatchObject({ code: 'PRECONDITION_FAILED' });
  expect(String((err as Error).message)).not.toContain(key.privateKeyPath);

  f.state.stream = { ...f.state.stream, owner: { dataOwnerId: 'owner-other', ownerGeneration: 1 } };
  await expect(f.run(f.event, listEntry, [], f.caller)).rejects.toMatchObject({ code: 'PERMISSION_DENIED' });
});

it('reports RESULT_UNKNOWN without duplicate settle when acknowledge fails after settle', async () => {
  const f = makeFixture();
  f.state.onSettleAfter = () => { f.state.session = 'login-2'; };
  await expect(f.run(f.event, generateEntry, [{ name: 'post-settle' }], f.caller))
    .rejects.toMatchObject({ code: 'RESULT_UNKNOWN' });
  expect(f.state.writes).toBe(1);
  expect(f.state.phases).toEqual(['offer', 'begin', 'settle']);
});

it('preserves pre-dispatch errors and turns post-onExecuted failures into RESULT_UNKNOWN', async () => {
  const f = makeFixture();
  f.state.generateBehavior = async () => { throw new Error('SSH key name was taken'); };
  await expect(f.run(f.event, generateEntry, [{ name: 'dup' }], f.caller))
    .rejects.toMatchObject({ code: 'INTERNAL' });
  expect(f.state.writes).toBe(0);

  f.state.generateBehavior = async onExecuted => {
    onExecuted?.();
    throwIpcError('PRECONDITION_FAILED', 'Context lost right after ssh-keygen');
  };
  await expect(f.run(f.event, generateEntry, [{ name: 'after-exec' }], f.caller))
    .rejects.toMatchObject({ code: 'RESULT_UNKNOWN' });

  const key = f.writeKey('missing-after-list');
  await f.run(f.event, listEntry, [], f.caller);
  f.state.loadBehavior = async () => {
    fs.rmSync(key.privateKeyPath);
    return { success: false, failureReason: 'no_such_file', errorHint: 'missing', stderr: '' };
  };
  await expect(f.run(f.event, loadEntry, [{ privateKeyPath: key.privateKeyPath }], f.caller))
    .rejects.toMatchObject({ code: 'INTERNAL' });
  expect(f.state.loads).toBe(0);

  const f2 = makeFixture();
  const preLaunchKey = f2.writeKey('askpass-fail');
  await f2.run(f2.event, listEntry, [], f2.caller);
  f2.state.loadBehavior = async () => ({ success: false, failureReason: 'other', errorHint: 'askpass failed', stderr: '' });
  f2.state.onSettleAfter = () => { f2.state.session = 'login-2'; };
  await expect(f2.run(f2.event, loadEntry, [{ privateKeyPath: preLaunchKey.privateKeyPath }], f2.caller))
    .rejects.toMatchObject({ code: 'PRECONDITION_FAILED' });
  expect(f2.state.loads).toBe(0);
});
