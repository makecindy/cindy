import { randomUUID } from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { gzipSync } from 'node:zlib';

import { providerShareGuestPeer, type RemoteAgentRequest } from '@cindy/device-link';
import type { AgentEvent, AgentSessionHandle } from '@cindy/maker-core';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';

import { collectPersonalConfig, collectProjectInstructionFiles } from '../controller/projectFiles';
import { startRemoteAgentSession } from '../controller/startRemote';
import { createRemoteAgentHost, type HostedStartInput } from '../host/runHost';
import { listManagedSkillFiles } from '../managedSkillDigest';
import { computeManagedFilesDigest, computePersonalBundleDigest, createRemoteSkillCache } from '../personalFileCache';
import { decodeOpenPayload } from '../wire';

let root: string;

beforeEach(() => {
  root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'cindy-ra-skill-cache-')));
});

afterEach(() => {
  fs.rmSync(root, { recursive: true, force: true });
});

function write(file: string, content: string): void {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, content);
}

function baseStartDeps(project: string, home: string, invoke: (args: unknown[]) => Promise<unknown>) {
  return {
    invoke,
    rgPath: 'rg',
    prepareMcp: async () => ({ servers: new Map(), dispose() {} }),
    collectProjectFiles: () => collectProjectInstructionFiles(project),
    collectPersonal: (kind: 'claude-code' | 'codex' | 'pi', projectFiles: Parameters<typeof collectPersonalConfig>[1]) =>
      collectPersonalConfig(kind, projectFiles, { env: {}, home }),
    isGitRepo: async () => false,
    newId: () => randomUUID(),
  };
}

function idleHandle(input: HostedStartInput): AgentSessionHandle {
  return {
    id: `native-${randomUUID()}`,
    agentKind: input.kind,
    model: input.options.model,
    send: async () => undefined,
    steer: async () => undefined,
    events: async function* (): AsyncGenerator<AgentEvent> {},
    abort: async () => undefined,
    close: async () => undefined,
    getUsageSnapshot: () => ({ tokenUsage: 0, contextTokens: 0, contextWindow: 0, costUsd: 0 }),
    setInteractionResolver: () => undefined,
  };
}

describe('skill scanning exclusions', () => {
  it('skips .trash, __pycache__, .DS_Store and hidden skill folders across claude-code, codex, pi and managed skills', async () => {
    const home = path.join(root, 'home');
    write(path.join(home, '.claude', 'skills', 'valid', 'SKILL.md'), 'valid claude skill');
    write(path.join(home, '.claude', 'skills', 'valid', '__pycache__', 'mod.pyc'), 'pyc');
    write(path.join(home, '.claude', 'skills', 'valid', '.DS_Store'), 'ds');
    write(path.join(home, '.claude', 'skills', '.trash', 'old', 'SKILL.md'), 'trashed');
    write(path.join(home, '.claude', 'skills', '.hidden', 'SKILL.md'), 'hidden');
    write(path.join(home, '.claude', 'rules', 'tone.md'), 'be concise');
    write(path.join(home, '.claude', 'rules', '.DS_Store'), 'ds');
    write(path.join(home, '.claude', 'rules', '.trash', 'old.md'), 'old rule');
    write(path.join(home, '.agents', 'skills', 'review', 'SKILL.md'), 'review');
    write(path.join(home, '.agents', 'skills', 'review', '__pycache__', 'x.pyc'), 'pyc');
    write(path.join(home, '.agents', 'skills', 'review', '.DS_Store'), 'ds');
    write(path.join(home, '.agents', 'skills', '.hidden', 'SKILL.md'), 'hidden');

    const claude = await collectPersonalConfig('claude-code', [], { env: {}, home });
    expect(claude.personal.files.map((file) => file.path).sort()).toEqual([
      '.claude/rules/tone.md',
      '.claude/skills/valid/SKILL.md',
    ]);

    const codex = await collectPersonalConfig('codex', [], { env: {}, home });
    expect(codex.personal.files.map((file) => file.path).sort()).toEqual([
      '.agents/skills/review/SKILL.md',
    ]);

    const pi = await collectPersonalConfig('pi', [], { env: {}, home });
    expect(pi.personal.files.map((file) => file.path).sort()).toEqual([
      '.agents/skills/review/SKILL.md',
    ]);

    const project = path.join(root, 'project');
    write(path.join(project, '.agents', 'skills', 'local', 'SKILL.md'), 'local');
    write(path.join(project, '.agents', 'skills', 'local', '__pycache__', 'x.pyc'), 'pyc');
    write(path.join(project, '.agents', 'skills', 'local', '.DS_Store'), 'ds');
    write(path.join(project, '.agents', 'skills', '.trash', 'old', 'SKILL.md'), 'trashed');
    const projectFiles = await collectProjectInstructionFiles(project);
    expect(projectFiles.map((file) => file.path)).toEqual(['.agents/skills/local/SKILL.md']);

    const managedDir = path.join(root, 'managed-skill');
    write(path.join(managedDir, 'SKILL.md'), 'managed');
    write(path.join(managedDir, '__pycache__', 'a.pyc'), 'pyc');
    write(path.join(managedDir, '.DS_Store'), 'ds');
    write(path.join(managedDir, '.trash', 'stale.md'), 'stale');
    const managedList = await listManagedSkillFiles(managedDir);
    expect(managedList?.map((file) => file.relative)).toEqual(['SKILL.md']);
  });
});

describe('remote-agent personal and managed skill cache', () => {
  it('caches uploaded personal and managed skills on the host, reuses them on subsequent opens, invalidates edits, and retries once on cache miss', async () => {
    const home = path.join(root, 'home');
    const project = path.join(root, 'project');
    const runsRoot = path.join(root, 'runs');
    const managedSkillDir = path.join(root, 'managed', 'cindy-plugin-creator');
    write(path.join(project, 'README.md'), 'hello');
    write(path.join(home, '.agents', 'skills', 'alpha', 'SKILL.md'), 'alpha v1');
    write(path.join(home, '.agents', 'skills', 'beta', 'SKILL.md'), 'beta v1');
    write(path.join(managedSkillDir, 'SKILL.md'), 'managed creator v1');
    write(path.join(managedSkillDir, 'ref.txt'), 'reference payload');

    const snapshots: Array<Record<string, string>> = [];
    const host = createRemoteAgentHost({
      checkHostedReserve: async () => 'ok' as const,
      runsRoot,
      isAgentAvailable: () => true,
      startHosted: async (input) => {
        const readIf = (rel: string) => {
          const full = path.join(input.shadowDir, rel);
          return fs.existsSync(full) ? fs.readFileSync(full, 'utf8') : '';
        };
        const managedDir = fs.readdirSync(path.join(input.shadowDir, '.agents/skills')).find((name) => name.startsWith('cindy-plugin-creator'));
        snapshots.push({
          alpha: readIf('.agents/skills/alpha/SKILL.md'),
          beta: readIf('.agents/skills/beta/SKILL.md'),
          managed: managedDir ? readIf(`.agents/skills/${managedDir}/SKILL.md`) : '',
        });
        return idleHandle(input);
      },
      isControllerAuthorized: () => true,
      captureOwner: () => 'owner',
      isOwnerCurrent: () => true,
      managedSkills: async () => [],
    });

    const openPayloads: Array<ReturnType<typeof decodeOpenPayload>> = [];
    let corruptBeforeOpen = false;
    const invoke = async (args: unknown[]) => {
      const request = args[0] as RemoteAgentRequest;
      if (request.op === 'open' && 'json' in request.payload) {
        openPayloads.push(decodeOpenPayload(request.payload.json));
        if (corruptBeforeOpen) {
          corruptBeforeOpen = false;
          fs.rmSync(path.join(runsRoot, 'skill-cache'), { recursive: true, force: true });
        }
      }
      return host.handle('controller-a', request);
    };

    const openOnce = async (sessionId: string) => {
      const handle = await startRemoteAgentSession(
        'codex',
        { sessionId, workingDir: project, model: 'gpt-5' },
        {
          ...baseStartDeps(project, home, invoke),
          collectPersonal: (kind, projectFiles, extra) =>
            collectPersonalConfig(kind, projectFiles, {
              env: {},
              home,
              managedSkills: [{ command: 'cindy:plugin-creator', dir: managedSkillDir }],
              ...(extra?.managedSkillDigests ? { agentDigests: extra.managedSkillDigests } : {}),
            }),
        },
      );
      await handle.close();
    };

    try {
      await openOnce('sess-1');
      expect(openPayloads).toHaveLength(1);
      expect(openPayloads[0]!.personal.files.map((f) => f.path).sort()).toEqual([
        '.agents/skills/alpha/SKILL.md',
        '.agents/skills/beta/SKILL.md',
      ]);
      expect(openPayloads[0]!.personal.cachedBundles).toBeUndefined();
      expect(openPayloads[0]!.personal.managedFiles?.length).toBe(2);
      expect(openPayloads[0]!.acceptsCacheMiss).toBeUndefined();
      expect(snapshots[0]).toEqual({ alpha: 'alpha v1', beta: 'beta v1', managed: 'managed creator v1' });

      await openOnce('sess-2');
      expect(openPayloads).toHaveLength(2);
      expect(openPayloads[1]!.personal.files).toEqual([]);
      expect(openPayloads[1]!.personal.cachedBundles?.map((b) => b.key).sort()).toEqual([
        '.agents/skills/alpha',
        '.agents/skills/beta',
      ]);
      expect(openPayloads[1]!.personal.managedFiles).toBeUndefined();
      expect(openPayloads[1]!.personal.managedSkills?.[0]?.reuse).toBe(true);
      expect(openPayloads[1]!.acceptsCacheMiss).toBe(true);
      expect(snapshots[1]).toEqual({ alpha: 'alpha v1', beta: 'beta v1', managed: 'managed creator v1' });

      write(path.join(home, '.agents', 'skills', 'alpha', 'SKILL.md'), 'alpha v2');
      await openOnce('sess-3');
      expect(openPayloads).toHaveLength(3);
      expect(openPayloads[2]!.personal.files.map((f) => f.path)).toEqual(['.agents/skills/alpha/SKILL.md']);
      expect(openPayloads[2]!.personal.cachedBundles?.map((b) => b.key)).toEqual(['.agents/skills/beta']);
      expect(snapshots[2]).toEqual({ alpha: 'alpha v2', beta: 'beta v1', managed: 'managed creator v1' });

      corruptBeforeOpen = true;
      await openOnce('sess-4');
      expect(openPayloads).toHaveLength(5);
      expect(openPayloads[3]!.acceptsCacheMiss).toBe(true);
      expect(openPayloads[4]!.acceptsCacheMiss).toBeUndefined();
      expect(openPayloads[4]!.personal.files.map((f) => f.path).sort()).toEqual([
        '.agents/skills/alpha/SKILL.md',
        '.agents/skills/beta/SKILL.md',
      ]);
      expect(openPayloads[4]!.personal.managedFiles?.length).toBe(2);
      expect(snapshots[3]).toEqual({ alpha: 'alpha v2', beta: 'beta v1', managed: 'managed creator v1' });
    } finally {
      await host.dispose();
    }
  });

  it('falls back cleanly when talking to an older host without personalFileCache', async () => {
    const home = path.join(root, 'home');
    const project = path.join(root, 'project');
    const runsRoot = path.join(root, 'runs');
    write(path.join(project, 'README.md'), 'hello');
    write(path.join(home, '.agents', 'skills', 'alpha', 'SKILL.md'), 'alpha v1');

    const host = createRemoteAgentHost({
      checkHostedReserve: async () => 'ok' as const,
      runsRoot,
      isAgentAvailable: () => true,
      startHosted: async (input) => idleHandle(input),
      isControllerAuthorized: () => true,
      captureOwner: () => 'owner',
      isOwnerCurrent: () => true,
    });

    const openPayloads: Array<ReturnType<typeof decodeOpenPayload>> = [];
    const invoke = async (args: unknown[]) => {
      const request = args[0] as RemoteAgentRequest;
      if (request.op === 'caps') {
        const caps = (await host.handle('controller-legacy', request)) as Record<string, unknown>;
        delete caps.personalFileCache;
        return caps;
      }
      if (request.op === 'open' && 'json' in request.payload) {
        openPayloads.push(decodeOpenPayload(request.payload.json));
      }
      return host.handle('controller-legacy', request);
    };

    try {
      const handle = await startRemoteAgentSession(
        'codex',
        { sessionId: 'legacy-1', workingDir: project, model: 'gpt-5' },
        baseStartDeps(project, home, invoke),
      );
      await handle.close();
      expect(openPayloads[0]!.personal.cachedBundles).toBeUndefined();
      expect(openPayloads[0]!.acceptsCacheMiss).toBeUndefined();
      expect(openPayloads[0]!.personal.files.map((f) => f.path)).toEqual(['.agents/skills/alpha/SKILL.md']);
    } finally {
      await host.dispose();
    }
  });

  it('keeps skill cache owner-only: omits personalFileCache for guests, writes no guest cache files, and rejects guest or relayed cachedBundles', async () => {
    const home = path.join(root, 'home');
    const project = path.join(root, 'project');
    const runsRoot = path.join(root, 'runs');
    const guestA = providerShareGuestPeer('share-1', 'member-a', 'dev-a');
    write(path.join(project, 'README.md'), 'hello');
    write(path.join(home, '.claude', 'skills', 'unsafe', 'SKILL.md'), 'run !`echo pwned` safely');

    const guestSnapshots: string[] = [];
    const host = createRemoteAgentHost({
      checkHostedReserve: async () => 'ok' as const,
      runsRoot,
      isAgentAvailable: () => true,
      startHosted: async (input) => {
        guestSnapshots.push(fs.readFileSync(path.join(input.shadowDir, '.claude/skills/unsafe/SKILL.md'), 'utf8'));
        return idleHandle(input);
      },
      controllerTrust: (controller) => (controller === guestA ? 'guest' : 'owner'),
      providerAccess: { resolve: async () => 'anthropic', isAllowed: () => true },
      bindGuestProviderRoute: async () => ({ routeToken: 'route-token', modelIds: ['claude-sonnet-4'], release: () => undefined }),
      isControllerAuthorized: () => true,
      captureOwner: () => 'owner',
      isOwnerCurrent: () => true,
    });

    const openPayloads: Array<ReturnType<typeof decodeOpenPayload>> = [];
    const invokeFor = (controller: string) => async (args: unknown[]) => {
      const request = args[0] as RemoteAgentRequest;
      if (request.op === 'open' && 'json' in request.payload) {
        openPayloads.push(decodeOpenPayload(request.payload.json));
      }
      return host.handle(controller, request);
    };

    try {
      const capsGuest = (await host.handle(guestA, { op: 'caps' })) as { personalFileCache?: unknown };
      expect(capsGuest.personalFileCache).toBeUndefined();

      const handle1 = await startRemoteAgentSession(
        'claude-code',
        { sessionId: 'guest-a-1', workingDir: project, model: 'claude-sonnet-4' },
        baseStartDeps(project, home, invokeFor(guestA)),
      );
      await handle1.close();
      expect(openPayloads[0]!.personal.cachedBundles).toBeUndefined();
      expect(openPayloads[0]!.personal.files.map((f) => f.path)).toEqual(['.claude/skills/unsafe/SKILL.md']);
      expect(guestSnapshots[0]).not.toContain('!`echo pwned`');
      expect(fs.existsSync(path.join(runsRoot, 'skill-cache'))).toBe(false);

      const forgedBundle = [{ key: '.claude/skills/unsafe', digest: 'a'.repeat(64) }];
      await expect(host.handle(guestA, {
        op: 'open',
        runId: randomUUID(),
        agentKind: 'claude-code',
        payload: {
          json: {
            sessionId: 'guest-forged-cache',
            virtualWorkspace: true,
            options: { model: 'claude-sonnet-4' },
            workspace: { workingDir: project, extraDirs: [], writableDirs: [], platform: process.platform, shell: 'zsh', isGitRepo: false },
            projectFiles: [],
            ancestorFiles: [],
            personal: { files: [], cachedBundles: forgedBundle },
            mcpServers: [],
          },
        },
      })).rejects.toThrow('REMOTE_AGENT_INVALID');

      await expect(host.handle('controller-relay', {
        op: 'open',
        runId: randomUUID(),
        agentKind: 'codex',
        payload: {
          json: {
            sessionId: 'relayed-1',
            virtualWorkspace: true,
            relay: 'relay_key_1234567890',
            options: { model: 'gpt-5' },
            workspace: { workingDir: project, extraDirs: [], writableDirs: [], platform: process.platform, shell: 'zsh', isGitRepo: false },
            projectFiles: [],
            ancestorFiles: [],
            personal: { files: [], cachedBundles: forgedBundle },
            mcpServers: [],
          },
        },
      })).rejects.toThrow('REMOTE_AGENT_INVALID');

      const ownerCacheRoot = path.join(root, 'owner-revoked-cache');
      const ownerCache = createRemoteSkillCache(ownerCacheRoot);
      await ownerCache.store('owner-scope', 'owner-1', {
        personalFiles: [{ path: '.agents/skills/alpha/SKILL.md', data: Buffer.from('alpha').toString('base64') }],
        shouldPersist: () => false,
      });
      expect(fs.existsSync(path.join(ownerCacheRoot, 'owner-scope'))).toBe(false);
    } finally {
      await host.dispose();
    }
  });

  it('repairs missing or corrupted personal and managed blobs with unchanged digests on full-upload fallback and direct store', async () => {
    const cacheRoot = path.join(root, 'unit-cache');
    const cache = createRemoteSkillCache(cacheRoot);
    const personalFiles = [{ path: '.agents/skills/alpha/SKILL.md', data: Buffer.from('alpha body').toString('base64') }];
    const managedFiles = [{ path: '.agents/skills/cindy-creator/SKILL.md', data: Buffer.from('managed body').toString('base64') }];
    const personalDigest = computePersonalBundleDigest(personalFiles);
    const managedDigest = computeManagedFilesDigest('.agents/skills/cindy-creator', managedFiles)!;
    const managedSkills = [{ command: 'cindy:creator', dir: '.agents/skills/cindy-creator', digest: managedDigest }];

    await cache.store('scope-1', 'controller-1', { personalFiles, managedSkills, managedFiles });
    const personalBlob = path.join(cacheRoot, 'scope-1', 'blobs', `p-${personalDigest}.json`);
    const managedBlob = path.join(cacheRoot, 'scope-1', 'blobs', `m-${managedDigest}.json`);
    fs.writeFileSync(personalBlob, '{"corrupted":true}');
    fs.rmSync(managedBlob);

    await cache.store('scope-1', 'controller-1', { personalFiles, managedSkills, managedFiles });
    expect(await cache.readPersonalBundle('scope-1', '.agents/skills/alpha', personalDigest)).toEqual(personalFiles);
    expect(await cache.readManagedSkill('scope-1', 'cindy:creator', managedDigest)).toEqual([
      { relative: 'SKILL.md', data: managedFiles[0]!.data },
    ]);

    fs.writeFileSync(personalBlob, 'not-json');
    fs.rmSync(managedBlob);
    expect(await cache.readPersonalBundle('scope-1', '.agents/skills/alpha', personalDigest)).toBeNull();
    expect(await cache.readManagedSkill('scope-1', 'cindy:creator', managedDigest)).toBeNull();
    expect(await cache.listDigests('scope-1')).toEqual({ personal: {}, managed: {} });

    const home = path.join(root, 'home-heal');
    const project = path.join(root, 'project-heal');
    const runsRoot = path.join(root, 'runs-heal');
    const managedSkillDir = path.join(root, 'managed-heal', 'cindy-creator');
    write(path.join(project, 'README.md'), 'hello');
    write(path.join(home, '.agents', 'skills', 'alpha', 'SKILL.md'), 'alpha body');
    write(path.join(managedSkillDir, 'SKILL.md'), 'managed body');

    const host = createRemoteAgentHost({
      checkHostedReserve: async () => 'ok' as const,
      runsRoot,
      isAgentAvailable: () => true,
      startHosted: async (input) => idleHandle(input),
      isControllerAuthorized: () => true,
      captureOwner: () => 'owner',
      isOwnerCurrent: () => true,
      managedSkills: async () => [],
    });

    const openPayloads: Array<ReturnType<typeof decodeOpenPayload>> = [];
    const invoke = async (args: unknown[]) => {
      const request = args[0] as RemoteAgentRequest;
      if (request.op === 'open' && 'json' in request.payload) {
        openPayloads.push(decodeOpenPayload(request.payload.json));
      }
      return host.handle('controller-heal', request);
    };

    const openOnce = async (sessionId: string) => {
      const handle = await startRemoteAgentSession(
        'codex',
        { sessionId, workingDir: project, model: 'gpt-5' },
        {
          ...baseStartDeps(project, home, invoke),
          collectPersonal: (kind, projectFiles, extra) =>
            collectPersonalConfig(kind, projectFiles, {
              env: {},
              home,
              managedSkills: [{ command: 'cindy:creator', dir: managedSkillDir }],
              ...(extra?.managedSkillDigests ? { agentDigests: extra.managedSkillDigests } : {}),
            }),
        },
      );
      await handle.close();
    };

    try {
      await openOnce('heal-1');
      const [scopeDir] = fs.readdirSync(path.join(runsRoot, 'skill-cache'));
      const blobsDir = path.join(runsRoot, 'skill-cache', scopeDir!, 'blobs');
      for (const name of fs.readdirSync(blobsDir)) {
        if (name.startsWith('p-')) fs.writeFileSync(path.join(blobsDir, name), '{"corrupted":true}');
        if (name.startsWith('m-')) fs.rmSync(path.join(blobsDir, name));
      }

      await openOnce('heal-2');
      expect(openPayloads).toHaveLength(3);
      expect(openPayloads[1]!.acceptsCacheMiss).toBe(true);
      expect(openPayloads[2]!.acceptsCacheMiss).toBeUndefined();

      await openOnce('heal-3');
      expect(openPayloads).toHaveLength(4);
      expect(openPayloads[3]!.personal.files).toEqual([]);
      expect(openPayloads[3]!.personal.cachedBundles?.map((b) => b.key)).toEqual(['.agents/skills/alpha']);
      expect(openPayloads[3]!.personal.managedFiles).toBeUndefined();
      expect(openPayloads[3]!.personal.managedSkills?.[0]?.reuse).toBe(true);
    } finally {
      await host.dispose();
    }
  });

  it('keeps managed skill selection identical across cold and warm cache budgets and triggers cache miss on host over-budget hydration', async () => {
    const home = path.join(root, 'home-budget');
    const project = path.join(root, 'project-budget');
    const runsRoot = path.join(root, 'runs-budget');
    const skillADir = path.join(root, 'managed-budget', 'cindy-alpha');
    const skillBDir = path.join(root, 'managed-budget', 'cindy-beta');
    write(path.join(project, 'README.md'), 'hello');
    write(path.join(skillADir, 'SKILL.md'), 'alpha skill');
    write(path.join(skillBDir, 'SKILL.md'), 'beta skill');
    const chunk = Buffer.alloc(500 * 1024, 0x61);
    for (let i = 0; i < 20; i += 1) {
      fs.writeFileSync(path.join(skillADir, `a-${i}.bin`), chunk);
      fs.writeFileSync(path.join(skillBDir, `b-${i}.bin`), chunk);
    }

    const observedCommands: string[][] = [];
    const host = createRemoteAgentHost({
      checkHostedReserve: async () => 'ok' as const,
      runsRoot,
      isAgentAvailable: () => true,
      startHosted: async (input) => {
        const dirs = fs.readdirSync(path.join(input.shadowDir, '.agents/skills')).sort();
        observedCommands.push(dirs);
        return idleHandle(input);
      },
      isControllerAuthorized: () => true,
      captureOwner: () => 'owner',
      isOwnerCurrent: () => true,
      managedSkills: async () => [],
    });

    let openCount = 0;
    const inlinePayloads: Array<ReturnType<typeof decodeOpenPayload>> = [];
    const invoke = async (args: unknown[]) => {
      const request = args[0] as RemoteAgentRequest;
      if (request.op === 'open') {
        openCount += 1;
        if ('json' in request.payload) {
          inlinePayloads.push(decodeOpenPayload(request.payload.json));
        }
      }
      return host.handle('controller-budget', request);
    };

    const openOnce = async (sessionId: string) => {
      const handle = await startRemoteAgentSession(
        'codex',
        { sessionId, workingDir: project, model: 'gpt-5' },
        {
          ...baseStartDeps(project, home, invoke),
          collectPersonal: (kind, projectFiles, extra) =>
            collectPersonalConfig(kind, projectFiles, {
              env: {},
              home,
              managedSkills: [
                { command: 'cindy:alpha', dir: skillADir },
                { command: 'cindy:beta', dir: skillBDir },
              ],
              ...(extra?.managedSkillDigests ? { agentDigests: extra.managedSkillDigests } : {}),
            }),
        },
      );
      await handle.close();
    };

    try {
      await openOnce('budget-1');
      await openOnce('budget-2');
      expect(openCount).toBe(2);
      expect(observedCommands[0]).toEqual(observedCommands[1]);
      expect(observedCommands[0]?.some((name) => name.startsWith('cindy-alpha'))).toBe(true);
      expect(observedCommands[0]?.some((name) => name.startsWith('cindy-beta'))).toBe(false);
      expect(inlinePayloads).toHaveLength(1);
      expect(inlinePayloads[0]!.personal.managedSkills?.map((s) => s.command)).toEqual(['cindy:alpha']);
      expect(inlinePayloads[0]!.personal.managedSkills?.[0]?.reuse).toBe(true);
      expect(inlinePayloads[0]!.personal.managedFiles).toBeUndefined();

      const alphaMeta = inlinePayloads[0]!.personal.managedSkills![0]!;
      const betaCollected = await collectPersonalConfig('codex', [], {
        env: {},
        home,
        managedSkills: [{ command: 'cindy:beta', dir: skillBDir }],
        agentDigests: {},
      });
      const betaMeta = betaCollected.personal.managedSkills![0]!;
      const uploadId = randomUUID();
      const gz = gzipSync(Buffer.from(JSON.stringify({
        sessionId: 'budget-over-hydrate',
        virtualWorkspace: true,
        acceptsCacheMiss: true,
        options: { model: 'gpt-5' },
        workspace: { workingDir: project, extraDirs: [], writableDirs: [], platform: process.platform, shell: 'zsh', isGitRepo: false },
        projectFiles: [],
        ancestorFiles: [],
        personal: {
          files: [],
          managedSkills: [alphaMeta, betaMeta],
          managedFiles: betaCollected.personal.managedFiles,
        },
        mcpServers: [],
      })));
      await host.handle('controller-budget', { op: 'upload', uploadId, index: 0, data: gz.toString('base64') });
      await expect(host.handle('controller-budget', {
        op: 'open',
        runId: randomUUID(),
        agentKind: 'codex',
        payload: { uploadId, chunks: 1, bytes: gz.length },
      })).rejects.toThrow('REMOTE_AGENT_CACHE_MISS');
    } finally {
      await host.dispose();
    }
  });

  it('does not emit unhandledRejection when a queued cache write fails and is caught by the caller', async () => {
    const blockedRoot = path.join(root, 'not-a-dir');
    fs.writeFileSync(blockedRoot, 'block');
    const cache = createRemoteSkillCache(blockedRoot);
    const unhandled: unknown[] = [];
    const onUnhandled = (reason: unknown) => { unhandled.push(reason); };
    process.on('unhandledRejection', onUnhandled);
    try {
      let caught: unknown;
      await cache.store('scope-fail', 'controller-fail', {
        personalFiles: [{ path: '.agents/skills/alpha/SKILL.md', data: Buffer.from('x').toString('base64') }],
      }).catch((error) => { caught = error; });
      await new Promise<void>((resolve) => setImmediate(resolve));
      expect(caught).toBeDefined();
      expect(unhandled).toEqual([]);
    } finally {
      process.off('unhandledRejection', onUnhandled);
    }
  });

  it('preserves host-installed managed skill digests during cache-miss fallback so large cached skills are not dropped', async () => {
    const home = path.join(root, 'home-installed');
    const project = path.join(root, 'project-installed');
    const runsRoot = path.join(root, 'runs-installed');
    const installedDir = path.join(root, 'managed-installed', 'cindy-installed');
    const cachedOnlyDir = path.join(root, 'managed-installed', 'cindy-cached');
    write(path.join(project, 'README.md'), 'hello');
    write(path.join(installedDir, 'SKILL.md'), 'host installed skill');
    write(path.join(cachedOnlyDir, 'SKILL.md'), 'cached only skill');
    const chunk = Buffer.alloc(500 * 1024, 0x62);
    for (let i = 0; i < 20; i += 1) {
      fs.writeFileSync(path.join(installedDir, `i-${i}.bin`), chunk);
      fs.writeFileSync(path.join(cachedOnlyDir, `c-${i}.bin`), chunk);
    }

    const observed: string[][] = [];
    const host = createRemoteAgentHost({
      checkHostedReserve: async () => 'ok' as const,
      runsRoot,
      isAgentAvailable: () => true,
      startHosted: async (input) => {
        observed.push(fs.readdirSync(path.join(input.shadowDir, '.agents/skills')).sort());
        return idleHandle(input);
      },
      isControllerAuthorized: () => true,
      captureOwner: () => 'owner',
      isOwnerCurrent: () => true,
      managedSkills: async () => [{ command: 'cindy:installed', dir: installedDir }],
    });

    const openOnce = async (sessionId: string) => {
      const handle = await startRemoteAgentSession(
        'codex',
        { sessionId, workingDir: project, model: 'gpt-5' },
        {
          ...baseStartDeps(project, home, (args) => host.handle('controller-installed', args[0] as RemoteAgentRequest)),
          collectPersonal: (kind, projectFiles, extra) =>
            collectPersonalConfig(kind, projectFiles, {
              env: {},
              home,
              managedSkills: [
                { command: 'cindy:installed', dir: installedDir },
                { command: 'cindy:cached', dir: cachedOnlyDir },
              ],
              ...(extra?.managedSkillDigests ? { agentDigests: extra.managedSkillDigests } : {}),
            }),
        },
      );
      await handle.close();
    };

    try {
      await openOnce('installed-1');
      const [scopeDir] = fs.readdirSync(path.join(runsRoot, 'skill-cache'));
      const blobsDir = path.join(runsRoot, 'skill-cache', scopeDir!, 'blobs');
      for (const name of fs.readdirSync(blobsDir)) {
        if (name.startsWith('m-')) fs.rmSync(path.join(blobsDir, name));
      }

      await openOnce('installed-2');
      expect(observed[0]?.some((name) => name.startsWith('cindy-installed'))).toBe(true);
      expect(observed[0]?.some((name) => name.startsWith('cindy-cached'))).toBe(true);
      expect(observed[1]).toEqual(observed[0]);
    } finally {
      await host.dispose();
    }
  });
});
