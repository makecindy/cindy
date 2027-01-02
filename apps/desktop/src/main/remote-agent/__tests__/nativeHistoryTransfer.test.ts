import { createHash } from 'node:crypto';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { claudeSessionOwnerDigest } from '../claudeSessionOwner';
import {
  createNativeHistoryTransfer,
  NATIVE_HISTORY_ACCOUNT_MISMATCH,
  NATIVE_HISTORY_CHUNK_BYTES,
  parseNativeHistoryManifest,
  transferNativeHistory,
  type NativeHistoryManifest,
} from '../nativeHistoryTransfer';
import { createRemoteAgentHost } from '../host/runHost';

const nativeId = '11111111-1111-4111-8111-111111111111';
let root: string;
beforeEach(async () => { root = await fs.mkdtemp(path.join(os.tmpdir(), 'cindy-native-history-test-')); });
afterEach(async () => { await fs.rm(root, { recursive: true, force: true }); });

function setup(bytes = Buffer.from('native tool results, compacted context and reasoning')) {
  const sourceFile = path.join(root, 'source.jsonl');
  const targetFile = path.join(root, 'restored.jsonl');
  const restore = vi.fn(async (file: string, _manifest: NativeHistoryManifest, _cwd: string, assertCurrent: () => void) => {
    assertCurrent();
    await fs.copyFile(file, targetFile);
    return '22222222-2222-4222-8222-222222222222';
  });
  const storage = { locate: async () => ({ file: sourceFile }), restore };
  const source = createNativeHistoryTransfer(path.join(root, 'source-staging'), storage);
  const target = createNativeHistoryTransfer(path.join(root, 'target-staging'), storage);
  const manifest: NativeHistoryManifest = { kind: 'codex', nativeId, bytes: bytes.length, sha256: createHash('sha256').update(bytes).digest('hex') };
  return { bytes, sourceFile, targetFile, source, target, restore, manifest };
}

describe('native history transfer', () => {
  it('streams every byte across multiple chunks, keeps the source, and cleans staging', async () => {
    const h = setup(Buffer.from('原生上下文\n'.repeat(NATIVE_HISTORY_CHUNK_BYTES / 4)));
    await fs.writeFile(h.sourceFile, h.bytes);
    const result = await transferNativeHistory(
      command => h.source('owner:task', command, root, () => {}),
      command => h.target('owner:task', command, root, () => {}), 'codex', nativeId, () => {},
    );
    expect(result).toBe('22222222-2222-4222-8222-222222222222');
    expect((await fs.readFile(h.targetFile)).equals(h.bytes)).toBe(true);
    expect((await fs.readFile(h.sourceFile)).equals(h.bytes)).toBe(true);
    expect(await fs.readdir(path.join(root, 'source-staging'))).toEqual([]);
    expect(await fs.readdir(path.join(root, 'target-staging'))).toEqual([]);
  });

  it('allows the original owner to release a cancelled export while guarding every read', async () => {
    const h = setup();
    await fs.writeFile(h.sourceFile, h.bytes);
    let owner = 1;
    const stop = new AbortController();
    const assertOwner = () => { if (owner !== 1) throw new Error('owner changed'); };
    const assertCurrent = () => { assertOwner(); stop.signal.throwIfAborted(); };
    const { id } = await h.source('scope', { action: 'export', kind: 'codex', nativeId }, root, assertCurrent,
      undefined, assertOwner) as { id: string };
    stop.abort(new Error('cancelled'));
    await expect(h.source('scope', { action: 'read', id, offset: 0 }, root, assertOwner)).rejects.toThrow('cancelled');
    owner++;
    await expect(h.source('scope', { action: 'release', id }, root, () => {})).rejects.toThrow('owner changed');
    owner = 1;
    await h.source('scope', { action: 'release', id }, root, assertOwner);
    expect(await fs.readdir(path.join(root, 'source-staging'))).toEqual([]);
    expect(await fs.readFile(h.sourceFile)).toEqual(h.bytes);
  });

  it('does not publish partial or corrupted history', async () => {
    const h = setup(Buffer.from('original'));
    const { id } = await h.target('scope', { action: 'import', manifest: h.manifest }, root, () => {}) as { id: string };
    await expect(h.target('scope', { action: 'restore', id }, root, () => {})).rejects.toThrow('NATIVE_HISTORY_INCOMPLETE');
    await expect(h.target('scope', { action: 'write', id, offset: 2, data: Buffer.from('bad').toString('base64') }, root, () => {})).rejects.toThrow('REMOTE_AGENT_INVALID');
    await h.target('scope', { action: 'write', id, offset: 0, data: Buffer.from('corrupt!').toString('base64') }, root, () => {});
    await expect(h.target('scope', { action: 'restore', id }, root, () => {})).rejects.toThrow('NATIVE_HISTORY_INCOMPLETE');
    expect(h.restore).not.toHaveBeenCalled();
  });

  it('preserves JSONL separators in the verified Pi checkpoint text', async () => {
    const h = setup();
    const text = 'first\u2028second\u2029last';
    const message = { role: 'assistant', stopReason: 'stop', content: [{ type: 'text', text }] };
    const file = '{"type":"session"}\r\n' + JSON.stringify({ type: 'message', message }) + '\n';
    await fs.writeFile(h.sourceFile, file);
    const result = await h.source('scope', { action: 'export', kind: 'pi', nativeId: '/session.jsonl' }, root, () => {}, {
      assistantSha256: createHash('sha256').update(text).digest('hex'), assertUnchanged: () => {},
    }) as { id: string };
    expect(await h.source('scope', { action: 'read', id: result.id, offset: 0 }, root, () => {}))
      .toEqual({ data: Buffer.from(file).toString('base64') });
    await h.source('scope', { action: 'release', id: result.id }, root, () => {});
  });

  it('negotiates only the verified tail and refuses a Pi file that started the next turn', async () => {
    const h = setup();
    const first = '{"type":"session"}\n';
    const assistant = JSON.stringify({
      type: 'message', message: { role: 'assistant', stopReason: 'stop', content: [{ type: 'text', text: 'settled' }] },
    }) + '\n';
    const sha256 = (text: string) => createHash('sha256').update(text).digest('hex');
    const options = { assistantSha256: sha256('settled'), assertUnchanged: () => {} };
    const exportCommand = { action: 'export', kind: 'pi', nativeId: '/session.jsonl' };
    await fs.writeFile(h.sourceFile, first + assistant);
    const valid = await h.source('scope', exportCommand, root, () => {}, {
      ...options, prefix: { bytes: first.length, sha256: sha256(first) },
    }) as { id: string; offset: number };
    expect(valid.offset).toBe(first.length);
    expect(await h.source('scope', { action: 'read', id: valid.id, offset: valid.offset }, root, () => {}))
      .toEqual({ data: Buffer.from(assistant).toString('base64') });
    await h.source('scope', { action: 'release', id: valid.id }, root, () => {});
    const changed = await h.source('scope', exportCommand, root, () => {}, {
      ...options, prefix: { bytes: first.length, sha256: sha256('different prefix') },
    }) as { id: string; offset: number };
    expect(changed.offset).toBe(0);
    await h.source('scope', { action: 'release', id: changed.id }, root, () => {});
    await fs.appendFile(h.sourceFile, '{"type":"message","message":{"role":"user"}}\n');
    await expect(h.source('scope', exportCommand, root, () => {}, options))
      .rejects.toThrow('NATIVE_HISTORY_INCOMPLETE');
  });

  it('counts exports still being created and releases capacity after failed creation', async () => {
    const h = setup();
    await fs.writeFile(h.sourceFile, h.bytes);
    let entered = 0;
    let allEntered!: () => void;
    let release!: () => void;
    const pending = new Promise<void>(resolve => { release = resolve; });
    const ready = new Promise<void>(resolve => { allEntered = resolve; });
    const endpoint = createNativeHistoryTransfer(path.join(root, 'concurrent'), {
      locate: async () => {
        if (++entered === 16) allEntered();
        await pending;
        throw new Error('snapshot failed');
      },
      restore: h.restore,
    });
    const attempts = Array.from({ length: 16 }, () => endpoint('scope', { action: 'export', kind: 'codex', nativeId }, root, () => {}));
    const settled = Promise.allSettled(attempts);
    try {
      await ready;
      await expect(endpoint('scope', { action: 'import', manifest: h.manifest }, root, () => {})).rejects.toThrow('REMOTE_AGENT_BUSY');
    } finally { release(); }
    expect((await settled).every(result => result.status === 'rejected')).toBe(true);
    const receipts = await Promise.all(Array.from({ length: 16 }, () => endpoint('scope', { action: 'import', manifest: h.manifest }, root, () => {}))) as Array<{ id: string }>;
    await Promise.all(receipts.map(({ id }) => endpoint('scope', { action: 'release', id }, root, () => {})));
  });

  it('binds handles to the original task and owner generation', async () => {
    const h = setup();
    let current = true;
    const assertOwner = () => { if (!current) throw new Error('owner changed'); };
    const { id } = await h.target('scope', { action: 'import', manifest: h.manifest }, root, assertOwner) as { id: string };
    await expect(h.target('other-task', { action: 'release', id }, root, () => {})).rejects.toThrow('REMOTE_AGENT_NOT_FOUND');
    current = false;
    await expect(h.target('scope', { action: 'restore', id }, root, () => {})).rejects.toThrow('owner changed');
    expect(h.restore).not.toHaveBeenCalled();
  });

  it('cancellation after a chunk leaves the original intact and never restores a partial session', async () => {
    const h = setup(Buffer.alloc(NATIVE_HISTORY_CHUNK_BYTES + 10, 97));
    await fs.writeFile(h.sourceFile, h.bytes);
    let cancelled = false;
    await expect(transferNativeHistory(
      command => h.source('scope', command, root, () => {}),
      async command => {
        const result = await h.target('scope', command, root, () => {});
        if (command.action === 'write') cancelled = true;
        return result;
      }, 'codex', nativeId, () => { if (cancelled) throw new Error('cancelled'); },
    )).rejects.toThrow('cancelled');
    expect(h.restore).not.toHaveBeenCalled();
    expect((await fs.readFile(h.sourceFile)).equals(h.bytes)).toBe(true);
    expect(await fs.readdir(path.join(root, 'target-staging'))).toEqual([]);
  });

  it('leaves a restored import alone and still releases it when the restore receipt is lost', async () => {
    const h = setup();
    await fs.writeFile(h.sourceFile, h.bytes);
    const run = async (loseReceipt: boolean) => {
      const calls: string[] = [];
      const releases: unknown[] = [];
      const outcome = await transferNativeHistory(
        command => h.source('scope', command, root, () => {}),
        async command => {
          calls.push(command.action);
          const result = await h.target('scope', command, root, () => {});
          if (command.action === 'release') releases.push(result);
          if (command.action === 'restore' && loseReceipt) throw new Error('receipt lost');
          return result;
        }, 'codex', nativeId, () => {},
      ).catch((error: Error) => error.message);
      return { calls, releases, outcome };
    };
    expect(await run(false)).toEqual({
      calls: ['import', 'write', 'restore'], releases: [], outcome: '22222222-2222-4222-8222-222222222222',
    });
    expect(await run(true)).toEqual({
      calls: ['import', 'write', 'restore', 'release'], releases: [{ ok: true }], outcome: 'receipt lost',
    });
    expect(await fs.readdir(path.join(root, 'source-staging'))).toEqual([]);
    expect(await fs.readdir(path.join(root, 'target-staging'))).toEqual([]);
  });

  it('does not let an incoming Codex manifest inject other threads', async () => {
    const h = setup();
    await expect(h.target('scope', { action: 'import', manifest: {
      ...h.manifest, state: { threads: [{ id: 'another-thread' }], threadDynamicTools: [], threadSpawnEdges: [] },
    } }, root, () => {})).rejects.toThrow('REMOTE_AGENT_INVALID');
  });

  it('attaches Claude session-owner digest on export and rejects mismatched targets before streaming chunks', async () => {
    const content = Buffer.from([
      JSON.stringify({ type: 'session-owner', accountUuid: 'acct-a', organizationUuid: 'org-a', via: 'login', sessionId: nativeId }),
      JSON.stringify({ type: 'user', sessionId: nativeId, message: { content: 'work' } }),
    ].join('\n') + '\n');
    const sourceFile = path.join(root, 'claude-source.jsonl');
    await fs.writeFile(sourceFile, content);
    const prepareImport = vi.fn(async (manifest: NativeHistoryManifest) => {
      if (manifest.claudeOwner !== claudeSessionOwnerDigest('acct-b', 'org-b')) {
        throw new Error(NATIVE_HISTORY_ACCOUNT_MISMATCH);
      }
    });
    const restore = vi.fn(async () => '22222222-2222-4222-8222-222222222222');
    const source = createNativeHistoryTransfer(path.join(root, 'claude-src-stage'), {
      locate: async () => ({ file: sourceFile }),
      restore,
    });
    const target = createNativeHistoryTransfer(path.join(root, 'claude-dst-stage'), {
      locate: async () => ({ file: sourceFile }),
      prepareImport,
      restore,
    });
    const sourceCalls: string[] = [];
    const targetCalls: string[] = [];
    await expect(transferNativeHistory(
      command => { sourceCalls.push(command.action); return source('owner:task', command, root, () => {}); },
      command => { targetCalls.push(command.action); return target('owner:task', command, root, () => {}); },
      'claude-code',
      nativeId,
      () => {},
      undefined,
      { providerId: 'anthropic', targetSupportsClaudeAccountCheck: true },
    )).rejects.toThrow(NATIVE_HISTORY_ACCOUNT_MISMATCH);
    expect(sourceCalls).toEqual(['export', 'release']);
    expect(targetCalls).toEqual(['import']);
    expect(prepareImport).toHaveBeenCalledWith(
      expect.objectContaining({ claudeOwner: claudeSessionOwnerDigest('acct-a', 'org-a') }),
      expect.objectContaining({ providerId: 'anthropic' }),
      expect.any(Function),
    );
    expect(restore).not.toHaveBeenCalled();
    expect(await fs.readdir(path.join(root, 'claude-src-stage'))).toEqual([]);
  });

  it('fails closed before calling an old target when a Claude transcript carries a session-owner', async () => {
    const content = Buffer.from(JSON.stringify({
      type: 'session-owner', accountUuid: 'acct-a', organizationUuid: 'org-a', via: 'login', sessionId: nativeId,
    }) + '\n');
    const sourceFile = path.join(root, 'claude-old-target.jsonl');
    await fs.writeFile(sourceFile, content);
    const source = createNativeHistoryTransfer(path.join(root, 'claude-old-src-stage'), {
      locate: async () => ({ file: sourceFile }),
      restore: vi.fn(),
    });
    const target = vi.fn();
    await expect(transferNativeHistory(
      command => source('owner:task', command, root, () => {}),
      target,
      'claude-code',
      nativeId,
      () => {},
      undefined,
      { providerId: 'anthropic', targetSupportsClaudeAccountCheck: false },
    )).rejects.toThrow(NATIVE_HISTORY_ACCOUNT_MISMATCH);
    expect(target).not.toHaveBeenCalled();
    expect(await fs.readdir(path.join(root, 'claude-old-src-stage'))).toEqual([]);
  });

  it('validates claudeOwner manifest field strictly', () => {
    const digest = claudeSessionOwnerDigest('acct-a', 'org-a');
    expect(parseNativeHistoryManifest({
      kind: 'claude-code', nativeId, bytes: 10, sha256: 'a'.repeat(64), claudeOwner: digest,
    }).claudeOwner).toBe(digest);
    expect(() => parseNativeHistoryManifest({
      kind: 'codex', nativeId, bytes: 10, sha256: 'a'.repeat(64), claudeOwner: digest,
    })).toThrow('REMOTE_AGENT_INVALID');
    expect(() => parseNativeHistoryManifest({
      kind: 'claude-code', nativeId, bytes: 10, sha256: 'a'.repeat(64), claudeOwner: 'raw-email@example.test',
    })).toThrow('REMOTE_AGENT_INVALID');
  });
});

it('accepts the trailing release that older controllers send after a successful restore', async () => {
  const h = setup();
  const host = createRemoteAgentHost({ checkHostedReserve: async () => 'ok' as const, 
    nativeHistory: h.target, isAgentAvailable: () => true, startHosted: vi.fn(),
    isControllerAuthorized: () => true, controllerTrust: () => 'owner',
    captureOwner: () => 'owner', isOwnerCurrent: () => true, runsRoot: root,
  });
  const send = (command: unknown) => host.handle('owner-device', { op: 'native-history', sessionId: 'task', command });
  try {
    const { id } = await send({ action: 'import', manifest: h.manifest }) as { id: string };
    await send({ action: 'write', id, offset: 0, data: h.bytes.toString('base64') });
    await send({ action: 'restore', id });
    expect(await send({ action: 'release', id })).toEqual({ ok: true });
    await expect(send({ action: 'restore', id })).rejects.toThrow('REMOTE_AGENT_NOT_FOUND');
    expect(h.restore).toHaveBeenCalledOnce();
  } finally { host.dispose(); }
});

it('only advertises and accepts native transfer for same-account callers', async () => {
  const nativeHistory = vi.fn(async (..._args: unknown[]) => ({ ok: true }));
  const host = createRemoteAgentHost({ checkHostedReserve: async () => 'ok' as const, 
    nativeHistory, isAgentAvailable: () => true, startHosted: vi.fn(),
    isControllerAuthorized: () => true, controllerTrust: controller => controller === 'guest' ? 'guest' : 'owner',
    captureOwner: () => 'owner', isOwnerCurrent: () => true, runsRoot: root,
  });
  try {
    expect(await host.handle('owner-device', { op: 'caps' })).toMatchObject({
      nativeHistoryTransfer: true,
      nativeHistoryClaudeAccountCheck: true,
    });
    expect(await host.handle('guest', { op: 'caps' })).not.toHaveProperty('nativeHistoryTransfer');
    expect(await host.handle('guest', { op: 'caps' })).not.toHaveProperty('nativeHistoryClaudeAccountCheck');
    await expect(host.handle('guest', { op: 'native-history', sessionId: 'task', command: { action: 'export', kind: 'codex', nativeId } })).rejects.toThrow('REMOTE_AGENT_UNSUPPORTED');
    expect(nativeHistory).not.toHaveBeenCalled();
    await host.handle('owner-device', { op: 'native-history', sessionId: 'task', command: { action: 'export', kind: 'codex', nativeId } });
    expect(nativeHistory).toHaveBeenCalledOnce();
    expect(nativeHistory.mock.calls[0]?.[6]).toEqual({ taskSessionId: expect.any(String) });
  } finally { host.dispose(); }
});
