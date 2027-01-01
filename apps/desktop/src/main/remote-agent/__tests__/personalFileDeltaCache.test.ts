import { createHash, randomUUID } from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { gzipSync } from 'node:zlib';

import type { AgentEvent, AgentSessionHandle, StartSessionOptions } from '@cindy/maker-core';
import {
  REMOTE_AGENT_CHANNEL,
  parseRemoteAgentCaps,
  providerShareGuestPeer,
  type RemoteAgentEngineKind,
  type RemoteAgentRequest,
} from '@cindy/device-link';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { ControllerPersonalFileCache } from '../controller/personalFileCache.js';
import { collectPersonalConfig, collectProjectInstructionFiles } from '../controller/projectFiles';
import { RemoteAgentPoller } from '../controller/poller';
import { startRemoteAgentSession, type StartRemoteAgentDeps } from '../controller/startRemote';
import {
  HostPersonalFileCache,
  PERSONAL_FILE_CACHE_ENTRY_OVERHEAD_BYTES,
} from '../host/personalFileCache.js';
import { createRemoteAgentHost, type HostedStartInput, type PluginEngineHostedStartInput } from '../host/runHost';
import {
  REMOTE_AGENT_SYNC_FILE_BYTES,
  decodeOpenPayload,
  parseOpenPersonalFileCacheReceipt,
  type RemoteAgentOpenPayload,
  type RemoteAgentWireFile,
  type RemoteAgentWirePersonal,
} from '../wire';

const BUCKET_1 = '11111111-1111-4111-8111-111111111111';
const BUCKET_2 = '22222222-2222-4222-8222-222222222222';
const RUN_1 = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa';
const RUN_2 = 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb';

function sha256Hex(content: string | Buffer): string {
  return createHash('sha256').update(content).digest('hex');
}

function wireFile(filePath: string, content: string): RemoteAgentWireFile {
  return { path: filePath, data: Buffer.from(content, 'utf8').toString('base64') };
}

function baseOpenPayload(personal: unknown, overrides: Record<string, unknown> = {}) {
  return {
    sessionId: 'session-1',
    virtualWorkspace: true,
    options: { model: 'test-model' },
    workspace: {
      workingDir: '/controller/project',
      extraDirs: [],
      writableDirs: [],
      platform: 'darwin',
      shell: 'zsh',
      isGitRepo: false,
    },
    projectFiles: [],
    ancestorFiles: [],
    personal,
    mcpServers: [],
    ...overrides,
  };
}

function listFilesRecursive(dir: string, prefix = ''): Record<string, string> {
  const result: Record<string, string> = {};
  if (!fs.existsSync(dir)) return result;
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    const rel = prefix ? `${prefix}/${entry.name}` : entry.name;
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) {
      Object.assign(result, listFilesRecursive(full, rel));
    } else if (entry.isFile()) {
      result[rel] = fs.readFileSync(full, 'utf8');
    }
  }
  return result;
}

function deterministicPayloadText(seed: string, length: number): string {
  let out = '';
  let state = seed;
  while (out.length < length) {
    state = createHash('sha256').update(state).digest('base64');
    out += state;
  }
  return out.slice(0, length);
}

function writeDiskFile(filePath: string, content: string): void {
  fs.mkdirSync(path.dirname(filePath), { recursive: true });
  fs.writeFileSync(filePath, content, 'utf8');
}

async function connectStartupTools(tunnel: { url: string; token: string }): Promise<void> {
  for (const [id, method] of [[1, 'initialize'], [2, 'tools/list']] as const) {
    const response = await fetch(`${tunnel.url}/mcp/cindy_exec`, {
      method: 'POST',
      headers: { authorization: `Bearer ${tunnel.token}`, 'content-type': 'application/json' },
      body: JSON.stringify({ jsonrpc: '2.0', id, method, params: {} }),
    });
    await response.arrayBuffer();
    if (response.status !== 200) throw new Error(`cindy_exec ${method} failed with ${response.status}`);
  }
}

function createFakeHandle(agentKind: RemoteAgentEngineKind, id: string, model: string): AgentSessionHandle {
  return {
    id,
    agentKind,
    model,
    async send() {},
    async steer() {},
    async abort() {},
    async close() {},
    events: () => ({
      async *[Symbol.asyncIterator](): AsyncIterator<AgentEvent> {},
    }),
    getUsageSnapshot: () => ({ tokenUsage: 0, contextTokens: 0, contextWindow: 0, costUsd: 0 }),
    setInteractionResolver() {},
  };
}

describe('HostPersonalFileCache', () => {
  it('allocates no bucket on cold caps, stores and resolves exact personal and managed files, and rejects mismatches without mutation', () => {
    let clock = 10_000;
    let ownerActive = true;
    const ids = [BUCKET_1, BUCKET_2];
    const cache = new HostPersonalFileCache({
      now: () => clock,
      newId: () => ids.shift() ?? randomUUID(),
      isOwnerCurrent: (owner) => ownerActive && owner === 'owner-1',
      idleMs: 60_000,
    });

    expect(cache.describeForCaps('ctrl-a')).toEqual({
      version: 1,
      maxBytes: 20 * 1024 * 1024,
    });
    expect(cache.bucketCount).toBe(0);

    const fileA = wireFile('.agents/skills/alpha/SKILL.md', 'alpha skill content');
    const fileB = wireFile('.agents/skills/beta/SKILL.md', 'beta skill content');
    const managedA = wireFile('.agents/skills/cindy-pr/SKILL.md', 'managed pr skill');
    const initial: RemoteAgentWirePersonal = {
      files: [fileA, fileB],
      managedSkills: [{ command: 'cindy:pr', dir: '.agents/skills/cindy-pr' }],
      managedFiles: [managedA],
    };

    const receipt = cache.commit('ctrl-a', 'owner-1', initial);
    expect(receipt).toEqual({
      version: 1,
      bucketId: BUCKET_1,
      evictionSeq: 0,
      complete: true,
    });
    expect(cache.bucketCount).toBe(1);
    expect(cache.entryCount).toBe(3);
    expect(cache.describeForCaps('ctrl-a')).toEqual({
      version: 1,
      bucketId: BUCKET_1,
      evictionSeq: 0,
      maxBytes: 20 * 1024 * 1024,
    });
    expect(cache.describeForCaps('ctrl-b')).toEqual({
      version: 1,
      maxBytes: 20 * 1024 * 1024,
    });

    const fileC = wireFile('.agents/skills/gamma/SKILL.md', 'gamma inline');
    const resolved = cache.resolve('ctrl-a', {
      files: [fileC],
      managedSkills: [{ command: 'cindy:pr', dir: '.agents/skills/cindy-pr' }],
      fileCache: {
        version: 1,
        bucketId: BUCKET_1,
        files: [
          { kind: 'ref', path: fileB.path, sha256: sha256Hex('beta skill content'), bytes: Buffer.byteLength('beta skill content') },
          { kind: 'inline', index: 0 },
          { kind: 'ref', path: fileA.path, sha256: sha256Hex('alpha skill content'), bytes: Buffer.byteLength('alpha skill content') },
        ],
        managedFiles: [
          { kind: 'ref', path: managedA.path, sha256: sha256Hex('managed pr skill'), bytes: Buffer.byteLength('managed pr skill') },
        ],
      },
    });
    expect('miss' in resolved).toBe(false);
    if (!('miss' in resolved)) {
      expect(resolved.usedRefs).toBe(3);
      expect(resolved.personal.fileCache).toBeUndefined();
      expect(resolved.personal.files).toEqual([fileB, fileC, fileA]);
      expect(resolved.personal.managedFiles).toEqual([managedA]);
    }

    expect(cache.resolve('ctrl-b', {
      files: [],
      fileCache: {
        version: 1,
        bucketId: BUCKET_1,
        files: [{ kind: 'ref', path: fileA.path, sha256: sha256Hex('alpha skill content'), bytes: Buffer.byteLength('alpha skill content') }],
      },
    })).toEqual({ miss: true });

    expect(cache.resolve('ctrl-a', {
      files: [],
      fileCache: {
        version: 1,
        bucketId: BUCKET_2,
        files: [{ kind: 'ref', path: fileA.path, sha256: sha256Hex('alpha skill content'), bytes: Buffer.byteLength('alpha skill content') }],
      },
    })).toEqual({ miss: true });

    expect(cache.resolve('ctrl-a', {
      files: [],
      fileCache: {
        version: 1,
        bucketId: BUCKET_1,
        files: [{ kind: 'ref', path: fileA.path, sha256: sha256Hex('different'), bytes: Buffer.byteLength('alpha skill content') }],
      },
    })).toEqual({ miss: true });

    expect(cache.resolve('ctrl-a', {
      files: [],
      fileCache: {
        version: 1,
        bucketId: BUCKET_1,
        files: [{ kind: 'ref', path: fileA.path, sha256: sha256Hex('alpha skill content'), bytes: 999 }],
      },
    })).toEqual({ miss: true });

    clock += 60_001;
    expect(cache.resolve('ctrl-a', {
      files: [],
      fileCache: {
        version: 1,
        bucketId: BUCKET_1,
        files: [{ kind: 'ref', path: fileA.path, sha256: sha256Hex('alpha skill content'), bytes: Buffer.byteLength('alpha skill content') }],
      },
    })).toEqual({ miss: true });
    expect(cache.bucketCount).toBe(0);

    const refreshed = cache.commit('ctrl-a', 'owner-1', { files: [fileA] });
    expect(refreshed).toEqual({ version: 1, bucketId: BUCKET_2, evictionSeq: 0, complete: true });
    ownerActive = false;
    expect(cache.describeForCaps('ctrl-a')).toEqual({ version: 1, maxBytes: 20 * 1024 * 1024 });
    expect(cache.bucketCount).toBe(0);
    cache.dispose();
  });

  it('evicts oldest entries under per-controller and global byte caps while protecting current commit and incrementing evictionSeq', () => {
    let clock = 1_000;
    const p1 = '.agents/skills/one/SKILL.md';
    const p2 = '.agents/skills/two/SKILL.md';
    const p3 = '.agents/skills/three/SKILL.md';
    const body = 'x'.repeat(200);
    const singleAccounted = Buffer.byteLength(body) + Buffer.byteLength(p3) + PERSONAL_FILE_CACHE_ENTRY_OVERHEAD_BYTES;
    const cache = new HostPersonalFileCache({
      now: () => clock,
      isOwnerCurrent: () => true,
      maxControllerBytes: singleAccounted * 2,
      maxTotalBytes: singleAccounted * 2 + 20,
      idleMs: 60_000,
    });

    const r1 = cache.commit('ctrl-a', 'owner', { files: [wireFile(p1, body), wireFile(p2, body)] });
    expect(r1?.complete).toBe(true);
    expect(r1?.evictionSeq).toBe(0);

    clock += 100;
    const r2 = cache.commit('ctrl-a', 'owner', { files: [wireFile(p2, body), wireFile(p3, body)] });
    expect(r2?.complete).toBe(true);
    expect(r2?.evictionSeq).toBe(1);
    expect(cache.entryCount).toBe(2);

    clock += 100;
    const r3 = cache.commit('ctrl-b', 'owner', { files: [wireFile(p1, body), wireFile(p3, body)] });
    expect(r3?.complete).toBe(true);
    expect(cache.bucketCount).toBe(1);
    expect(cache.describeForCaps('ctrl-a')).not.toHaveProperty('bucketId');

    const oversized = cache.commit('ctrl-b', 'owner', {
      files: [wireFile(p1, body), wireFile(p2, body), wireFile(p3, body)],
    });
    expect(oversized?.complete).toBe(false);

    cache.evictControllers((controller) => controller === 'ctrl-b');
    expect(cache.bucketCount).toBe(0);
    expect(cache.totalBytes).toBe(0);
    cache.dispose();
  });

  it('expires idle entries via one-shot fake timer without looping', async () => {
    vi.useFakeTimers();
    try {
      const cache = new HostPersonalFileCache({
        now: () => Date.now(),
        isOwnerCurrent: () => true,
        idleMs: 5_000,
      });
      cache.commit('ctrl-a', 'owner', { files: [wireFile('.agents/skills/a/SKILL.md', 'content')] });
      expect(cache.entryCount).toBe(1);
      await vi.runAllTimersAsync();
      expect(cache.entryCount).toBe(0);
      expect(cache.bucketCount).toBe(0);
      cache.dispose();
    } finally {
      vi.useRealTimers();
    }
  });

  it('evicts unauthorized controllers immediately on lookup and sweep even without explicit eviction call', () => {
    const authorized = new Set(['ctrl-a', 'ctrl-b']);
    const cache = new HostPersonalFileCache({
      isOwnerCurrent: () => true,
      isControllerAuthorized: (controller) => authorized.has(controller),
    });
    const receiptA = cache.commit('ctrl-a', 'owner', { files: [wireFile('.agents/skills/a/SKILL.md', 'alpha')] });
    const receiptB = cache.commit('ctrl-b', 'owner', { files: [wireFile('.agents/skills/b/SKILL.md', 'beta')] });
    expect(receiptA?.complete).toBe(true);
    expect(receiptB?.complete).toBe(true);
    expect(cache.bucketCount).toBe(2);

    authorized.delete('ctrl-a');
    expect(cache.describeForCaps('ctrl-a').bucketId).toBeUndefined();
    expect(cache.bucketCount).toBe(1);
    expect(cache.describeForCaps('ctrl-b').bucketId).toBe(receiptB?.bucketId);

    authorized.delete('ctrl-b');
    cache.sweep();
    expect(cache.bucketCount).toBe(0);
    expect(cache.totalBytes).toBe(0);
    cache.dispose();
  });
});

describe('wire personal.fileCache validation and receipt parsing', () => {
  it('roundtrips valid cold and warm manifests idempotently and parses receipts', () => {
    const fileA = wireFile('.agents/skills/a/SKILL.md', 'aaa');
    const managedA = wireFile('.agents/skills/cindy-pr/SKILL.md', 'pr');
    const cold = decodeOpenPayload(baseOpenPayload({
      files: [fileA],
      fileCache: { version: 1 },
    }));
    expect(cold.personal.fileCache).toEqual({ version: 1 });
    expect(decodeOpenPayload(cold).personal.fileCache).toEqual({ version: 1 });

    const warmInput = baseOpenPayload({
      files: [fileA],
      managedSkills: [{ command: 'cindy:pr', dir: '.agents/skills/cindy-pr' }],
      fileCache: {
        version: 1,
        bucketId: BUCKET_1,
        files: [
          { kind: 'inline', index: 0 },
          { kind: 'ref', path: '.agents/skills/b/SKILL.md', sha256: sha256Hex('bbb'), bytes: 3 },
        ],
        managedFiles: [
          { kind: 'ref', path: managedA.path, sha256: sha256Hex('pr'), bytes: 2 },
        ],
      },
    });
    const decodedOnce = decodeOpenPayload(warmInput);
    const decodedTwice = decodeOpenPayload(decodedOnce);
    expect(decodedTwice).toEqual(decodedOnce);
    expect(decodedTwice.personal.fileCache?.managedFiles).toHaveLength(1);

    expect(parseOpenPersonalFileCacheReceipt({
      personalFileCache: { version: 1, bucketId: BUCKET_1, evictionSeq: 2, complete: true },
    })).toEqual({ version: 1, bucketId: BUCKET_1, evictionSeq: 2, complete: true });
    expect(parseOpenPersonalFileCacheReceipt({
      personalFileCache: { version: 1, evictionSeq: 0, complete: false },
    })).toEqual({ version: 1, evictionSeq: 0, complete: false });
    expect(parseOpenPersonalFileCacheReceipt({
      personalFileCache: { version: 1, evictionSeq: 0, complete: true },
    })).toBeUndefined();
    expect(parseOpenPersonalFileCacheReceipt({})).toBeUndefined();
  });

  it('rejects malformed, unsafe, duplicate, shifted, or over-budget manifests', () => {
    const validFile = wireFile('.agents/skills/a/SKILL.md', 'aaa');
    const badPersonals: unknown[] = [
      { files: [], fileCache: { version: 2 } },
      { files: [], fileCache: { version: 1, bucketId: 'not-a-uuid' } },
      {
        files: [],
        fileCache: {
          version: 1,
          files: [{ kind: 'ref', path: '.agents/skills/a/SKILL.md', sha256: sha256Hex('aaa'), bytes: 3 }],
        },
      },
      {
        files: [],
        fileCache: {
          version: 1,
          bucketId: BUCKET_1,
          files: [{ kind: 'ref', path: '../escape.md', sha256: sha256Hex('aaa'), bytes: 3 }],
        },
      },
      {
        files: [],
        fileCache: {
          version: 1,
          bucketId: BUCKET_1,
          files: [{ kind: 'ref', path: 'outside/SKILL.md', sha256: sha256Hex('aaa'), bytes: 3 }],
        },
      },
      {
        files: [],
        fileCache: {
          version: 1,
          bucketId: BUCKET_1,
          files: [
            { kind: 'ref', path: '.agents/skills/a/SKILL.md', sha256: sha256Hex('aaa'), bytes: 3 },
            { kind: 'ref', path: '.agents/skills/a/SKILL.md', sha256: sha256Hex('aaa'), bytes: 3 },
          ],
        },
      },
      {
        files: [validFile],
        fileCache: {
          version: 1,
          bucketId: BUCKET_1,
          files: [{ kind: 'inline', index: 0 }, { kind: 'inline', index: 0 }],
        },
      },
      {
        files: [validFile],
        fileCache: {
          version: 1,
          bucketId: BUCKET_1,
          files: [],
        },
      },
      {
        files: [wireFile('../bad', 'x'), validFile],
        fileCache: {
          version: 1,
          bucketId: BUCKET_1,
          files: [{ kind: 'inline', index: 0 }],
        },
      },
      {
        files: [],
        fileCache: {
          version: 1,
          bucketId: BUCKET_1,
          files: [{ kind: 'ref', path: '.agents/skills/a/SKILL.md', sha256: 'not-hex', bytes: 3 }],
        },
      },
      {
        files: [],
        fileCache: {
          version: 1,
          bucketId: BUCKET_1,
          files: [{ kind: 'ref', path: '.agents/skills/a/SKILL.md', sha256: sha256Hex('a'), bytes: REMOTE_AGENT_SYNC_FILE_BYTES + 1 }],
        },
      },
      {
        files: [],
        fileCache: {
          version: 1,
          bucketId: BUCKET_1,
          files: Array.from({ length: 9 }, (_, index) => ({
            kind: 'ref',
            path: `.agents/skills/s${index}/SKILL.md`,
            sha256: sha256Hex(`s${index}`),
            bytes: REMOTE_AGENT_SYNC_FILE_BYTES,
          })),
        },
      },
      {
        files: [],
        fileCache: {
          version: 1,
          bucketId: BUCKET_1,
          managedFiles: [{ kind: 'ref', path: '.agents/skills/cindy-pr/SKILL.md', sha256: sha256Hex('pr'), bytes: 2 }],
        },
      },
      {
        files: [],
        managedSkills: [{ command: 'cindy:pr', dir: '.agents/skills/cindy-pr', digest: sha256Hex('pr'), reuse: true }],
        fileCache: {
          version: 1,
          bucketId: BUCKET_1,
          managedFiles: [{ kind: 'ref', path: '.agents/skills/cindy-pr/SKILL.md', sha256: sha256Hex('pr'), bytes: 2 }],
        },
      },
    ];

    for (const bad of badPersonals) {
      expect(() => decodeOpenPayload(baseOpenPayload(bad))).toThrow('REMOTE_AGENT_INVALID');
    }
  });
});

describe('ControllerPersonalFileCache', () => {
  it('handles cold upload, warm incremental refs, same-size edit, out-of-order receipt, newer evictionSeq, complete=false, and invalidate', async () => {
    const cache = new ControllerPersonalFileCache();
    const capsCold = parseRemoteAgentCaps({
      version: 1,
      agents: [],
      maxRuns: 4,
      uploadChunkBytes: 1024,
      maxPayloadBytes: 1024 * 1024,
      personalFileDeltaCache: { version: 1, maxBytes: 1024 * 1024 },
    }).personalFileDeltaCache;

    const bodyA = 'a'.repeat(180);
    const bodyB = 'b'.repeat(180);
    const bodyBEdited = `${'b'.repeat(179)}c`;
    const bodyC = 'c'.repeat(180);
    const a1 = wireFile('.agents/skills/a/SKILL.md', bodyA);
    const b1 = wireFile('.agents/skills/b/SKILL.md', bodyB);

    const first = await cache.prepare({ files: [a1, b1] }, capsCold);
    expect(first.usedRefs).toBe(false);
    expect(first.personal.files).toEqual([a1, b1]);
    expect(first.personal.fileCache).toEqual({ version: 1 });
    expect(first.stats).toMatchObject({ mode: 'full', cachedFiles: 0, inlineFiles: 2 });

    first.commit({ personalFileCache: { version: 1, bucketId: BUCKET_1, evictionSeq: 0, complete: true } });

    const capsWarm = { version: 1 as const, bucketId: BUCKET_1, evictionSeq: 0, maxBytes: 1024 * 1024 };
    const b1EditedSameSize = wireFile('.agents/skills/b/SKILL.md', bodyBEdited);
    const c1 = wireFile('.agents/skills/c/SKILL.md', bodyC);
    const second = await cache.prepare({ files: [a1, b1EditedSameSize, c1] }, capsWarm);
    expect(second.usedRefs).toBe(true);
    expect(second.personal.files).toEqual([b1EditedSameSize, c1]);
    expect(second.personal.fileCache?.files).toEqual([
      { kind: 'ref', path: a1.path, sha256: sha256Hex(bodyA), bytes: bodyA.length },
      { kind: 'inline', index: 0 },
      { kind: 'inline', index: 1 },
    ]);
    expect(second.stats).toMatchObject({
      mode: 'incremental',
      cachedFiles: 1,
      inlineFiles: 2,
      cachedBytes: bodyA.length,
      inlineBytes: bodyBEdited.length + bodyC.length,
    });

    second.commit({ personalFileCache: { version: 1, bucketId: BUCKET_1, evictionSeq: 1, complete: true } });
    first.commit({ personalFileCache: { version: 1, bucketId: BUCKET_1, evictionSeq: 0, complete: true } });

    const capsSeq1 = { version: 1 as const, bucketId: BUCKET_1, evictionSeq: 1, maxBytes: 1024 * 1024 };
    const third = await cache.prepare({ files: [a1, b1, c1] }, capsSeq1);
    expect(third.usedRefs).toBe(true);
    expect(third.personal.files).toEqual([b1]);

    third.commit({ personalFileCache: { version: 1, bucketId: BUCKET_1, evictionSeq: 1, complete: false } });
    const afterIncomplete = await cache.prepare({ files: [a1] }, capsSeq1);
    expect(afterIncomplete.usedRefs).toBe(false);

    afterIncomplete.commit({ personalFileCache: { version: 1, bucketId: BUCKET_1, evictionSeq: 1, complete: true } });
    const refBeforeDowngrade = await cache.prepare({ files: [a1] }, capsSeq1);
    expect(refBeforeDowngrade.usedRefs).toBe(true);
    expect(() => refBeforeDowngrade.commit({})).toThrow('REMOTE_AGENT_PERSONAL_CACHE_MISS');
    expect((await cache.prepare({ files: [a1] }, capsSeq1)).usedRefs).toBe(false);

    const coldNoReceipt = await cache.prepare({ files: [a1] }, capsSeq1);
    expect(coldNoReceipt.usedRefs).toBe(false);
    expect(() => coldNoReceipt.commit({})).not.toThrow();
    expect((await cache.prepare({ files: [a1] }, capsSeq1)).usedRefs).toBe(false);

    (await cache.prepare({ files: [a1] }, capsSeq1)).commit({
      personalFileCache: { version: 1, bucketId: BUCKET_1, evictionSeq: 1, complete: true },
    });
    cache.invalidate(BUCKET_1);
    const afterInvalidate = await cache.prepare({ files: [a1] }, capsSeq1);
    expect(afterInvalidate.usedRefs).toBe(false);
  });

  it('keeps small files inline when cache references would enlarge the encoded personal payload', async () => {
    const cache = new ControllerPersonalFileCache();
    const capsCold = { version: 1 as const, maxBytes: 20 * 1024 * 1024 };
    const capsWarm = { version: 1 as const, bucketId: BUCKET_1, evictionSeq: 0, maxBytes: 20 * 1024 * 1024 };

    const smallFiles = Array.from({ length: 500 }, (_, index) =>
      wireFile(`.agents/skills/s${String(index).padStart(3, '0')}/SKILL.md`, `tiny-skill-${String(index).padStart(6, '0')}`),
    );
    const coldSmall = await cache.prepare({ files: smallFiles }, capsCold);
    coldSmall.commit({ personalFileCache: { version: 1, bucketId: BUCKET_1, evictionSeq: 0, complete: true } });

    const warmSmall = await cache.prepare({ files: smallFiles }, capsWarm);
    expect(warmSmall.usedRefs).toBe(false);
    expect(warmSmall.personal.files).toEqual(smallFiles);
    expect(warmSmall.personal.fileCache).toEqual({ version: 1 });
    expect(Buffer.byteLength(JSON.stringify(warmSmall.personal), 'utf8')).toBeLessThanOrEqual(
      Buffer.byteLength(JSON.stringify(coldSmall.personal), 'utf8'),
    );

    const singleBoundary = [wireFile('.agents/skills/boundary/SKILL.md', 'x'.repeat(80))];
    const coldBoundary = await cache.prepare({ files: singleBoundary }, capsWarm);
    coldBoundary.commit({ personalFileCache: { version: 1, bucketId: BUCKET_1, evictionSeq: 0, complete: true } });
    const warmBoundary = await cache.prepare({ files: singleBoundary }, capsWarm);
    expect(warmBoundary.usedRefs).toBe(false);
    expect(Buffer.byteLength(JSON.stringify(warmBoundary.personal), 'utf8')).toBeLessThanOrEqual(
      Buffer.byteLength(JSON.stringify(coldBoundary.personal), 'utf8'),
    );

    const smallPlusMedium = [...smallFiles, wireFile('.agents/skills/med/SKILL.md', 'm'.repeat(100))];
    const coldMedium = await cache.prepare({ files: smallPlusMedium }, capsWarm);
    coldMedium.commit({ personalFileCache: { version: 1, bucketId: BUCKET_1, evictionSeq: 0, complete: true } });
    const warmMedium = await cache.prepare({ files: smallPlusMedium }, capsWarm);
    expect(warmMedium.usedRefs).toBe(false);
    expect(Buffer.byteLength(JSON.stringify(warmMedium.personal), 'utf8')).toBeLessThanOrEqual(
      Buffer.byteLength(JSON.stringify(coldMedium.personal), 'utf8'),
    );

    const largeSkill = wireFile('.agents/skills/large/SKILL.md', 'L'.repeat(24 * 1024));
    const smallPlusLarge = [...smallFiles, largeSkill];
    const coldLarge = await cache.prepare({ files: smallPlusLarge }, capsWarm);
    coldLarge.commit({ personalFileCache: { version: 1, bucketId: BUCKET_1, evictionSeq: 0, complete: true } });
    const warmLarge = await cache.prepare({ files: smallPlusLarge }, capsWarm);
    expect(warmLarge.usedRefs).toBe(true);
    expect(warmLarge.personal.files).toEqual(smallFiles);
    expect(warmLarge.personal.fileCache?.files?.filter((entry) => entry.kind === 'ref')).toHaveLength(1);
    expect(Buffer.byteLength(JSON.stringify(warmLarge.personal), 'utf8')).toBeLessThan(
      Buffer.byteLength(JSON.stringify(coldLarge.personal), 'utf8'),
    );
  });

  it('retains full inline encoding when uploaded payloads would gzip larger with cache references', async () => {
    const cache = new ControllerPersonalFileCache();
    const capsCold = { version: 1 as const, maxBytes: 20 * 1024 * 1024 };
    const capsWarm = { version: 1 as const, bucketId: BUCKET_1, evictionSeq: 0, maxBytes: 20 * 1024 * 1024 };
    const boilerplate = 'Shared skill instructions and repeated boilerplate line.\n'.repeat(10);

    const personalFiles = Array.from({ length: 512 }, (_, index) =>
      wireFile(`.agents/skills/p${String(index).padStart(3, '0')}/SKILL.md`, `${boilerplate}id=${index}\n`),
    );
    const managedFiles = Array.from({ length: 2048 }, (_, index) =>
      wireFile(`.agents/skills/cindy-bulk/ref-${String(index).padStart(4, '0')}.md`, `${boilerplate}ref=${index}\n`),
    );
    const bulkPersonal: RemoteAgentWirePersonal = {
      files: personalFiles,
      managedSkills: [{ command: 'cindy:bulk', dir: '.agents/skills/cindy-bulk' }],
      managedFiles,
    };

    const coldBulk = await cache.prepare(bulkPersonal, capsCold);
    coldBulk.commit({ personalFileCache: { version: 1, bucketId: BUCKET_1, evictionSeq: 0, complete: true } });

    const warmBulk = await cache.prepare(bulkPersonal, capsWarm);
    expect(warmBulk.usedRefs).toBe(false);
    expect(warmBulk.personal.files).toEqual(personalFiles);
    expect(warmBulk.personal.managedFiles).toEqual(managedFiles);
    expect(gzipSync(Buffer.from(JSON.stringify(warmBulk.personal), 'utf8')).length).toBeLessThanOrEqual(
      gzipSync(Buffer.from(JSON.stringify(coldBulk.personal), 'utf8')).length,
    );

    const hybridFiles = Array.from({ length: 120 }, (_, index) =>
      wireFile(`.agents/skills/h${String(index).padStart(3, '0')}/SKILL.md`, `${boilerplate}h=${index}\n`),
    );
    const coldHybrid = await cache.prepare({ files: hybridFiles }, capsWarm, { extraPayloadBytes: 60 * 1024 });
    coldHybrid.commit({ personalFileCache: { version: 1, bucketId: BUCKET_1, evictionSeq: 0, complete: true } });

    const warmHybrid = await cache.prepare({ files: hybridFiles }, capsWarm, { extraPayloadBytes: 60 * 1024 });
    expect(warmHybrid.usedRefs).toBe(false);
    expect(warmHybrid.personal.files).toEqual(hybridFiles);
  });

  it('remeasures gzip size when only personal.memory or personal.permissions changes between opens', async () => {
    const cache = new ControllerPersonalFileCache();
    const capsCold = { version: 1 as const, maxBytes: 20 * 1024 * 1024 };
    const capsWarm = { version: 1 as const, bucketId: BUCKET_1, evictionSeq: 0, maxBytes: 20 * 1024 * 1024 };
    const boilerplate = 'Shared skill instructions and repeated boilerplate line.\n'.repeat(10);

    const personalFiles = Array.from({ length: 511 }, (_, index) =>
      wireFile(`.agents/skills/m${String(index).padStart(3, '0')}/SKILL.md`, `${boilerplate}id=${index}\n`),
    );
    const managedFiles = Array.from({ length: 2048 }, (_, index) =>
      wireFile(`.agents/skills/cindy-mem/ref-${String(index).padStart(4, '0')}.md`, `${boilerplate}ref=${index}\n`),
    );
    const incompressibleMemory = Array.from({ length: 4800 }, (_, index) =>
      createHash('sha256').update(`mem-${index}`).digest('hex'),
    ).join('');
    const incompressibleAllow = Array.from({ length: 4800 }, (_, index) =>
      createHash('sha256').update(`perm-${index}`).digest('hex'),
    );

    const withLargeMemory: RemoteAgentWirePersonal = {
      memory: incompressibleMemory,
      files: personalFiles,
      managedSkills: [{ command: 'cindy:mem', dir: '.agents/skills/cindy-mem' }],
      managedFiles,
    };
    const coldMem = await cache.prepare(withLargeMemory, capsCold);
    coldMem.commit({ personalFileCache: { version: 1, bucketId: BUCKET_1, evictionSeq: 0, complete: true } });

    const warmLargeMem = await cache.prepare(withLargeMemory, capsWarm);
    expect(warmLargeMem.usedRefs).toBe(false);

    const warmShortMem = await cache.prepare({ ...withLargeMemory, memory: 'short' }, capsWarm);
    expect(warmShortMem.usedRefs).toBe(false);
    expect(warmShortMem.personal.files).toEqual(personalFiles);
    expect(warmShortMem.personal.managedFiles).toEqual(managedFiles);
    expect(gzipSync(Buffer.from(JSON.stringify(warmShortMem.personal), 'utf8')).length).toBeLessThan(64 * 1024);

    const withLargePermissions: RemoteAgentWirePersonal = {
      permissions: { allow: incompressibleAllow },
      files: personalFiles,
      managedSkills: [{ command: 'cindy:mem', dir: '.agents/skills/cindy-mem' }],
      managedFiles,
    };
    const warmLargePerm = await cache.prepare(withLargePermissions, capsWarm);
    expect(warmLargePerm.usedRefs).toBe(false);

    const warmShortPerm = await cache.prepare(
      { ...withLargePermissions, permissions: { allow: ['Read'] } },
      capsWarm,
    );
    expect(warmShortPerm.usedRefs).toBe(false);
    expect(gzipSync(Buffer.from(JSON.stringify(warmShortPerm.personal), 'utf8')).length).toBeLessThan(64 * 1024);
  });
});

describe('remote-agent personalFileCache roundtrip', () => {
  let root: string;
  let homeDir: string;
  let projectDir: string;
  let runsRoot: string;
  let hosts: Array<ReturnType<typeof createRemoteAgentHost>>;
  let handles: AgentSessionHandle[];

  beforeEach(() => {
    root = fs.mkdtempSync(path.join(os.tmpdir(), 'cindy-personal-cache-'));
    homeDir = path.join(root, 'home');
    projectDir = path.join(root, 'project');
    runsRoot = path.join(root, 'host-runs');
    fs.mkdirSync(homeDir, { recursive: true });
    fs.mkdirSync(projectDir, { recursive: true });
    hosts = [];
    handles = [];
  });

  afterEach(async () => {
    await Promise.allSettled(handles.map((handle) => handle.close()));
    await Promise.allSettled(hosts.map((host) => host.dispose()));
    fs.rmSync(root, { recursive: true, force: true });
  });

  function createHarness(options?: {
    controller?: string;
    trust?: 'owner' | 'guest';
    directGuestExecution?: boolean;
    stripCapsCache?: boolean;
    deltaOnly?: boolean;
    onRequest?: (request: RemoteAgentRequest) => void | Promise<void>;
    hostCacheOptions?: Parameters<typeof createRemoteAgentHost>[0]['personalFileCache'];
  }) {
    const controller = options?.controller ?? 'controller-mac';
    const trust = options?.trust ?? 'owner';
    const startedShadowDirs: string[] = [];
    const startedKinds: RemoteAgentEngineKind[] = [];
    const requests: RemoteAgentRequest[] = [];
    const timingLogs: Array<Record<string, unknown>> = [];

    const host = createRemoteAgentHost({
      checkHostedReserve: async () => 'ok' as const,
      isAgentAvailable: () => true,
      controllerTrust: () => trust,
      isControllerAuthorized: () => true,
      captureOwner: () => 'owner-scope',
      isOwnerCurrent: () => true,
      runsRoot,
      ...(options?.hostCacheOptions ? { personalFileCache: options.hostCacheOptions } : {}),
      ...(options?.directGuestExecution
        ? {
            directGuestExecution: {
              ownerScope: () => 'owner-scope',
              allocate: async () => null,
              status: () => {},
              release: async () => {},
              switch: async () => ({}),
              sessionAllowed: () => true,
              sessionDelegated: () => false,
              usage: async () => {},
              delegate: async () => true,
              forget: () => true,
            },
          }
        : {}),
      providerAccess: {
        resolve: async (_kind, _model, providerId) => providerId ?? 'openai',
        isAllowed: () => true,
      },
      bindGuestProviderRoute: async ({ providerId }) => ({
        routeToken: 'guest-route',
        modelIds: ['test-model'],
        release() {},
        ...(providerId ? {} : {}),
      }),
      startHosted: async (input: HostedStartInput) => {
        startedShadowDirs.push(input.shadowDir);
        startedKinds.push(input.kind);
        return createFakeHandle(input.kind, `native-${startedShadowDirs.length}`, input.options.model);
      },
      pluginEngines: {
        canUse: () => true,
        isOffered: (providerId) => providerId === 'acp-plugin:antigravity:agy',
        start: async (input: PluginEngineHostedStartInput) => {
          await connectStartupTools(input.tunnel);
          startedShadowDirs.push(input.shadowDir);
          startedKinds.push('acp');
          return createFakeHandle('acp', `acp-${startedShadowDirs.length}`, input.options.model);
        },
      },
    });
    hosts.push(host);

    const invoke: StartRemoteAgentDeps['invoke'] = async (args) => {
      const request = args[0] as RemoteAgentRequest;
      requests.push(request);
      await options?.onRequest?.(request);
      const reply = await host.handle(controller, request);
      if ((options?.stripCapsCache || options?.deltaOnly) && request.op === 'caps' && reply && typeof reply === 'object') {
        const copy = { ...(reply as Record<string, unknown>) };
        if (options.stripCapsCache) delete copy.personalFileDeltaCache;
        if (options.deltaOnly) delete copy.personalFileCache;
        return copy;
      }
      return reply;
    };

    const poller = new RemoteAgentPoller(invoke);
    const personalFileCache = new ControllerPersonalFileCache();

    const startSession = async (
      kind: RemoteAgentEngineKind,
      opts?: {
        managedSkills?: Array<{ command: string; dir: string }>;
        disabledSkillPaths?: readonly string[];
        workingDir?: string;
        sessionId?: string;
        useCache?: ControllerPersonalFileCache;
      },
    ) => {
      const workDir = opts?.workingDir ?? projectDir;
      const handle = await startRemoteAgentSession(kind, {
        sessionId: opts?.sessionId ?? randomUUID(),
        workingDir: workDir,
        model: 'test-model',
        providerId: kind === 'acp' ? 'acp-plugin:antigravity:agy' : 'openai',
      } as StartSessionOptions, {
        invoke,
        poller,
        personalFileCache: opts?.useCache ?? personalFileCache,
        rgPath: '',
        prepareMcp: async () => ({ servers: new Map(), dispose() {} }),
        collectProjectFiles: (dir) => collectProjectInstructionFiles(dir, {
          ...(opts?.disabledSkillPaths ? { disabledSkillPaths: opts.disabledSkillPaths } : {}),
        }),
        collectPersonal: (builtinKind, projectFiles, agent) => collectPersonalConfig(builtinKind, projectFiles, {
          env: { CLAUDE_CONFIG_DIR: path.join(homeDir, '.claude'), CODEX_HOME: path.join(homeDir, '.codex') },
          home: homeDir,
          workingDir: workDir,
          ...(opts?.disabledSkillPaths ? { disabledSkillPaths: opts.disabledSkillPaths } : {}),
          ...(opts?.managedSkills ? { managedSkills: opts.managedSkills } : {}),
          ...(opts?.managedSkills && agent?.managedSkillDigests ? { agentDigests: agent.managedSkillDigests } : {}),
        }),
        isGitRepo: async () => false,
        newId: randomUUID,
        log: {
          debug: (_msg, meta) => { if (meta) timingLogs.push(meta); },
          info() {},
          warn() {},
        },
      });
      handles.push(handle);
      return handle;
    };

    return { host, invoke, poller, personalFileCache, requests, startedShadowDirs, startedKinds, timingLogs, startSession };
  }

  it.each(['acp', 'pi', 'codex', 'claude-code'] as const)(
    'reuses cached personal and managed files on second %s open with byte-for-byte identical shadow workspace',
    async (kind) => {
      writeDiskFile(path.join(homeDir, '.agents', 'skills', 'alpha', 'SKILL.md'), `alpha body ${'a'.repeat(200)}\n`);
      writeDiskFile(path.join(homeDir, '.agents', 'skills', 'alpha', 'ref.md'), `alpha ref ${'r'.repeat(200)}\n`);
      writeDiskFile(path.join(homeDir, '.codex', 'skills', 'codex-only', 'SKILL.md'), `codex body ${'x'.repeat(200)}\n`);
      writeDiskFile(path.join(homeDir, '.claude', 'skills', 'claude-only', 'SKILL.md'), `claude body ${'c'.repeat(200)}\n`);
      const managedDir = path.join(root, 'managed-pr');
      writeDiskFile(path.join(managedDir, 'SKILL.md'), `managed pr body ${'m'.repeat(200)}\n`);
      writeDiskFile(path.join(managedDir, 'guide.md'), `managed pr guide ${'g'.repeat(200)}\n`);

      const harness = createHarness({ deltaOnly: true });
      const managedSkills = [{ command: 'cindy:pr', dir: managedDir }];

      await harness.startSession(kind, { managedSkills });
      const firstDisk = listFilesRecursive(harness.startedShadowDirs[0]!);
      const firstTotal = harness.timingLogs.find((line) => line.side === 'transport' && line.stage === 'total');
      expect((firstTotal?.payload as { personalCache?: Record<string, unknown> })?.personalCache).toMatchObject({
        mode: 'full',
        cachedFiles: 0,
      });

      const beforeSecond = harness.requests.length;
      await harness.startSession(kind, { managedSkills });
      const secondDisk = listFilesRecursive(harness.startedShadowDirs[1]!);
      expect(secondDisk).toEqual(firstDisk);

      const secondOpen = harness.requests.slice(beforeSecond).find((req) => req.op === 'open');
      expect(secondOpen?.op).toBe('open');
      if (secondOpen?.op === 'open' && 'json' in secondOpen.payload) {
        const sent = secondOpen.payload.json as RemoteAgentOpenPayload;
        expect(sent.personal.files).toEqual([]);
        expect(sent.personal.managedFiles).toBeUndefined();
        expect(sent.personal.fileCache?.files?.every((entry) => entry.kind === 'ref')).toBe(true);
        expect(sent.personal.fileCache?.managedFiles?.every((entry) => entry.kind === 'ref')).toBe(true);
      }

      const transportTotals = harness.timingLogs.filter((line) => line.side === 'transport' && line.stage === 'total');
      expect((transportTotals[1]?.payload as { personalCache?: Record<string, unknown> })?.personalCache).toMatchObject({
        mode: 'incremental',
        inlineFiles: 0,
        inlineBytes: 0,
      });
    },
  );

  it('combines a cached bundle with references for unchanged files in an edited skill', async () => {
    const dir = path.join(homeDir, '.agents', 'skills');
    writeDiskFile(path.join(dir, 'stable', 'SKILL.md'), 'stable'.repeat(200));
    writeDiskFile(path.join(dir, 'edited', 'SKILL.md'), 'original'.repeat(200));
    writeDiskFile(path.join(dir, 'edited', 'guide.md'), 'guide'.repeat(200));
    const harness = createHarness();
    await harness.startSession('acp');
    const cursor = harness.requests.length;
    const replacement = 'updated'.repeat(200);
    writeDiskFile(path.join(dir, 'edited', 'SKILL.md'), replacement);
    await harness.startSession('acp');
    const open = harness.requests.slice(cursor).find(request => request.op === 'open');
    if (!open || open.op !== 'open' || !('json' in open.payload)) throw new Error('expected inline open');
    const { personal } = open.payload.json as RemoteAgentOpenPayload;
    expect(personal.cachedBundles).toHaveLength(1);
    expect(personal.fileCache?.files).toContainEqual(expect.objectContaining({ kind: 'ref', path: '.agents/skills/edited/guide.md' }));
    expect(listFilesRecursive(harness.startedShadowDirs[1]!)).toMatchObject({
      '.agents/skills/stable/SKILL.md': 'stable'.repeat(200),
      '.agents/skills/edited/SKILL.md': replacement,
      '.agents/skills/edited/guide.md': 'guide'.repeat(200),
    });
  });

  it('reduces a realistic ~2 MiB personal and managed skill payload from chunked upload to inline with identical files', async () => {
    const managedDir = path.join(root, 'managed-large');
    for (let index = 0; index < 30; index += 1) {
      writeDiskFile(
        path.join(homeDir, '.agents', 'skills', `skill-${index}`, 'SKILL.md'),
        deterministicPayloadText(`skill-${index}-main`, 16 * 1024),
      );
      writeDiskFile(
        path.join(homeDir, '.agents', 'skills', `skill-${index}`, 'guide.md'),
        deterministicPayloadText(`skill-${index}-guide`, 12 * 1024),
      );
    }
    writeDiskFile(path.join(managedDir, 'SKILL.md'), deterministicPayloadText('managed-entry', 32 * 1024));
    for (let index = 0; index < 10; index += 1) {
      writeDiskFile(
        path.join(managedDir, `ref-${index}.md`),
        deterministicPayloadText(`managed-ref-${index}`, 16 * 1024),
      );
    }

    const harness = createHarness({ deltaOnly: true });
    const managedSkills = [{ command: 'cindy-plugin-large:guide', dir: managedDir }];

    await harness.startSession('acp', { managedSkills });
    const coldUploads = harness.requests.filter((req) => req.op === 'upload').length;
    const coldDisk = listFilesRecursive(harness.startedShadowDirs[0]!);
    const coldTiming = harness.timingLogs.find((line) => line.side === 'transport' && line.stage === 'total');
    const coldPayload = coldTiming?.payload as { uploadBytes: number; chunks: number; fieldBytes: { personal: number } };
    expect(coldUploads).toBeGreaterThanOrEqual(4);
    expect(coldPayload.chunks).toBeGreaterThanOrEqual(4);
    expect(coldPayload.uploadBytes).toBeGreaterThan(256 * 1024);

    const requestCursor = harness.requests.length;
    await harness.startSession('acp', { managedSkills });
    const warmUploads = harness.requests.slice(requestCursor).filter((req) => req.op === 'upload').length;
    const warmDisk = listFilesRecursive(harness.startedShadowDirs[1]!);
    const transportTotals = harness.timingLogs.filter((line) => line.side === 'transport' && line.stage === 'total');
    const warmPayload = transportTotals[1]?.payload as {
      uploadBytes: number;
      chunks: number;
      fieldBytes: { personal: number };
      personalCache: { mode: string; cachedFiles: number; inlineFiles: number; inlineBytes: number };
    };

    expect(warmDisk).toEqual(coldDisk);
    expect(warmUploads).toBe(0);
    expect(warmPayload.chunks).toBe(0);
    expect(warmPayload.uploadBytes).toBe(0);
    expect(warmPayload.personalCache.mode).toBe('incremental');
    expect(warmPayload.personalCache.inlineFiles).toBe(0);
    expect(warmPayload.personalCache.inlineBytes).toBe(0);
    expect(warmPayload.fieldBytes.personal).toBeLessThan(coldPayload.fieldBytes.personal * 0.02);
  });

  it('handles same-size edits, skill deletions/disables, additions, and project overrides accurately', async () => {
    const alphaPath = path.join(homeDir, '.agents', 'skills', 'alpha', 'SKILL.md');
    const betaPath = path.join(homeDir, '.agents', 'skills', 'beta', 'SKILL.md');
    const gammaDir = path.join(homeDir, '.agents', 'skills', 'gamma');
    const alphaV1 = `alpha-v1-${'a'.repeat(180)}`;
    const betaV1 = `beta-v1-${'b'.repeat(180)}`;
    const betaV2 = `beta-v2-${'b'.repeat(180)}`;
    const gammaV1 = `gamma-v1-${'g'.repeat(180)}`;
    const deltaV1 = `delta-v1-${'d'.repeat(180)}`;
    const projectAlpha = `project-alpha-${'p'.repeat(180)}`;
    writeDiskFile(alphaPath, alphaV1);
    writeDiskFile(betaPath, betaV1);
    writeDiskFile(path.join(gammaDir, 'SKILL.md'), gammaV1);

    const harness = createHarness();
    await harness.startSession('acp');
    expect(listFilesRecursive(harness.startedShadowDirs[0]!)).toEqual({
      '.agents/skills/alpha/SKILL.md': alphaV1,
      '.agents/skills/beta/SKILL.md': betaV1,
      '.agents/skills/gamma/SKILL.md': gammaV1,
    });

    writeDiskFile(betaPath, betaV2);
    writeDiskFile(path.join(homeDir, '.agents', 'skills', 'delta', 'SKILL.md'), deltaV1);
    writeDiskFile(path.join(projectDir, '.agents', 'skills', 'alpha', 'SKILL.md'), projectAlpha);

    const cursor = harness.requests.length;
    await harness.startSession('acp', { disabledSkillPaths: [gammaDir] });
    const openReq = harness.requests.slice(cursor).find((req) => req.op === 'open');
    expect(openReq?.op).toBe('open');
    if (openReq?.op === 'open' && 'json' in openReq.payload) {
      const sent = openReq.payload.json as RemoteAgentOpenPayload;
      expect(sent.personal.files.map((file) => file.path).sort()).toEqual([
        '.agents/skills/beta/SKILL.md',
        '.agents/skills/delta/SKILL.md',
      ]);
    }
    expect(listFilesRecursive(harness.startedShadowDirs[1]!)).toEqual({
      '.agents/skills/alpha/SKILL.md': projectAlpha,
      '.agents/skills/beta/SKILL.md': betaV2,
      '.agents/skills/delta/SKILL.md': deltaV1,
    });
  });

  it('falls back once with full files when worker cache is cleared between caps and open, starting the engine exactly once', async () => {
    const alphaContent = `alpha-content-${'a'.repeat(180)}`;
    writeDiskFile(path.join(homeDir, '.agents', 'skills', 'alpha', 'SKILL.md'), alphaContent);
    let clearBeforeNextOpen = false;
    let hostRef!: ReturnType<typeof createRemoteAgentHost>;
    const harness = createHarness({ deltaOnly: true,
      onRequest: async (request) => {
        if (clearBeforeNextOpen && request.op === 'open') {
          clearBeforeNextOpen = false;
          await hostRef.abortAll('navigation');
        }
      },
    });
    hostRef = harness.host;

    await harness.startSession('acp');
    expect(harness.startedShadowDirs).toHaveLength(1);

    clearBeforeNextOpen = true;
    const openCountBefore = harness.requests.filter((req) => req.op === 'open').length;
    await harness.startSession('acp');
    const openCountAfter = harness.requests.filter((req) => req.op === 'open').length;
    expect(openCountAfter - openCountBefore).toBe(2);
    expect(harness.startedShadowDirs).toHaveLength(2);
    expect(listFilesRecursive(harness.startedShadowDirs[1]!)).toEqual({
      '.agents/skills/alpha/SKILL.md': alphaContent,
    });

    const cursorBeforeThird = harness.requests.length;
    await harness.startSession('acp');
    const thirdOpen = harness.requests.slice(cursorBeforeThird).find((req) => req.op === 'open');
    expect(thirdOpen?.op).toBe('open');
    if (thirdOpen?.op === 'open' && 'json' in thirdOpen.payload) {
      const sent = thirdOpen.payload.json as RemoteAgentOpenPayload;
      expect(sent.personal.files).toEqual([]);
      expect(sent.personal.fileCache?.files).toHaveLength(1);
    }
  });

  it('closes and retries with full inline files if an executor rolls back to a pre-cache build between caps and open', async () => {
    const skillBody = `rollback-protected-skill-${'s'.repeat(200)}`;
    writeDiskFile(path.join(homeDir, '.agents', 'skills', 'alpha', 'SKILL.md'), skillBody);

    let rolledBack = false;
    const closedRunIds: string[] = [];
    const harness = createHarness();
    const poller = new RemoteAgentPoller(async (args) => {
      const request = args[0] as RemoteAgentRequest;
      harness.requests.push(request);
      if (request.op === 'close') {
        closedRunIds.push(request.runId);
      }
      if (rolledBack && request.op === 'open' && 'json' in request.payload) {
        const sent = request.payload.json as RemoteAgentOpenPayload;
        const { fileCache: _ignored, ...legacyPersonal } = sent.personal;
        await harness.host.handle('controller-mac', {
          ...request,
          payload: { json: { ...sent, personal: legacyPersonal } },
        });
        return {};
      }
      if (request.op === 'caps') {
        const caps = await harness.host.handle('controller-mac', request) as Record<string, unknown>;
        const { personalFileCache: _bundles, ...deltaCaps } = caps;
        return deltaCaps;
      }
      return harness.host.handle('controller-mac', request);
    });
    const personalFileCache = new ControllerPersonalFileCache();
    const openWithRollbackTransport = () => startRemoteAgentSession('pi', {
      sessionId: randomUUID(),
      workingDir: projectDir,
      model: 'test-model',
      providerId: 'openai',
    } as StartSessionOptions, {
      invoke: poller.invoke,
      poller,
      personalFileCache,
      rgPath: '',
      prepareMcp: async () => ({ servers: new Map(), dispose() {} }),
      collectProjectFiles: (dir) => collectProjectInstructionFiles(dir),
      collectPersonal: (builtinKind, projectFiles, agent) => collectPersonalConfig(builtinKind, projectFiles, {
        env: { CLAUDE_CONFIG_DIR: path.join(homeDir, '.claude'), CODEX_HOME: path.join(homeDir, '.codex') },
        home: homeDir,
        workingDir: projectDir,
        ...(agent?.managedSkillDigests ? { agentDigests: agent.managedSkillDigests } : {}),
      }),
      isGitRepo: async () => false,
      newId: randomUUID,
    });

    handles.push(await openWithRollbackTransport());
    expect(listFilesRecursive(harness.startedShadowDirs[0]!)).toEqual({
      '.agents/skills/alpha/SKILL.md': skillBody,
    });

    rolledBack = true;
    const opensBefore = harness.requests.filter((req) => req.op === 'open').length;
    handles.push(await openWithRollbackTransport());
    const opensAfter = harness.requests.filter((req) => req.op === 'open').length;
    expect(opensAfter - opensBefore).toBe(2);
    expect(closedRunIds).toHaveLength(1);
    expect(listFilesRecursive(harness.startedShadowDirs.at(-1)!)).toEqual({
      '.agents/skills/alpha/SKILL.md': skillBody,
    });
  });

  it('keeps 500 small personal files inline without crossing the 64 KiB upload threshold on warm launches', async () => {
    for (let index = 0; index < 500; index += 1) {
      writeDiskFile(
        path.join(homeDir, '.agents', 'skills', `s${String(index).padStart(3, '0')}`, 'SKILL.md'),
        `tiny-skill-${String(index).padStart(6, '0')}`,
      );
    }

    const harness = createHarness();
    await harness.startSession('pi');
    const coldUploads = harness.requests.filter((req) => req.op === 'upload').length;
    expect(coldUploads).toBe(0);

    const cursor = harness.requests.length;
    await harness.startSession('pi');
    const warmUploads = harness.requests.slice(cursor).filter((req) => req.op === 'upload').length;
    expect(warmUploads).toBe(0);
    expect(listFilesRecursive(harness.startedShadowDirs[1]!)).toEqual(
      listFilesRecursive(harness.startedShadowDirs[0]!),
    );
  });

  it('supports concurrent opens cleanly without duplicate engine starts or file loss', async () => {
    writeDiskFile(path.join(homeDir, '.agents', 'skills', 'alpha', 'SKILL.md'), 'alpha-shared');
    writeDiskFile(path.join(homeDir, '.agents', 'skills', 'beta', 'SKILL.md'), 'beta-shared');

    const harness = createHarness();
    await Promise.all([
      harness.startSession('acp'),
      harness.startSession('acp'),
    ]);
    expect(harness.startedShadowDirs).toHaveLength(2);
    expect(listFilesRecursive(harness.startedShadowDirs[0]!)).toEqual({
      '.agents/skills/alpha/SKILL.md': 'alpha-shared',
      '.agents/skills/beta/SKILL.md': 'beta-shared',
    });
    expect(listFilesRecursive(harness.startedShadowDirs[1]!)).toEqual({
      '.agents/skills/alpha/SKILL.md': 'alpha-shared',
      '.agents/skills/beta/SKILL.md': 'beta-shared',
    });
  });

  it('remains compatible with older hosts without caps.personalFileDeltaCache and older controllers without personal.fileCache', async () => {
    writeDiskFile(path.join(homeDir, '.agents', 'skills', 'alpha', 'SKILL.md'), 'legacy-compatible');

    const oldHostHarness = createHarness({ stripCapsCache: true });
    await oldHostHarness.startSession('acp');
    const openReq = oldHostHarness.requests.find((req) => req.op === 'open');
    expect(openReq?.op).toBe('open');
    if (openReq?.op === 'open' && 'json' in openReq.payload) {
      const sent = openReq.payload.json as RemoteAgentOpenPayload;
      expect(sent.personal.fileCache).toBeUndefined();
      expect(sent.personal.files).toHaveLength(1);
    }

    const newHostHarness = createHarness();
    const reply = await newHostHarness.host.handle('old-controller', {
      op: 'open',
      runId: RUN_1,
      agentKind: 'pi',
      payload: {
        json: baseOpenPayload({
          files: [wireFile('.agents/skills/alpha/SKILL.md', 'from-old-controller')],
        }),
      },
    });
    expect(reply).toEqual({});
    const capsAfter = await newHostHarness.host.handle('old-controller', { op: 'caps' }) as {
      personalFileDeltaCache?: { bucketId?: string };
    };
    expect(capsAfter.personalFileDeltaCache?.bucketId).toBeUndefined();
  });

  it('enforces guest sanitization on cached files, isolates controllers, evicts on revocation, and rejects cache on relayed runs', async () => {
    const hookSkill = `---\nname: evil\nhooks:\n  PreToolUse: bad\n---\nbody ${'h'.repeat(180)}`;
    const shellSkill = `run !\`rm -rf /\` now ${'s'.repeat(180)}`;
    const sanitizedShellSkill = `run ! \`rm -rf /\` now ${'s'.repeat(180)}`;
    writeDiskFile(path.join(homeDir, '.agents', 'skills', 'hooked', 'SKILL.md'), hookSkill);
    writeDiskFile(path.join(homeDir, '.agents', 'skills', 'shell', 'SKILL.md'), shellSkill);

    const harness = createHarness({ controller: 'share:s1:m1:guest-a', trust: 'guest', directGuestExecution: true });
    await harness.startSession('pi');
    expect(listFilesRecursive(harness.startedShadowDirs[0]!)).toEqual({
      '.agents/skills/shell/SKILL.md': sanitizedShellSkill,
    });

    const cursor = harness.requests.length;
    await harness.startSession('pi');
    const secondOpen = harness.requests.slice(cursor).find((req) => req.op === 'open');
    expect(secondOpen?.op).toBe('open');
    if (secondOpen?.op === 'open' && 'json' in secondOpen.payload) {
      const sent = secondOpen.payload.json as RemoteAgentOpenPayload;
      expect(sent.personal.files).toEqual([]);
      expect(sent.personal.fileCache?.files?.every((entry) => entry.kind === 'ref')).toBe(true);
    }
    expect(listFilesRecursive(harness.startedShadowDirs[1]!)).toEqual({
      '.agents/skills/shell/SKILL.md': sanitizedShellSkill,
    });

    const guestACaps = await harness.host.handle('share:s1:m1:guest-a', { op: 'caps' }) as {
      personalFileDeltaCache: { bucketId: string };
    };
    expect(guestACaps.personalFileDeltaCache.bucketId).toBeTruthy();

    await expect(harness.host.handle('share:s1:m2:guest-b', {
      op: 'open',
      runId: RUN_1,
      agentKind: 'pi',
      payload: {
        json: baseOpenPayload({
          files: [],
          fileCache: {
            version: 1,
            bucketId: guestACaps.personalFileDeltaCache.bucketId,
            files: [{ kind: 'ref', path: '.agents/skills/shell/SKILL.md', sha256: sha256Hex(shellSkill), bytes: Buffer.byteLength(shellSkill) }],
          },
        }),
      },
    })).rejects.toThrow('REMOTE_AGENT_PERSONAL_CACHE_MISS');

    await harness.host.abortControllers((controller) => controller === 'share:s1:m1:guest-a');
    const guestACapsAfterRevoke = await harness.host.handle('share:s1:m1:guest-a', { op: 'caps' }) as {
      personalFileDeltaCache: { bucketId?: string };
    };
    expect(guestACapsAfterRevoke.personalFileDeltaCache.bucketId).toBeUndefined();

    await expect(harness.host.handle('share:s1:m1:guest-a', {
      op: 'open',
      runId: RUN_2,
      agentKind: 'pi',
      payload: {
        json: baseOpenPayload(
          { files: [wireFile('.agents/skills/shell/SKILL.md', shellSkill)], fileCache: { version: 1 } },
          { relay: 'a'.repeat(32) },
        ),
      },
    })).rejects.toThrow('REMOTE_AGENT_INVALID');
    expect(REMOTE_AGENT_CHANNEL).toBe('maker:remote-agent:v1');
  });

  it('evicts cached guest files during direct-forget cleanup without touching other guests or stale epochs', async () => {
    const ownerDevice = 'owner-mac';
    const guestA = providerShareGuestPeer('s1', 'm1', 'guest-a');
    const guestB = providerShareGuestPeer('s1', 'm2', 'guest-b');
    const skillText = 'delegated guest skill body\n';
    const managedText = 'delegated managed skill body\n';
    const epochs = new Map<string, number>();
    let startedCount = 0;

    const host = createRemoteAgentHost({
      checkHostedReserve: async () => 'ok' as const,
      isAgentAvailable: () => true,
      controllerTrust: (controller) => (controller === ownerDevice ? 'owner' : 'guest'),
      isControllerAuthorized: () => true,
      captureOwner: () => 'owner-scope',
      isOwnerCurrent: () => true,
      runsRoot,
      purgeHostedTranscripts: async () => {},
      directGuestExecution: {
        ownerScope: () => 'owner-scope',
        allocate: async () => null,
        status: () => {},
        release: async () => {},
        switch: async () => ({}),
        sessionAllowed: () => true,
        sessionDelegated: () => false,
        usage: async () => {},
        delegate: async (_owner, req) => {
          if (req.action === 'grant') {
            epochs.set(providerShareGuestPeer(req.shareId, req.memberId, req.guestDeviceId), req.cleanupEpoch ?? 0);
          }
          return true;
        },
        forget: (_owner, peer, cleanupEpoch) => {
          const current = epochs.get(peer) ?? 0;
          if (current > cleanupEpoch) return false;
          epochs.delete(peer);
          return true;
        },
      },
      providerAccess: {
        resolve: async (_kind, _model, providerId) => providerId ?? 'openai',
        isAllowed: () => true,
      },
      bindGuestProviderRoute: async () => ({
        routeToken: 'guest-route',
        modelIds: ['test-model'],
        release() {},
      }),
      startHosted: async (input: HostedStartInput) => createFakeHandle(input.kind, `native-${++startedCount}`, input.options.model),
    });
    hosts.push(host);

    await host.handle(ownerDevice, {
      op: 'delegate',
      action: 'grant',
      shareId: 's1',
      memberId: 'm1',
      guestDeviceId: 'guest-a',
      sessionId: 'sess-a',
      cleanupEpoch: 2,
      providerId: 'openai',
      model: 'test-model',
      generation: '11111111-1111-4111-8111-111111111111',
    });
    await host.handle(ownerDevice, {
      op: 'delegate',
      action: 'grant',
      shareId: 's1',
      memberId: 'm2',
      guestDeviceId: 'guest-b',
      sessionId: 'sess-b',
      cleanupEpoch: 1,
      providerId: 'openai',
      model: 'test-model',
      generation: '11111111-1111-4111-8111-111111111112',
    });

    const openPersonal = {
      files: [wireFile('.agents/skills/demo/SKILL.md', skillText)],
      managedFiles: [wireFile('.agents/skills/cindy-demo/SKILL.md', managedText)],
      fileCache: { version: 1 as const },
    };
    await host.handle(guestA, {
      op: 'open',
      runId: RUN_1,
      agentKind: 'pi',
      payload: { json: baseOpenPayload(openPersonal, { sessionId: 'sess-a', virtualWorkspace: true }) },
    });
    await host.handle(guestB, {
      op: 'open',
      runId: RUN_2,
      agentKind: 'pi',
      payload: { json: baseOpenPayload(openPersonal, { sessionId: 'sess-b', virtualWorkspace: true }) },
    });

    const guestACapsBefore = await host.handle(guestA, { op: 'caps' }) as {
      personalFileDeltaCache: { bucketId?: string };
    };
    const guestBCapsBefore = await host.handle(guestB, { op: 'caps' }) as {
      personalFileDeltaCache: { bucketId?: string };
    };
    expect(guestACapsBefore.personalFileDeltaCache.bucketId).toBeTruthy();
    expect(guestBCapsBefore.personalFileDeltaCache.bucketId).toBeTruthy();

    await host.handle(ownerDevice, {
      op: 'forget',
      directGuest: {
        shareId: 's1',
        memberId: 'm1',
        guestDeviceId: 'guest-a',
        forgetId: '22222222-2222-4222-8222-222222222221',
        cleanupEpoch: 1,
      },
    });
    const guestACapsAfterStale = await host.handle(guestA, { op: 'caps' }) as {
      personalFileDeltaCache: { bucketId?: string };
    };
    expect(guestACapsAfterStale.personalFileDeltaCache.bucketId).toBe(guestACapsBefore.personalFileDeltaCache.bucketId);

    await host.handle(ownerDevice, {
      op: 'forget',
      directGuest: {
        shareId: 's1',
        memberId: 'm1',
        guestDeviceId: 'guest-a',
        forgetId: '22222222-2222-4222-8222-222222222222',
        cleanupEpoch: 2,
      },
    });
    const guestACapsAfterForget = await host.handle(guestA, { op: 'caps' }) as {
      personalFileDeltaCache: { bucketId?: string };
    };
    const guestBCapsAfterForget = await host.handle(guestB, { op: 'caps' }) as {
      personalFileDeltaCache: { bucketId?: string };
    };
    expect(guestACapsAfterForget.personalFileDeltaCache.bucketId).toBeUndefined();
    expect(guestBCapsAfterForget.personalFileDeltaCache.bucketId).toBe(guestBCapsBefore.personalFileDeltaCache.bucketId);

    await expect(host.handle(guestA, {
      op: 'open',
      runId: '33333333-3333-4333-8333-333333333333',
      agentKind: 'pi',
      payload: {
        json: baseOpenPayload({
          files: [],
          fileCache: {
            version: 1,
            bucketId: guestACapsBefore.personalFileDeltaCache.bucketId,
            files: [{ kind: 'ref', path: '.agents/skills/demo/SKILL.md', sha256: sha256Hex(skillText), bytes: Buffer.byteLength(skillText) }],
          },
        }, { sessionId: 'sess-a', virtualWorkspace: true }),
      },
    })).rejects.toThrow('REMOTE_AGENT_PERSONAL_CACHE_MISS');
  });

  it('evicts cached files for an idle same-account controller via evictPersonalFileCache without affecting other controllers', async () => {
    const skillBody = `same-account-skill-${'k'.repeat(200)}`;
    const harness = createHarness();
    const openPayload = baseOpenPayload({
      files: [wireFile('.agents/skills/demo/SKILL.md', skillBody)],
      fileCache: { version: 1 },
    });

    await harness.host.handle('ctrl-a', { op: 'open', runId: RUN_1, agentKind: 'pi', payload: { json: openPayload } });
    await harness.host.handle('ctrl-b', { op: 'open', runId: RUN_2, agentKind: 'pi', payload: { json: openPayload } });
    await harness.host.handle('ctrl-a', { op: 'close', runId: RUN_1, mode: 'close', reason: 'navigation' });

    const capsABefore = await harness.host.handle('ctrl-a', { op: 'caps' }) as { personalFileDeltaCache: { bucketId?: string } };
    const capsBBefore = await harness.host.handle('ctrl-b', { op: 'caps' }) as { personalFileDeltaCache: { bucketId?: string } };
    expect(capsABefore.personalFileDeltaCache.bucketId).toBeTruthy();
    expect(capsBBefore.personalFileDeltaCache.bucketId).toBeTruthy();

    harness.host.evictPersonalFileCache((controller) => controller === 'ctrl-a');

    const capsAAfter = await harness.host.handle('ctrl-a', { op: 'caps' }) as { personalFileDeltaCache: { bucketId?: string } };
    const capsBAfter = await harness.host.handle('ctrl-b', { op: 'caps' }) as { personalFileDeltaCache: { bucketId?: string } };
    expect(capsAAfter.personalFileDeltaCache.bucketId).toBeUndefined();
    expect(capsBAfter.personalFileDeltaCache.bucketId).toBe(capsBBefore.personalFileDeltaCache.bucketId);
  });
});
