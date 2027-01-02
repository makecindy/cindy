import { createHash, randomUUID } from 'node:crypto';
import { once } from 'node:events';
import fs from 'node:fs';
import fsp from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { pathToFileURL } from 'node:url';

import { LOCAL_AGENT_CLIENT, type AgentEvent, type AgentSessionHandle } from '@cindy/maker-core';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import WebSocket from 'ws';
import { providerShareGuestPeer } from '@cindy/device-link';
import { createProviderShareUsageStore } from '../../device-link/providerShareUsageStore';
import { readProjectQueryRules } from '../../hook-control/projectQueryRules';

import {
  collectAncestorInstructionFiles,
  collectAncestorMarkers,
  collectInstructionImports,
  collectPersonalConfig,
  collectProjectInstructionFiles,
} from '../controller/projectFiles';
import { managedAliasSources, shadowAliases, startRemoteAgentSession } from '../controller/startRemote';
import { mapExecServerParams, mapExecServerResult } from '../controller/execServerRelay';
import { RemoteAgentPoller, RemoteAgentRunClient } from '../controller/runClient';
import { createExecServerShortcut, EXEC_SERVER_NOT_FOUND_CODE } from '../host/execServerShortcut';
import { createRemoteAgentHost, mirrorSegments, type HostedStartInput } from '../host/runHost';
import { createProviderShareMemberPurger, hostedStartOptions } from '../host/service';
import { createWorkspaceLayoutStore } from '../host/workspaceLayout';
import { ExecutorWorkspace } from '../executor/workspace';
import { managedSkillDigest } from '../managedSkillDigest';
import { LEGACY_WORKSPACE_SEGMENTS, NAMED_WORKSPACE_LEVELS, namedWorkspaceSegments, twinWorkspaceDir } from '../workspaceNames';
import { MAX_ANCESTOR_LEVELS, MAX_MANAGED_SKILLS, decodeOpenPayload } from '../wire';

const RG = path.resolve(__dirname, '../../../../../ripgrep-bin', `${process.platform}-${process.arch}`, process.platform === 'win32' ? 'rg.exe' : 'rg');
const posixAgentPathToFileURL = (agentPath: string): string => new URL(`file://${agentPath}`).href;

let root: string;

beforeEach(() => {
  root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'cindy-ra-mirror-')));
});

afterEach(() => {
  fs.rmSync(root, { recursive: true, force: true });
});

function write(file: string, content: string): void {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, content);
}

function pathAtDepth(depth: number): string {
  let current = root;
  for (let index = 0; ; index += 1) {
    let probe = path.resolve(current);
    let levels = 0;
    for (;;) {
      const parent = path.dirname(probe);
      if (parent === probe) break;
      probe = parent;
      levels += 1;
    }
    if (levels >= depth) return current;
    current = path.join(current, `d${index}`);
  }
}

it('propagates strict standby cleanup failure without an owner usage-ledger entry', async () => {
  const controller = providerShareGuestPeer('s', 'm', 'G');
  const purgeControllers = vi.fn(async (match: (peer: string) => boolean, strict?: boolean) => {
    expect(match(controller)).toBe(true);
    expect(strict).toBe(true);
    throw new Error('standby history busy');
  });
  const purge = createProviderShareMemberPurger({ userDataDir: root,
    usage: createProviderShareUsageStore(path.join(root, 'usage.json')),
    current: { purgeControllers, activeControllers: () => [] }, ownerScope: () => 'owner',
    ownerDeviceId: () => 'M', isCurrent: () => true, hasAccess: () => false });
  await expect(purge(peer => peer === controller, true)).rejects.toThrow('standby history busy');
});

it.each([
  { change: 'owner', strict: true },
  { change: 'host', strict: false },
  { change: 'device', strict: true },
])('preserves the replacement guest index when the $change changes during member cleanup', async ({ change, strict }) => {
  const controller = providerShareGuestPeer('s', 'm', 'G');
  const runsRoot = path.join(root, 'remote-agent');
  const index = path.join(runsRoot, 'guest-sessions.json');
  const snapshot = (peer: string) => JSON.stringify({
    [createHash('sha256').update(peer).digest('hex').slice(0, 32)]: {
      controller: peer, hostSessionIds: [randomUUID()], nativeIds: [],
    },
  });
  write(index, snapshot(controller));
  const replacement = snapshot(providerShareGuestPeer('other', 'm', 'G'));
  let changed = false;
  const replace = () => {
    changed = true;
    write(index, replacement);
  };
  const current = createRemoteAgentHost({
    checkHostedReserve: async () => 'ok' as const,
    runsRoot, isAgentAvailable: () => true, startHosted: async input => idleHandle(input),
    isControllerAuthorized: () => false, captureOwner: () => 'owner', isOwnerCurrent: () => true,
    purgeHostedTranscripts: async () => { if (change !== 'device') replace(); },
  });
  const purge = createProviderShareMemberPurger({ userDataDir: root, current,
    usage: createProviderShareUsageStore(path.join(root, 'usage.json')),
    ownerScope: () => changed && change === 'owner' ? 'other' : 'owner',
    ownerDeviceId: () => changed && change === 'device' ? 'N' : 'M',
    isCurrent: () => !(changed && change === 'host'), hasAccess: () => false });
  const writeFile = fsp.writeFile.bind(fsp);
  const spy = vi.spyOn(fsp, 'writeFile').mockImplementation(async (target, ...args) => {
    await writeFile(target, ...args);
    if (change === 'device' && String(target).startsWith(index + '.')) replace();
  });
  try {
    await expect(purge(peer => peer === controller, strict)).rejects.toThrow('cleanup owner changed');
    expect(fs.readFileSync(index, 'utf8')).toBe(replacement);
  } finally {
    spy.mockRestore();
    await current.dispose();
  }
});

describe('reapproved member cleanup admission', () => {
  it('cannot fork an old native session after a reused member ID is admitted again', async () => {
    const ledger = path.join(root, 'usage.json');
    let usage = createProviderShareUsageStore(ledger);
    const controller = providerShareGuestPeer('s', 'm', 'G');
    const identity = { ownerScope: 'owner', ownerDeviceId: 'O', shareId: 's', memberId: 'm' };
    let joinedAt = 'g1';
    const snapshot = () => [{ shareId: 's', members: [{ memberId: 'm', joinedAt }] }];
    const forkHosted = vi.fn(async () => ({ newSdkSessionId: 'native-child', uuidMap: new Map() }));
    let releaseStart!: () => void;
    const startGate = new Promise<void>(resolve => { releaseStart = resolve; });
    let startEntered!: () => void;
    const starting = new Promise<void>(resolve => { startEntered = resolve; });
    const makeHost = () => createRemoteAgentHost({ checkHostedReserve: async () => 'ok' as const, 
      isAgentAvailable: () => true, startHosted: async (input) => {
        startEntered();
        await startGate;
        return idleHandle(input);
      }, forkHosted,
      isControllerAuthorized: () => usage.memberGenerationReady(identity, joinedAt), controllerTrust: () => 'guest',
      providerAccess: { resolve: async () => 'shared', isAllowed: () => true },
      bindGuestProviderRoute: async () => ({ routeToken: 'route-token', modelIds: ['claude-opus'], release() {} }),
      purgeHostedTranscripts: async () => undefined,
      captureOwner: () => 'owner', isOwnerCurrent: () => true, runsRoot: path.join(root, 'remote-agent'),
    });
    await usage.reconcileMemberGenerations('owner', 'O', snapshot());
    let current = makeHost();
    const fork = { op: 'fork', sourceSessionId: 'task-1', newSessionId: 'task-2', agentKind: 'claude-code',
      sourceSdkSessionId: 'sdk-1', model: 'claude-opus', upToMessageId: 'message-1' };
    const firstHost = current;
    const runId = randomUUID();
    const client = new RemoteAgentRunClient(runId,
      new RemoteAgentPoller(async args => firstHost.handle(controller, args[0])), {
        onEvent() {}, onState() {}, onWs() {}, onClosed() {},
        onRequest: async () => ({ type: 'callback', value: undefined }),
      }, randomUUID);
    try {
      const opened = client.open('claude-code', {
        sessionId: 'task-1', virtualWorkspace: true, options: { model: 'claude-opus' },
        workspace: { workingDir: '/guest/project', platform: 'darwin', shell: 'zsh' },
        projectFiles: [], ancestorFiles: [], personal: { files: [] }, mcpServers: [],
      });
      await starting;
      const index = path.join(root, 'remote-agent', 'guest-sessions.json');
      expect(fs.readFileSync(index, 'utf8')).not.toContain('sdk-1');
      releaseStart();
      await opened;
      expect(fs.readFileSync(index, 'utf8')).toContain('sdk-1');
      await expect(current.handle(controller, fork)).resolves.toMatchObject({ newSdkSessionId: 'native-child' });
      await client.close('close', 'navigation');
      current.dispose();
      usage = createProviderShareUsageStore(ledger);
      joinedAt = 'g2';
      await usage.reconcileMemberGenerations('owner', 'O', snapshot());
      current = makeHost();
      await expect(current.handle(controller, fork)).rejects.toThrow();
      const purge = createProviderShareMemberPurger({ userDataDir: root, usage, current,
        ownerScope: () => 'owner', ownerDeviceId: () => 'O', isCurrent: () => true,
        hasAccess: () => usage.memberGenerationReady(identity, joinedAt) });
      await purge(() => true);
      expect(usage.memberGenerationReady(identity, joinedAt)).toBe(true);
      await expect(current.handle(controller, fork)).rejects.toThrow('REMOTE_AGENT_INVALID');
      expect(forkHosted).toHaveBeenCalledTimes(1);
    } finally { releaseStart(); client.abandon('test-cleanup'); current.dispose(); }
  });

  it('waits for legacy relay forgets and preserves directory cleanup receipts after an index deletion failure', async () => {
    const ledger = path.join(root, 'usage.json');
    let usage = createProviderShareUsageStore(ledger);
    const controller = providerShareGuestPeer('s', 'm', 'G');
    const index = path.join(root, 'remote-agent', 'guest-sessions.json');
    const home = path.join(root, 'remote-agent', 'guest-homes', createHash('sha256').update(controller).digest('hex').slice(0, 16));
    const member = { ownerScope: 'owner', ownerDeviceId: 'O', shareId: 's', memberId: 'm' };
    const snapshot = (joinedAt: string) => [{ shareId: 's', members: [{ memberId: 'm', joinedAt }] }];
    await usage.reconcileMemberGenerations('owner', 'O', snapshot('g1'));
    write(index, JSON.stringify({ old: { controller, nativeIds: ['old-native'], hostSessionIds: ['old-task'], relayDevices: ['M'] } }));
    write(path.join(home, 'native-history'), 'private g1 data');
    usage = createProviderShareUsageStore(ledger);
    await usage.reconcileMemberGenerations('owner', 'O', snapshot('g2'));
    const purgeControllers = vi.fn(async (match: (peer: string) => boolean) => {
      expect(match(controller)).toBe(true);
      write(index, JSON.stringify({ old: { controller, nativeIds: [], forgetPending: ['M'] } }));
    });
    const makePurger = () => createProviderShareMemberPurger({ userDataDir: root, usage,
      current: { purgeControllers, activeControllers: () => [] }, ownerScope: () => 'owner', ownerDeviceId: () => 'O',
      isCurrent: () => true, hasAccess: () => usage.memberGenerationReady(member, 'g2') });
    await expect(makePurger()(() => true)).rejects.toThrow('legacy history cleanup is still pending');
    expect(usage.memberGenerationReady(member, 'g2')).toBe(false);
    expect(JSON.parse(fs.readFileSync(index, 'utf8')).old.forgetPending).toEqual(['M']);
    write(path.join(home, 'native-history'), 'failed legacy directory deletion');
    purgeControllers.mockImplementation(async () => { fs.rmSync(index); });
    const originalRm = fsp.rm.bind(fsp);
    const rm = vi.spyOn(fsp, 'rm').mockImplementation(async (target, options) => {
      if (path.resolve(String(target)) === path.resolve(home)) throw new Error('guest home busy');
      await originalRm(target, options);
    });
    await expect(makePurger()(() => true)).rejects.toThrow('guest home busy');
    rm.mockRestore();
    usage = createProviderShareUsageStore(ledger);
    expect(usage.listPendingMemberCleanup('owner', 'O')[0]?.cleanupScopes).toContainEqual({ controller });
    expect(usage.memberGenerationReady(member, 'g2')).toBe(false);
    purgeControllers.mockImplementation(async () => undefined);
    await makePurger()(() => true);
    expect(fs.existsSync(home)).toBe(false);
    expect(fs.existsSync(index)).toBe(false);
    expect(usage.memberGenerationReady(member, 'g2')).toBe(true);
    const purger = makePurger();
    purgeControllers.mockImplementation(async (match) => { expect(match(controller)).toBe(false); });
    await purger(() => true);
  });
});

describe('mirrorSegments', () => {
  it('keeps each path level and replaces names the other computer cannot store', () => {
    expect(mirrorSegments('/Users/me/my proj')).toEqual(['Users', 'me', 'my proj']);
    expect(mirrorSegments('C:\\Users\\me\\a<b>|c. ')).toEqual(['C', 'Users', 'me', 'a_b__c']);
    expect(mirrorSegments('/a/../b')).toEqual(['a', '_', 'b']);
    expect(mirrorSegments(`/${'x'.repeat(100)}`)).toEqual(['x'.repeat(64)]);
  });

  it('keeps only as many levels as ancestor instructions can use', () => {
    const deep = `/${Array.from({ length: 40 }, (_, index) => `d${index}`).join('/')}`;
    const segments = mirrorSegments(deep);
    expect(segments).toHaveLength(MAX_ANCESTOR_LEVELS + 1);
    expect(segments.at(-1)).toBe('d39');
  });
});

describe('shadowAliases', () => {
  it('maps the shadow, each mirrored ancestor and personal directories back to this computer', () => {
    expect(shadowAliases(
      { shadowDir: '/runs/fs/Users/me/proj', mirrorRoot: '/runs/fs' },
      '/Users/me/proj',
      [{ relative: '.claude/skills/s1', local: '/Users/me/.claude/skills/s1' }],
    )).toEqual([
      { from: '/runs/fs/Users/me/proj/.claude/skills/s1', to: '/Users/me/.claude/skills/s1' },
      { from: '/runs/fs/Users/me/proj', to: '/Users/me/proj' },
      { from: '/runs/fs/Users/me', to: '/Users/me' },
      { from: '/runs/fs/Users', to: '/Users' },
    ]);
  });

  it.each(['/runs', 'C:\\runs'])('reads inherited fork paths from %s in the original project without granting parent access', (runs) => {
    const native = runs.startsWith('C:') ? path.win32 : path.posix;
    const project = path.join(root, 'project');
    write(path.join(project, 'src', 'index.ts'), 'original file');
    const mirrorRoot = native.join(runs, 'child', 'fs');
    const previousMirrorRoots = ['source', 'parent'].map((id) => native.join(runs, id, 'fs'));
    const suffix = native.join('workspace', ...Array.from({ length: MAX_ANCESTOR_LEVELS }, () => 'p'));
    const shadowDir = native.join(mirrorRoot, suffix);
    const workspace = new ExecutorWorkspace({ workingDir: project });
    workspace.setAliases(shadowAliases({ shadowDir, mirrorRoot, virtualWorkspace: true, previousMirrorRoots }, project, []));
    workspace.setVirtualRoot(mirrorRoot);
    for (const previous of previousMirrorRoots) {
      const resolved = workspace.resolve(native.join(previous, suffix, 'src', 'index.ts'));
      expect(workspace.contains(resolved)).toBe(true);
      expect(fs.readFileSync(resolved, 'utf8')).toBe('original file');
      expect(workspace.contains(workspace.resolve(native.join(previous, suffix, '..', 'outside.txt')))).toBe(false);
    }
    expect(workspace.resolve(workspace.toAgentPath(path.join(project, 'src', 'index.ts')))).toBe(path.join(project, 'src', 'index.ts'));
  });

  it.each(['/runs', 'C:\\runs'])('reads history from both directory layouts whichever one %s uses now', async (runs) => {
    const native = runs.startsWith('C:') ? path.win32 : path.posix;
    const project = path.join(root, 'team', 'project');
    const skill = path.join(root, 'skills', 's1');
    write(path.join(project, 'src', 'index.ts'), 'original file');
    write(path.join(root, 'team', 'shared.md'), 'team file');
    write(path.join(skill, 'SKILL.md'), 'skill file');
    const controllerKey = '0123456789abcdef';
    const roots = ['task-child', 'task-other'].map((id) => native.join(runs, 'workspaces', controllerKey, id, 'fs'));
    const legacy = (mirrorRoot: string) => native.join(mirrorRoot, 'workspace', ...LEGACY_WORKSPACE_SEGMENTS);
    const named = (mirrorRoot: string) => native.join(mirrorRoot, 'workspace', ...namedWorkspaceSegments(controllerKey));
    const open = (...connections: string[]) => {
      const workspace = new ExecutorWorkspace({ workingDir: project });
      for (const shadowDir of connections) {
        workspace.addAliases(shadowAliases({ shadowDir, mirrorRoot: roots[0], virtualWorkspace: true, previousMirrorRoots: [roots[1]] },
          project, [{ relative: '.claude/skills/s1', local: skill }]));
        workspace.setVirtualRoot(roots[0], [roots[1]]);
      }
      return { workspace, current: connections.at(-1)! };
    };
    const [p, n] = [legacy(roots[0]), named(roots[0])];
    const layouts = [open(p), open(n), open(n, p), open(p, n), open(n, p, n)];
    for (const { workspace } of layouts) {
      for (const dir of roots.flatMap((mirrorRoot) => [legacy(mirrorRoot), named(mirrorRoot)])) {
        const read = (...parts: string[]) => fs.readFileSync(workspace.resolve(native.join(dir, ...parts)), 'utf8');
        expect(read('src', 'index.ts')).toBe('original file');
        expect(read('..', 'shared.md')).toBe('team file');
        expect(read('.claude', 'skills', 's1', 'SKILL.md')).toBe('skill file');
        expect(workspace.contains(workspace.resolve(native.join(dir, '..', 'shared.md')))).toBe(false);
      }
    }
    const slashed = (value: string) => value.replaceAll('\\', '/');
    for (const { workspace, current } of layouts) {
      const projection = await workspace.prepareAgentProjection();
      const expected: Array<[string, string]> = [
        [path.join(project, 'src', 'index.ts'), native.join(current, 'src', 'index.ts')],
        [path.join(root, 'team', 'shared.md'), native.join(current, '..', 'shared.md')],
        [path.join(skill, 'SKILL.md'), native.join(current, '.claude', 'skills', 's1', 'SKILL.md')],
      ];
      for (const [local, remote] of expected) {
        for (const view of [workspace, projection]) {
          expect(slashed(view.toAgentPath(local))).toBe(slashed(remote));
          expect(slashed(view.mapTextForAgent(`see ${local} now`))).toBe(`see ${slashed(remote)} now`);
        }
      }
      expect(workspace.virtualizeDirs([project]).map(slashed)).toEqual([slashed(current)]);
    }
  });

  it.each(['/runs', 'C:\\runs'])('never maps the shared workspace container for projects deeper than the shorter layout from %s', (runs) => {
    const native = runs.startsWith('C:') ? path.win32 : path.posix;
    const project = pathAtDepth(16);
    write(path.join(project, 'probe.txt'), 'deep probe');
    const controllerKey = createHash('sha256').update('deep-task-controller').digest('hex').slice(0, 16);
    const mirrorRoot = native.join(runs, 'workspaces', controllerKey, 'deep-task', 'fs');
    const legacy = native.join(mirrorRoot, 'workspace', ...LEGACY_WORKSPACE_SEGMENTS);
    const named = native.join(mirrorRoot, 'workspace', ...namedWorkspaceSegments(controllerKey));
    for (const shadowDir of [legacy, named]) {
      const workspace = new ExecutorWorkspace({ workingDir: project });
      workspace.setAliases(shadowAliases({ shadowDir, mirrorRoot, virtualWorkspace: true }, project, []));
      workspace.setVirtualRoot(mirrorRoot);
      expect(fs.readFileSync(workspace.resolve(native.join(shadowDir, 'probe.txt')), 'utf8')).toBe('deep probe');
      const sibling = native.join(mirrorRoot, 'workspace', 'another-task', 'other.txt');
      expect(workspace.localPathFromAgent(sibling)).toBeNull();
      expect(() => workspace.resolve(sibling)).toThrow(/does not map to a directory/);
    }
  });

  it('only maps the shadow itself when the other computer did not mirror the path', () => {
    expect(shadowAliases({ shadowDir: '/runs/shadow' }, '/Users/me/proj', [])).toEqual([
      { from: '/runs/shadow', to: '/Users/me/proj' },
    ]);
    expect(shadowAliases({ shadowDir: '' }, '/Users/me/proj', [])).toEqual([]);
  });

  it('accepts a Windows shadow path from the other computer', () => {
    const aliases = shadowAliases(
      { shadowDir: 'C:\\runs\\fs\\Users\\me\\proj', mirrorRoot: 'C:\\runs\\fs' },
      '/Users/me/proj',
      [],
    );
    expect(aliases.map((alias) => alias.to)).toEqual(['/Users/me/proj', '/Users/me', '/Users']);
    expect(aliases.at(-1)?.from).toBe('C:/runs/fs/Users');
  });

  it('never aliases filesystem roots as virtual ancestors even for depth-1 workspaces', () => {
    const mirrorRoot = '/Users/host/Library/Application Support/Cindy/remote-agent/workspaces/c/s/fs';
    const suffix = ['workspace', ...Array.from({ length: MAX_ANCESTOR_LEVELS }, () => 'p')].join('/');
    const shadowDir = `${mirrorRoot}/${suffix}`;
    const winDepth1 = shadowAliases({ shadowDir, mirrorRoot, virtualWorkspace: true }, 'C:\\dst-guide-tool', []);
    expect(winDepth1.some((alias) => /^[A-Za-z]:[\\/]?$/.test(alias.to))).toBe(false);
    expect(winDepth1).toContainEqual({ from: shadowDir, to: 'C:\\dst-guide-tool' });

    const winDepth2 = shadowAliases({ shadowDir, mirrorRoot, virtualWorkspace: true }, 'C:\\Projects\\dst-guide-tool', []);
    expect(winDepth2.some((alias) => /^[A-Za-z]:[\\/]?$/.test(alias.to))).toBe(false);
    expect(winDepth2).toContainEqual({ from: path.posix.dirname(shadowDir), to: 'C:\\Projects' });

    const posixDepth1 = shadowAliases({ shadowDir, mirrorRoot, virtualWorkspace: true }, '/dst-guide-tool', []);
    expect(posixDepth1.some((alias) => alias.to === '/')).toBe(false);

    const uncDepth1 = shadowAliases({ shadowDir, mirrorRoot, virtualWorkspace: true }, '\\\\server\\share\\proj', []);
    expect(uncDepth1.some((alias) => /^\\\\server\\share\\?$/i.test(alias.to))).toBe(false);
  });

  it('projects home and tmp paths through mirrorRoot/home and mirrorRoot/tmp instead of deep ancestor segments', () => {
    const mirrorRoot = '/runs/workspaces/0123456789abcdef/task-1/fs';
    const previousMirrorRoot = '/runs/old/fs';
    const shadowDir = path.posix.join(mirrorRoot, 'workspace', ...LEGACY_WORKSPACE_SEGMENTS);
    const home = os.homedir();
    const project = path.join(home, 'work', 'repo-a', 'worktree-b');
    const skillPath = path.join(home, 'Library', 'Application Support', 'Cindy', 'skills', 'pr', 'SKILL.md');
    const workspace = new ExecutorWorkspace({ workingDir: project });
    workspace.setAliases(shadowAliases({
      shadowDir,
      mirrorRoot,
      previousMirrorRoots: [previousMirrorRoot],
      virtualWorkspace: true,
    }, project, []));
    workspace.setVirtualRoot(mirrorRoot, [previousMirrorRoot]);

    const expectedHomeSkill = path.posix.join(mirrorRoot, 'home', 'Library', 'Application Support', 'Cindy', 'skills', 'pr', 'SKILL.md');
    const skillTextPath = skillPath.replace(/\\/g, '/');
    expect(workspace.toAgentPath(skillPath)).toBe(expectedHomeSkill);
    expect(workspace.mapTextForAgent(`Read ${skillTextPath}`)).toBe(`Read ${expectedHomeSkill}`);
    expect(workspace.localPathFromAgent(expectedHomeSkill)).toBe(skillPath);

    const legacyAncestorSkill = path.posix.join(
      mirrorRoot,
      'workspace',
      ...LEGACY_WORKSPACE_SEGMENTS.slice(0, -3),
      'Library',
      'Application Support',
      'Cindy',
      'skills',
      'pr',
      'SKILL.md',
    );
    expect(workspace.localPathFromAgent(legacyAncestorSkill)).toBe(skillPath);
    expect(workspace.toAgentPath(path.join(project, 'src', 'app.ts'))).toBe(path.posix.join(shadowDir, 'src', 'app.ts'));
    expect(workspace.toAgentPath(path.join(os.tmpdir(), 'probe.log'))).toBe(path.posix.join(mirrorRoot, 'tmp', 'probe.log'));

    const homeWorkspace = new ExecutorWorkspace({ workingDir: home });
    homeWorkspace.setAliases(shadowAliases({ shadowDir, mirrorRoot, virtualWorkspace: true }, home, []));
    homeWorkspace.setVirtualRoot(mirrorRoot);
    expect(homeWorkspace.toAgentPath(skillPath)).toBe(expectedHomeSkill);
    expect(homeWorkspace.localPathFromAgent(expectedHomeSkill)).toBe(skillPath);
  });

  it('keeps symlinked tmp paths out of managed skill overlays when tmpdir is the workspace', () => {
    const mirrorRoot = '/runs/workspaces/0123456789abcdef/task-1/fs';
    const shadowDir = path.posix.join(mirrorRoot, 'workspace', ...LEGACY_WORKSPACE_SEGMENTS);
    const tmpLink = path.join(root, 'tmp-link');
    const managedSkill = path.join(root, 'managed-skills', 'foo');
    linkDir(root, tmpLink);
    write(path.join(root, 'probe.log'), 'probe');
    fs.mkdirSync(managedSkill, { recursive: true });
    const tmpdir = vi.spyOn(os, 'tmpdir').mockReturnValue(tmpLink);
    try {
      const workspace = new ExecutorWorkspace({ workingDir: root });
      workspace.setAliases(shadowAliases(
        { shadowDir, mirrorRoot, virtualWorkspace: true },
        root,
        [{ relative: '.claude/skills/foo', local: managedSkill, managed: true }],
      ));
      workspace.setVirtualRoot(mirrorRoot);

      const expected = path.posix.join(mirrorRoot, 'tmp', 'probe.log');
      expect(workspace.toAgentPath(path.join(tmpLink, 'probe.log'))).toBe(expected);
      expect(workspace.mapTextForAgent(`Read ${path.join(tmpLink, 'probe.log')}`)).toBe(`Read ${expected}`);
      expect(workspace.localPathFromAgent(expected)).toBe(path.join(root, 'probe.log'));
      const requested = path.join(tmpLink, '.claude', 'skills', 'foo', 'new.txt');
      const projected = path.posix.join(mirrorRoot, 'tmp', '.claude', 'skills', 'foo', 'new.txt');
      expect(workspace.mapTextForAgent(`Write ${requested}`)).toBe(`Write ${projected}`);
      expect(workspace.resolve(projected)).toBe(path.join(root, '.claude', 'skills', 'foo', 'new.txt'));
    } finally {
      tmpdir.mockRestore();
    }
  });

  it('keeps symlinked home paths out of managed skill overlays when home is the workspace', () => {
    const mirrorRoot = '/runs/workspaces/0123456789abcdef/task-1/fs';
    const shadowDir = path.posix.join(mirrorRoot, 'workspace', ...LEGACY_WORKSPACE_SEGMENTS);
    const home = path.join(root, 'real-home');
    const homeLink = path.join(root, 'home-link');
    const managedSkill = path.join(root, 'managed-skills', 'foo');
    fs.mkdirSync(home, { recursive: true });
    fs.mkdirSync(managedSkill, { recursive: true });
    linkDir(home, homeLink);
    const homedir = vi.spyOn(os, 'homedir').mockReturnValue(homeLink);
    try {
      const workspace = new ExecutorWorkspace({ workingDir: home });
      workspace.setAliases(shadowAliases(
        { shadowDir, mirrorRoot, virtualWorkspace: true },
        home,
        [{ relative: '.claude/skills/foo', local: managedSkill, managed: true }],
      ));
      workspace.setVirtualRoot(mirrorRoot);

      const expected = path.posix.join(mirrorRoot, 'home', '.claude', 'skills', 'foo', 'new.txt');
      for (const spelling of [homeLink, home]) {
        const requested = path.join(spelling, '.claude', 'skills', 'foo', 'new.txt');
        expect(workspace.mapTextForAgent(`Write ${requested}`)).toBe(`Write ${expected}`);
      }
      expect(workspace.resolve(expected)).toBe(path.join(home, '.claude', 'skills', 'foo', 'new.txt'));
    } finally {
      homedir.mockRestore();
    }
  });

  it.each(['home', 'tmp'] as const)('preserves historical %s roots when reopening a native task', async name => {
    const physical = path.join(root, 'physical');
    const entry = path.join(root, 'link');
    const project = path.join(root, 'outside');
    fs.mkdirSync(physical, { recursive: true });
    fs.mkdirSync(project, { recursive: true });
    linkDir(physical, entry);
    const dedicated = vi.spyOn(os, name === 'home' ? 'homedir' : 'tmpdir').mockReturnValue(entry);
    const mirrorRoot = '/runs/workspaces/0123456789abcdef/task-1/fs';
    const previous = '/runs/workspaces/0123456789abcdef/parent/fs';
    const shadowDir = path.posix.join(mirrorRoot, 'workspace', ...LEGACY_WORKSPACE_SEGMENTS);
    try {
      const legacy = new ExecutorWorkspace({ workingDir: project });
      legacy.setAliases([{ from: path.posix.join(mirrorRoot, name), to: entry }]);
      legacy.setVirtualRoot(mirrorRoot);
      const saved = legacy.mapTextForAgent(entry, 'path');
      expect(saved).toBe(path.posix.join(mirrorRoot, name));

      const resumed = new ExecutorWorkspace({ workingDir: project });
      const aliases = shadowAliases({ shadowDir, mirrorRoot, virtualWorkspace: true, previousMirrorRoots: [previous] }, project, []);
      resumed.setAliases(aliases);
      resumed.setVirtualRoot(mirrorRoot, [previous]);
      for (const reconnect of [false, true]) {
        if (reconnect) resumed.addAliases(aliases, new Set());
        for (const historical of [saved, path.posix.join(previous, name)]) {
          for (const suffix of ['', '/', '///']) {
            expect(mapExecServerParams({ path: posixAgentPathToFileURL(historical + suffix) }, resumed, 'fs/remove'))
              .toEqual({ path: pathToFileURL(entry).href });
          }
        }
      }
      expect(resumed.resolve(resumed.toAgentPath(physical))).toBe(physical);
    } finally {
      dedicated.mockRestore();
    }
  });

  it.each(['home', 'tmp'] as const)('reads children of canonicalized %s roots after reconnect', async name => {
    const physical = path.join(root, 'physical');
    const entry = path.join(root, 'link');
    const project = path.join(root, 'project');
    write(path.join(physical, 'probe.txt'), 'sample');
    linkDir(physical, entry);
    const dedicated = vi.spyOn(os, name === 'home' ? 'homedir' : 'tmpdir').mockReturnValue(entry);
    const mirrorRoot = '/runs/workspaces/0123456789abcdef/task-1/fs';
    const shadowDir = path.posix.join(mirrorRoot, 'workspace', ...LEGACY_WORKSPACE_SEGMENTS);
    try {
      const workspace = new ExecutorWorkspace({ workingDir: project });
      const aliases = shadowAliases({ shadowDir, mirrorRoot, virtualWorkspace: true }, project, []);
      workspace.setAliases(aliases);
      workspace.setVirtualRoot(mirrorRoot);
      const canonical = await mapExecServerResult({ path: pathToFileURL(physical).href }, workspace, 'fs/canonicalize');
      const projected = posixAgentPathToFileURL(path.posix.join(mirrorRoot, 'additional', `${name}-real`));
      expect(canonical).toEqual({ path: projected });
      workspace.addAliases(aliases, new Set());
      expect(mapExecServerParams({ path: projected + '/probe.txt' }, workspace, 'fs/readFile'))
        .toEqual({ path: pathToFileURL(path.join(physical, 'probe.txt')).href });
      expect(workspace.toAgentPath(path.join(physical, 'probe.txt'))).toBe(path.posix.join(mirrorRoot, name, 'probe.txt'));
    } finally {
      dedicated.mockRestore();
    }
  });

  it('round-trips a final home symlink entry separately from its target through outbound projection', async () => {
    const mirrorRoot = '/runs/workspaces/0123456789abcdef/task-1/fs';
    const shadowDir = path.posix.join(mirrorRoot, 'workspace', ...LEGACY_WORKSPACE_SEGMENTS);
    const home = path.join(root, 'real-home');
    const homeLink = path.join(root, 'home-link');
    const project = path.join(home, 'project');
    fs.mkdirSync(project, { recursive: true });
    linkDir(home, homeLink);
    const homedir = vi.spyOn(os, 'homedir').mockReturnValue(homeLink);
    try {
      const workspace = new ExecutorWorkspace({ workingDir: project });
      workspace.setAliases(shadowAliases({ shadowDir, mirrorRoot, virtualWorkspace: true }, project, []));
      workspace.setVirtualRoot(mirrorRoot);

      const homeEntry = path.posix.join(mirrorRoot, 'additional', 'home-entry');
      const shortHome = path.posix.join(mirrorRoot, 'home');
      for (const suffix of ['/', '///']) {
        const projected = workspace.mapTextForAgent(homeLink + suffix, 'path');
        expect(projected).toBe(homeEntry + suffix);
        expect(workspace.mapTextForAgent(`Remove ${homeLink}${suffix}`)).toBe(`Remove ${projected}`);
        expect(mapExecServerParams({ path: posixAgentPathToFileURL(projected) }, workspace, 'fs/remove'))
          .toEqual({ path: pathToFileURL(homeLink).href });
      }
      expect(workspace.toAgentPath(homeLink)).toBe(homeEntry);
      expect(workspace.mapTextForAgent(`Remove ${homeLink}`)).toBe(`Remove ${homeEntry}`);
      expect(workspace.toAgentPath(path.join(homeLink, 'project'))).toBe(path.posix.join(shortHome, 'project'));
      const physicalHome = path.posix.join(mirrorRoot, 'additional', 'home-real');
      expect(workspace.toAgentPath(home)).toBe(physicalHome);
      expect(workspace.resolve(homeEntry)).toBe(homeLink);
      expect(mapExecServerParams({ path: posixAgentPathToFileURL(homeEntry) }, workspace, 'fs/remove'))
        .toEqual({ path: pathToFileURL(homeLink).href });
      expect(mapExecServerParams({ path: posixAgentPathToFileURL(path.posix.join(homeEntry, 'probe.log')) }, workspace, 'fs/readFile'))
        .toEqual({ path: pathToFileURL(path.join(homeLink, 'probe.log')).href });
      expect(workspace.resolve(path.posix.join(homeEntry, 'probe.log'))).toBe(path.join(homeLink, 'probe.log'));
      const projection = await workspace.prepareAgentProjection();
      expect(projection.toAgentPath(homeLink)).toBe(homeEntry);
      expect(projection.toAgentPath(home)).toBe(physicalHome);
      expect(projection.mapTextForAgent(`Remove ${homeLink}`)).toBe(`Remove ${homeEntry}`);
      expect(mapExecServerParams({ path: posixAgentPathToFileURL(projection.toAgentPath(home)) }, workspace, 'fs/remove'))
        .toEqual({ path: pathToFileURL(home).href });
      expect(fs.lstatSync(homeLink).isSymbolicLink()).toBe(true);
    } finally {
      homedir.mockRestore();
    }
  });

  it.each(['home', 'tmp'] as const)('keeps distinct %s workspace entries separate from the physical root', async name => {
    const physical = path.join(root, 'physical');
    const ancestor = path.join(root, 'workspace-link');
    const other = path.join(root, 'other-link');
    const project = path.join(ancestor, 'project');
    fs.mkdirSync(path.join(physical, 'project'), { recursive: true });
    linkDir(physical, ancestor);
    linkDir(physical, other);
    const dedicated = vi.spyOn(os, name === 'home' ? 'homedir' : 'tmpdir');
    const mirrorRoot = '/runs/workspaces/0123456789abcdef/task-1/fs';
    const shadowDir = path.posix.join(mirrorRoot, 'workspace', ...LEGACY_WORKSPACE_SEGMENTS);
    try {
      for (const target of [physical, ancestor, other]) {
        dedicated.mockReturnValue(target);
        const workspace = new ExecutorWorkspace({ workingDir: project });
        workspace.setAliases(shadowAliases({ shadowDir, mirrorRoot, virtualWorkspace: true }, project, []));
        workspace.setVirtualRoot(mirrorRoot);
        const projection = await workspace.prepareAgentProjection();
        for (const entry of new Set([ancestor, physical, target])) {
          const projected = workspace.toAgentPath(entry);
          expect(projection.mapTextForAgent(`Remove ${entry}`)).toBe(`Remove ${projected}`);
          expect(mapExecServerParams({ path: posixAgentPathToFileURL(projected) }, workspace, 'fs/remove'))
            .toEqual({ path: pathToFileURL(entry).href });
        }
        expect(workspace.toAgentPath(physical)).toBe(target === physical
          ? path.posix.join(mirrorRoot, name) : path.posix.join(mirrorRoot, 'additional', `${name}-real`));
        expect(workspace.toAgentPath(path.join(ancestor, 'shared'))).toBe(path.posix.join(mirrorRoot, name, 'shared'));
      }
    } finally {
      dedicated.mockRestore();
    }
  });

  it('forwards native lookup shortcuts for the exact home and tmp entry roots', () => {
    const mirrorRoot = path.join(root, 'mirror');
    const mappedRoot = path.join(mirrorRoot, 'workspace', 'p', 'mapped');
    const shortcut = createExecServerShortcut({ mirrorRoot, mappedRoot });
    for (const name of ['home-entry', 'tmp-entry']) {
      for (const method of ['fs/getMetadata', 'fs/canonicalize', 'fs/readFile', 'fs/readDirectory']) {
        const request = JSON.stringify({
          id: 10,
          method,
          params: { path: pathToFileURL(path.join(mirrorRoot, 'additional', name)).href },
        });
        expect(shortcut(request)).toBeNull();
      }
    }
  });

  it('preserves both short-root projection and working-directory spelling when the workspace is below a symlinked tmpdir', () => {
    const mirrorRoot = '/runs/workspaces/0123456789abcdef/task-1/fs';
    const shadowDir = path.posix.join(mirrorRoot, 'workspace', ...LEGACY_WORKSPACE_SEGMENTS);
    const tmpLink = path.join(root, 'tmp-link');
    const project = path.join(root, 'project');
    linkDir(root, tmpLink);
    write(path.join(project, 'probe.log'), 'probe');
    write(path.join(root, 'shared.log'), 'shared');
    const tmpdir = vi.spyOn(os, 'tmpdir');
    try {
      tmpdir.mockReturnValue(root);
      const symlinkWorkspace = new ExecutorWorkspace({ workingDir: path.join(tmpLink, 'project') });
      symlinkWorkspace.setAliases(shadowAliases({ shadowDir, mirrorRoot, virtualWorkspace: true }, path.join(tmpLink, 'project'), []));
      symlinkWorkspace.setVirtualRoot(mirrorRoot);
      const shortShared = path.posix.join(mirrorRoot, 'tmp', 'shared.log');
      expect(symlinkWorkspace.toAgentPath(path.join(tmpLink, 'shared.log'))).toBe(shortShared);
      expect(symlinkWorkspace.mapTextForAgent(`Read ${path.join(tmpLink, 'shared.log')}`)).toBe(`Read ${shortShared}`);
      expect(symlinkWorkspace.localPathFromAgent(path.posix.join(mirrorRoot, 'tmp', 'project', 'probe.log')))
        .toBe(path.join(tmpLink, 'project', 'probe.log'));

      tmpdir.mockReturnValue(tmpLink);
      const canonicalWorkspace = new ExecutorWorkspace({ workingDir: project });
      canonicalWorkspace.setAliases(shadowAliases({ shadowDir, mirrorRoot, virtualWorkspace: true }, project, []));
      canonicalWorkspace.setVirtualRoot(mirrorRoot);
      expect(canonicalWorkspace.toAgentPath(path.join(root, 'shared.log'))).toBe(shortShared);
      expect(canonicalWorkspace.localPathFromAgent(shortShared)).toBe(path.join(root, 'shared.log'));
      expect(canonicalWorkspace.localPathFromAgent(path.posix.join(mirrorRoot, 'tmp', 'project', 'probe.log')))
        .toBe(path.join(root, 'project', 'probe.log'));
    } finally {
      tmpdir.mockRestore();
    }
  });
});

describe('collectAncestorInstructionFiles', () => {
  it('reads instruction files from parent directories with their level', async () => {
    const project = path.join(root, 'a', 'b', 'proj');
    fs.mkdirSync(project, { recursive: true });
    write(path.join(root, 'a', 'b', 'CLAUDE.md'), 'parent');
    write(path.join(root, 'a', 'AGENTS.md'), 'grandparent');
    write(path.join(root, 'a', 'b', 'notes.md'), 'not an instruction file');
    write(path.join(project, 'CLAUDE.md'), 'project itself is synced separately');
    const files = await collectAncestorInstructionFiles(project);
    const decoded = files.map((file) => ({ up: file.up, name: file.name, text: Buffer.from(file.data, 'base64').toString() }));
    expect(decoded).toContainEqual({ up: 1, name: 'CLAUDE.md', text: 'parent' });
    expect(decoded).toContainEqual({ up: 2, name: 'AGENTS.md', text: 'grandparent' });
    expect(decoded.some((file) => file.text.includes('not an instruction') || file.text.includes('project itself'))).toBe(false);
  });
});

function linkDir(target: string, link: string): void {
  fs.mkdirSync(path.dirname(link), { recursive: true });
  fs.symlinkSync(target, link, process.platform === 'win32' ? 'junction' : 'dir');
}

function linkFile(target: string, link: string): boolean {
  try {
    fs.symlinkSync(target, link, 'file');
    return true;
  } catch (error) {
    if (['EPERM', 'EACCES', 'ENOTSUP'].includes((error as NodeJS.ErrnoException).code ?? '')) return false;
    throw error;
  }
}

function decode(files: Array<{ path: string; data: string }>): Record<string, string> {
  return Object.fromEntries(files.map((file) => [file.path, Buffer.from(file.data, 'base64').toString()]));
}

describe('collectProjectInstructionFiles', () => {
  it('follows directory links and syncs only Skill entry files and metadata at startup', async () => {
    const project = path.join(root, 'proj');
    const shared = path.join(root, 'shared-skills', 'deploy');
    write(path.join(project, 'CLAUDE.md'), 'real rules');
    write(path.join(shared, 'SKILL.md'), 'deploy skill');
    write(path.join(shared, 'agents', 'openai.yaml'), 'display_name: Deploy\n');
    write(path.join(shared, 'scripts', 'run.sh'), 'echo deploy');
    write(path.join(shared, 'scripts', '__pycache__', 'run.cpython-312.pyc'), 'pyc');
    linkDir(shared, path.join(project, '.claude', 'skills', 'deploy'));
    expect(decode(await collectProjectInstructionFiles(project))).toEqual({
      'CLAUDE.md': 'real rules',
      '.claude/skills/deploy/SKILL.md': 'deploy skill',
      '.claude/skills/deploy/agents/openai.yaml': 'display_name: Deploy\n',
    });
  });

  it('follows file links when the filesystem supports creating them', async (context) => {
    const project = path.join(root, 'proj');
    write(path.join(project, 'AGENTS.md'), 'shared rules');
    if (!linkFile(path.join(project, 'AGENTS.md'), path.join(project, 'CLAUDE.md'))) {
      context.skip();
      return;
    }
    expect(decode(await collectProjectInstructionFiles(project))).toEqual({
      'CLAUDE.md': 'shared rules',
      'AGENTS.md': 'shared rules',
    });
  });

  it('stops at a link back to its own parent and keeps a folder that two links share', async () => {
    const project = path.join(root, 'proj');
    const skills = path.join(project, '.claude', 'skills');
    write(path.join(skills, 'a', 'SKILL.md'), 'a');
    linkDir(skills, path.join(skills, 'loop'));
    write(path.join(root, 'common', 'SKILL.md'), 'common');
    linkDir(path.join(root, 'common'), path.join(skills, 'one'));
    linkDir(path.join(root, 'common'), path.join(skills, 'two'));
    expect(decode(await collectProjectInstructionFiles(project))).toEqual({
      '.claude/skills/a/SKILL.md': 'a',
      '.claude/skills/one/SKILL.md': 'common',
      '.claude/skills/two/SKILL.md': 'common',
    });
  });

  it('leaves credential files for later on a shared provider, judging links by their real target', async () => {
    const project = path.join(root, 'proj');
    write(path.join(project, 'CLAUDE.md'), 'rules');
    write(path.join(project, '.claude', 'skills', 'deploy', 'SKILL.md'), 'deploy');
    write(path.join(project, '.claude', 'skills', 'deploy', '.env'), 'TOKEN=1');
    write(path.join(project, '.claude', 'settings.json'), JSON.stringify({ permissions: { allow: ['Bash(ls)'] } }));
    write(path.join(root, 'outside', '.aws', 'SKILL.md'), 'aws secret');
    linkDir(path.join(root, 'outside', '.aws'), path.join(project, '.claude', 'skills', 'cloud'));
    const own = decode(await collectProjectInstructionFiles(project));
    expect(own['.claude/skills/deploy/.env']).toBeUndefined();
    expect(own['.claude/skills/cloud/SKILL.md']).toBe('aws secret');
    const shared = decode(await collectProjectInstructionFiles(project, { skipCredentials: true }));
    expect(Object.keys(shared).sort()).toEqual(['.claude/settings.json', '.claude/skills/deploy/SKILL.md', 'CLAUDE.md']);
  });
});

describe('what gets synced', () => {
  it('includes project rules, .claude/CLAUDE.md and Codex project skills', async () => {
    const project = path.join(root, 'proj');
    write(path.join(project, '.claude', 'CLAUDE.md'), 'project memory');
    write(path.join(project, '.claude', 'rules', 'style.md'), 'style rule');
    write(path.join(project, '.claude', 'rules', 'frontend', 'react.md'), 'react rule');
    write(path.join(project, '.codex', 'skills', 'ship', 'SKILL.md'), 'ship');
    write(path.join(project, '.codex', 'config.toml'), 'model = "x"');
    expect(decode(await collectProjectInstructionFiles(project))).toEqual({
      '.claude/CLAUDE.md': 'project memory',
      '.claude/rules/style.md': 'style rule',
      '.claude/rules/frontend/react.md': 'react rule',
      '.codex/skills/ship/SKILL.md': 'ship',
    });
  });

  it('syncs Skill entry files without packing supporting files into the startup budget', async () => {
    const project = path.join(root, 'proj');
    const big = path.join(project, '.claude', 'skills', 'big');
    write(path.join(big, 'SKILL.md'), 'big');
    for (let index = 0; index < 600; index += 1) write(path.join(big, 'references', `r${index}.txt`), 'x');
    write(path.join(project, '.claude', 'skills', 'zz-small', 'SKILL.md'), 'small');
    write(path.join(project, '.claude', 'agents', 'helper.md'), 'helper');
    const files = decode(await collectProjectInstructionFiles(project));
    expect(files).toEqual({
      '.claude/skills/big/SKILL.md': 'big',
      '.claude/skills/zz-small/SKILL.md': 'small',
      '.claude/agents/helper.md': 'helper',
    });
  });

  it('scopes project instruction directories by engine kind and deduplicates symlinked skill roots', async () => {
    const project = path.join(root, 'proj-scoped');
    write(path.join(project, 'AGENTS.md'), 'agents');
    write(path.join(project, 'CLAUDE.md'), 'claude');
    write(path.join(project, '.claude', 'settings.json'), JSON.stringify({ permissions: { allow: ['Bash(ls)'] } }));
    write(path.join(project, '.claude', 'rules', 'style.md'), 'rule');
    write(path.join(project, '.claude', 'skills', 'dup', 'SKILL.md'), 'claude dup');
    write(path.join(project, '.agents', 'skills', 'shared', 'SKILL.md'), 'agents shared');
    write(path.join(project, '.agents', 'skills', 'shared', 'agents', 'openai.yaml'), 'display_name: Shared\n');
    write(path.join(project, '.codex', 'skills', 'codex-only', 'SKILL.md'), 'codex only');
    write(path.join(project, '.pi', 'skills', 'pi-only', 'SKILL.md'), 'pi only');
    write(path.join(project, '.pi', 'prompts', 'review.md'), 'prompt');

    expect(Object.keys(decode(await collectProjectInstructionFiles(project, { kind: 'codex' }))).sort()).toEqual([
      '.agents/skills/shared/SKILL.md',
      '.agents/skills/shared/agents/openai.yaml',
      '.codex/skills/codex-only/SKILL.md',
      'AGENTS.md',
      'CLAUDE.md',
    ]);
    expect(Object.keys(decode(await collectProjectInstructionFiles(project, { kind: 'claude-code' }))).sort()).toEqual([
      '.claude/rules/style.md',
      '.claude/settings.json',
      '.claude/skills/dup/SKILL.md',
      'AGENTS.md',
      'CLAUDE.md',
    ]);
    expect(Object.keys(decode(await collectProjectInstructionFiles(project, { kind: 'pi' }))).sort()).toEqual([
      '.agents/skills/shared/SKILL.md',
      '.agents/skills/shared/agents/openai.yaml',
      '.pi/prompts/review.md',
      '.pi/skills/pi-only/SKILL.md',
      'AGENTS.md',
      'CLAUDE.md',
    ]);

    const linkedProject = path.join(root, 'proj-acp-linked');
    write(path.join(linkedProject, '.agents', 'skills', 'same', 'SKILL.md'), 'same');
    linkDir(path.join(linkedProject, '.agents', 'skills'), path.join(linkedProject, '.claude', 'skills'));
    expect(decode(await collectProjectInstructionFiles(linkedProject, { kind: 'acp' }))).toEqual({
      '.agents/skills/same/SKILL.md': 'same',
    });
  });

  it('allocates the project budget to Pi skill manifests before optional metadata', async () => {
    const project = path.join(root, 'many-skills');
    for (let i = 0; i < 300; i++) {
      const dir = path.join(project, '.agents', 'skills', String(i));
      write(path.join(dir, 'SKILL.md'), 'manifest');
      write(path.join(dir, 'agents', 'openai.yaml'), 'metadata');
    }
    const files = await collectProjectInstructionFiles(project, { kind: 'pi' });
    expect(files.filter(file => file.path.endsWith('/SKILL.md'))).toHaveLength(300);
    expect(files).toHaveLength(512);
  });

  it('keeps a linked Codex project skill ahead of a personal skill with the same name', async () => {
    const workingDir = path.join(root, 'linked-codex');
    const home = path.join(root, 'home-codex');
    write(path.join(workingDir, '.agents', 'skills', 'deploy', 'SKILL.md'), 'project');
    linkDir(path.join(workingDir, '.agents', 'skills'), path.join(workingDir, '.codex', 'skills'));
    write(path.join(home, '.codex', 'skills', 'deploy', 'SKILL.md'), 'personal');
    const files = await collectProjectInstructionFiles(workingDir, { kind: 'codex' });
    const config = await collectPersonalConfig('codex', files, { workingDir, home, env: {} });
    expect(decode(files)).toEqual({ '.agents/skills/deploy/SKILL.md': 'project' });
    expect(config.personal.files).toEqual([]);
    expect(config.roots).toEqual([]);
  });

  it('skips disabled project skills including nested namespace skills', async () => {
    const project = path.join(root, 'proj-disabled-skills');
    const kept = path.join(project, '.agents', 'skills', 'kept', 'SKILL.md');
    const disabledTop = path.join(project, '.agents', 'skills', 'off', 'SKILL.md');
    const disabledNested = path.join(project, '.agents', 'skills', 'team', 'off-nested', 'skill.md');
    const keptNested = path.join(project, '.agents', 'skills', 'team', 'kept-nested', 'SKILL.md');
    write(kept, 'kept');
    write(disabledTop, 'off');
    write(disabledNested, 'off nested');
    write(keptNested, 'kept nested');
    const files = decode(await collectProjectInstructionFiles(project, {
      disabledSkillPaths: [disabledTop, disabledNested],
    }));
    expect(files).toEqual({
      '.agents/skills/kept/SKILL.md': 'kept',
      '.agents/skills/team/kept-nested/SKILL.md': 'kept nested',
    });
  });
});

describe('collectPersonalConfig', () => {
  it("collects Claude Code's personal memory, skills, agents, commands and permission rules", async () => {
    const home = path.join(root, 'home');
    write(path.join(home, '.claude', 'CLAUDE.md'), 'personal memory');
    write(path.join(home, '.claude', 'skills', 'mine', 'SKILL.md'), 'personal skill');
    write(path.join(home, '.claude', 'skills', 'shared', 'SKILL.md'), 'personal copy');
    write(path.join(home, '.claude', 'agents', 'helper.md'), '---\nname: helper\n---\n');
    write(path.join(home, '.claude', 'commands', 'go.md'), 'go');
    write(path.join(home, '.claude', 'settings.json'), JSON.stringify({
      permissions: { allow: ['Bash(npm test:*)'], deny: ['Read(./.env)'] },
      hooks: { PreToolUse: [] },
      env: { SECRET: 'x' },
    }));
    const { personal, roots } = await collectPersonalConfig('claude-code', [
      { path: '.claude/skills/shared/SKILL.md', data: Buffer.from('project copy').toString('base64') },
    ], { env: {}, home });
    expect(personal.memory).toBe('personal memory');
    expect(personal.files.map((file) => file.path).sort()).toEqual([
      '.claude/agents/helper.md',
      '.claude/commands/go.md',
      '.claude/skills/mine/SKILL.md',
    ]);
    expect(personal.permissions).toEqual({ allow: ['Bash(npm test:*)'], deny: ['Read(./.env)'], ask: [] });
    expect(JSON.stringify(personal)).not.toContain('SECRET');
    expect(roots).toContainEqual({ relative: '.claude/skills/mine', local: path.join(home, '.claude', 'skills', 'mine') });
  });

  it('follows personal Skills that are links, keeps root aliases for supporting files, and follows a linked skills folder', async () => {
    const home = path.join(root, 'home');
    const dotfiles = path.join(root, 'dotfiles');
    write(path.join(dotfiles, 'skills', 'git', 'SKILL.md'), 'git skill');
    write(path.join(dotfiles, 'skills', 'git', 'reference.md'), 'git reference');
    linkDir(path.join(dotfiles, 'skills', 'git'), path.join(home, '.claude', 'skills', 'git'));
    const linked = await collectPersonalConfig('claude-code', [], { env: {}, home });
    expect(decode(linked.personal.files)).toEqual({
      '.claude/skills/git/SKILL.md': 'git skill',
    });
    expect(linked.roots).toEqual([{ relative: '.claude/skills/git', local: path.join(home, '.claude', 'skills', 'git') }]);
    const shadow = path.join(root, 'shadow-lazy');
    const project = path.join(root, 'project-lazy');
    fs.mkdirSync(project, { recursive: true });
    const workspace = new ExecutorWorkspace({ workingDir: project });
    workspace.setAliases(shadowAliases({ shadowDir: shadow, mirrorRoot: path.dirname(shadow) }, project, linked.roots));
    workspace.setVirtualRoot(path.dirname(shadow));
    expect(path.normalize(workspace.mapTextFromAgent(`${shadow}/.claude/skills/git/reference.md`))).toBe(
      path.join(home, '.claude', 'skills', 'git', 'reference.md'),
    );

    const stowed = path.join(root, 'stowed');
    write(path.join(stowed, '.claude', 'CLAUDE.md'), 'personal memory');
    linkDir(path.join(dotfiles, 'skills'), path.join(stowed, '.claude', 'skills'));
    const whole = await collectPersonalConfig('claude-code', [], { env: {}, home: stowed });
    expect(whole.personal.memory).toBe('personal memory');
    expect(Object.keys(decode(whole.personal.files)).sort()).toEqual(['.claude/skills/git/SKILL.md']);
  });

  it("collects personal rules for Claude Code", async () => {
    const home = path.join(root, 'home');
    write(path.join(home, '.claude', 'rules', 'tone.md'), 'be brief');
    const { personal, roots } = await collectPersonalConfig('claude-code', [
      { path: '.claude/rules/shared.md', data: '' },
    ], { env: {}, home });
    expect(decode(personal.files)).toEqual({ '.claude/rules/tone.md': 'be brief' });
    expect(roots).toEqual([{ relative: '.claude/rules/tone.md', local: path.join(home, '.claude', 'rules', 'tone.md') }]);
  });

  it('collects personal Skills for Codex and Pi where they look for Skills, leaving managed ones', async () => {
    const home = path.join(root, 'home');
    write(path.join(home, '.agents', 'skills', 'review', 'SKILL.md'), 'review');
    write(path.join(home, '.agents', 'skills', 'cindy-built-in', 'SKILL.md'), 'managed');
    write(path.join(home, '.codex', 'skills', 'deploy', 'SKILL.md'), 'deploy');
    write(path.join(home, '.codex', 'skills', '.system', 'skill-creator', 'SKILL.md'), 'system');
    write(path.join(home, '.codex', 'skills', 'xdt-agents', 'SKILL.md'), 'managed link');
    const codex = await collectPersonalConfig('codex', [], { env: {}, home });
    expect(decode(codex.personal.files)).toEqual({
      '.agents/skills/review/SKILL.md': 'review',
      '.codex/skills/deploy/SKILL.md': 'deploy',
    });
    expect(codex.roots).toEqual([
      { relative: '.agents/skills/review', local: path.join(home, '.agents', 'skills', 'review') },
      { relative: '.codex/skills/deploy', local: path.join(home, '.codex', 'skills', 'deploy') },
    ]);
    const pi = await collectPersonalConfig('pi', [
      { path: '.agents/skills/review/SKILL.md', data: '' },
    ], { env: {}, home });
    expect(pi.personal.files).toEqual([]);
  });

  it('syncs repo ancestor .agents/skills up to the git root with precedence, namespace and disabled filtering', async () => {
    const home = path.join(root, 'home-anc');
    const repo = path.join(root, 'repo-anc');
    const sub = path.join(repo, 'apps', 'web');
    const outside = path.join(root, 'outside-anc');
    fs.mkdirSync(path.join(repo, '.git'), { recursive: true });
    write(path.join(sub, '.agents', 'skills', 'shared', 'SKILL.md'), 'subdir copy');
    write(path.join(sub, '.agents', 'skills', 'team', 'local', 'SKILL.md'), 'local nested');
    write(path.join(repo, '.agents', 'skills', 'shared', 'SKILL.md'), 'repo copy');
    write(path.join(repo, '.agents', 'skills', 'repo-only', 'SKILL.md'), 'repo skill');
    write(path.join(repo, '.agents', 'skills', 'repo-off', 'SKILL.md'), 'repo disabled');
    write(path.join(repo, '.agents', 'skills', 'team', 'repo-nested', 'SKILL.md'), 'repo nested');
    write(path.join(repo, '.agents', 'skills', 'team', 'notes.md'), 'shared team notes');
    write(path.join(outside, 'escaped', 'SKILL.md'), 'escaped');
    linkDir(path.join(outside, 'escaped'), path.join(repo, '.agents', 'skills', 'escaped'));
    write(path.join(home, '.agents', 'skills', 'repo-only', 'SKILL.md'), 'home copy');
    write(path.join(home, '.agents', 'skills', 'home-only', 'SKILL.md'), 'home skill');
    write(path.join(home, '.claude', 'skills', 'team', 'demo', 'SKILL.md'), 'claude nested');
    write(path.join(home, '.claude', 'skills', 'team', 'notes.md'), 'claude shared notes');
    write(path.join(home, '.claude', 'skills', 'team', 'deep', 'sub', 'ref.md'), 'deep ref');

    const projectFiles = await collectProjectInstructionFiles(sub);
    const result = await collectPersonalConfig('pi', projectFiles, {
      env: {},
      home,
      workingDir: sub,
      disabledSkillPaths: [path.join(repo, '.agents', 'skills', 'repo-off', 'SKILL.md')],
    });
    expect(decode(result.personal.files)).toEqual({
      '.agents/skills/repo-only/SKILL.md': 'repo skill',
      '.agents/skills/team/repo-nested/SKILL.md': 'repo nested',
      '.agents/skills/home-only/SKILL.md': 'home skill',
    });
    expect(result.roots.sort((a, b) => a.relative.localeCompare(b.relative))).toEqual([
      { relative: '.agents/skills/home-only', local: path.join(home, '.agents', 'skills', 'home-only') },
      { relative: '.agents/skills/repo-only', local: path.join(repo, '.agents', 'skills', 'repo-only') },
      { relative: '.agents/skills/team/notes.md', local: path.join(repo, '.agents', 'skills', 'team', 'notes.md') },
      { relative: '.agents/skills/team/repo-nested', local: path.join(repo, '.agents', 'skills', 'team', 'repo-nested') },
    ]);

    const shadow = path.join(root, 'shadow-ancestor');
    const workspace = new ExecutorWorkspace({ workingDir: sub });
    workspace.setAliases(shadowAliases({ shadowDir: shadow, mirrorRoot: path.dirname(shadow) }, sub, result.roots));
    workspace.setVirtualRoot(path.dirname(shadow));
    expect(path.normalize(workspace.mapTextFromAgent(`${shadow}/.agents/skills/team/notes.md`)))
      .toBe(path.join(repo, '.agents', 'skills', 'team', 'notes.md'));

    const claudeResult = await collectPersonalConfig('claude-code', [], { env: {}, home });
    expect(decode(claudeResult.personal.files)).toEqual({
      '.claude/skills/team/demo/SKILL.md': 'claude nested',
    });
    expect(claudeResult.roots).toEqual([
      { relative: '.claude/skills/team', local: path.join(home, '.claude', 'skills', 'team') },
    ]);
  });

  it('brings managed Skills whole where the agent looks for them and leaves out disabled personal Skills', async () => {
    const home = path.join(root, 'home');
    write(path.join(home, '.claude', 'skills', 'mine', 'SKILL.md'), 'mine');
    write(path.join(home, '.claude', 'skills', 'off', 'SKILL.md'), 'off');
    const pr = path.join(root, 'bundle', 'pr');
    write(path.join(pr, 'SKILL.md'), 'pr skill');
    write(path.join(pr, 'scripts', 'run.mjs'), 'run');
    const big = path.join(root, 'bundle', 'big');
    write(path.join(big, 'SKILL.md'), 'big');
    for (let index = 0; index < 600; index += 1) write(path.join(big, 'references', `r${index}.txt`), 'x');
    const managedSkills = [{ command: 'cindy-plugin-x:big', dir: big }, { command: 'cindy:pr', dir: pr }];
    const disabledSkillPaths = [path.join(home, '.claude', 'skills', 'off', 'SKILL.md')];

    const claude = await collectPersonalConfig('claude-code', [], { env: {}, home, disabledSkillPaths, managedSkills });
    expect(decode(claude.personal.files)).toEqual({
      '.claude/skills/mine/SKILL.md': 'mine',
      '.claude/skills/cindy-pr/SKILL.md': 'pr skill',
      '.claude/skills/cindy-pr/scripts/run.mjs': 'run',
    });
    expect(claude.personal.managedSkills).toEqual([{ command: 'cindy:pr', dir: '.claude/skills/cindy-pr' }]);
    expect(claude.roots).toEqual(expect.arrayContaining([
      { relative: '.claude/skills/cindy-pr', local: pr, managed: true },
      { relative: '.cindy/managed-skills/cindy/skills/pr', local: pr, managed: true },
    ]));

    const codex = await collectPersonalConfig('codex', [], { env: {}, home, managedSkills: [] });
    expect(codex.personal.managedSkills).toEqual([]);
    const pi = await collectPersonalConfig('pi', [], { env: {}, home, managedSkills });
    expect(pi.personal.managedSkills).toEqual([{ command: 'cindy:pr', dir: '.agents/skills/cindy-pr' }]);
    expect(pi.roots).toEqual([{ relative: '.agents/skills/cindy-pr', local: pr, managed: true }]);
  });

  it('names managed Skills the agent computer already has and sends the rest outside the personal budget', async () => {
    const home = path.join(root, 'home');
    write(path.join(home, '.claude', 'skills', 'mine', 'SKILL.md'), 'mine');
    const pr = path.join(root, 'bundle', 'pr');
    write(path.join(pr, 'SKILL.md'), 'pr skill');
    const learn = path.join(root, 'bundle', 'learn');
    write(path.join(learn, 'SKILL.md'), 'learn skill');
    const digest = await managedSkillDigest(pr);
    const { personal } = await collectPersonalConfig('claude-code', [], {
      env: {}, home,
      managedSkills: [{ command: 'cindy:pr', dir: pr }, { command: 'cindy:learn', dir: learn }],
      agentDigests: { 'cindy:pr': digest!, 'cindy:learn': '0'.repeat(64) },
    });
    expect(personal.managedSkills).toEqual([
      { command: 'cindy:pr', dir: '.claude/skills/cindy-pr', digest, reuse: true },
      { command: 'cindy:learn', dir: '.claude/skills/cindy-learn', digest: await managedSkillDigest(learn) },
    ]);
    expect(decode(personal.files)).toEqual({ '.claude/skills/mine/SKILL.md': 'mine' });
    expect(decode(personal.managedFiles ?? [])).toEqual({ '.claude/skills/cindy-learn/SKILL.md': 'learn skill' });
  });

  it('never sends half a managed Skill and gives commands that flatten alike different directories', async () => {
    const home = path.join(root, 'home');
    const make = (name: string, files: Record<string, string>) => {
      const dir = path.join(root, 'bundle', name);
      for (const [file, data] of Object.entries(files)) write(path.join(dir, file), data);
      return dir;
    };
    const big = make('big', { 'SKILL.md': 'big', 'references/huge.txt': 'x'.repeat(600 * 1024) });
    const secret = make('secret', { 'SKILL.md': 'secret', '.env': 'TOKEN=1' });
    const deep = make('deep', { 'SKILL.md': 'deep', 'a/b/c/d/e/f/g/h/i/leaf.txt': 'leaf' });
    const a = make('a', { 'SKILL.md': 'a' });
    const b = make('b', { 'SKILL.md': 'b' });
    const managedSkills = [
      { command: 'cindy-plugin-x:big', dir: big }, { command: 'cindy-plugin-x:secret', dir: secret },
      { command: 'cindy-plugin-x:deep', dir: deep },
      { command: 'cindy-plugin-foo:bar-baz', dir: a }, { command: 'cindy-plugin-foo-bar:baz', dir: b },
    ];
    const shared = await collectPersonalConfig('claude-code', [], { env: {}, home, managedSkills, skipCredentials: true });
    expect(shared.personal.managedSkills?.map((skill) => skill.command)).toEqual([
      'cindy-plugin-foo:bar-baz', 'cindy-plugin-foo-bar:baz',
    ]);
    const dirs = shared.personal.managedSkills!.map((skill) => skill.dir);
    expect(new Set(dirs).size).toBe(2);
    expect(decode(shared.personal.files)).toEqual({ [`${dirs[0]}/SKILL.md`]: 'a', [`${dirs[1]}/SKILL.md`]: 'b' });
    const own = await collectPersonalConfig('claude-code', [], { env: {}, home, managedSkills: [managedSkills[1]] });
    expect(Object.keys(decode(own.personal.files)).sort()).toEqual([
      `${own.personal.managedSkills![0].dir}/.env`, `${own.personal.managedSkills![0].dir}/SKILL.md`,
    ]);
  });

  it('replaces managed Skill aliases on reconnect, including ones that went away', () => {
    const roots = (list: Array<[string, string, boolean]>) => list.map(([relative, local, managed]) => ({ relative, local, ...(managed ? { managed: true as const } : {}) }));
    const shadow = path.join(root, 'shadow');
    const project = path.join(root, 'project');
    const dirs = Object.fromEntries(['pr-v1', 'pr-v2', 'learn', 'mine'].map((name) => [name, path.join(root, name)]));
    for (const dir of [project, ...Object.values(dirs)]) fs.mkdirSync(dir, { recursive: true });
    const projection = { shadowDir: shadow, mirrorRoot: path.dirname(shadow) };
    const first = roots([['.claude/skills/cindy-pr', dirs['pr-v1'], true], ['.claude/skills/cindy-learn', dirs.learn, true], ['.claude/skills/mine', dirs.mine, false]]);
    const workspace = new ExecutorWorkspace({ workingDir: project });
    workspace.setAliases(shadowAliases(projection, project, first));
    workspace.setVirtualRoot(path.dirname(shadow));
    const previous = managedAliasSources(shadow, first);
    const second = roots([['.claude/skills/cindy-pr', dirs['pr-v2'], true], ['.claude/skills/mine', dirs.mine, false]]);
    const current = managedAliasSources(shadow, second);
    workspace.addAliases(shadowAliases(projection, project, second), new Set([...previous, ...current]));
    const localOf = (relative: string) => path.normalize(workspace.mapTextFromAgent(`${shadow}/${relative}`));
    expect(localOf('.claude/skills/cindy-pr/run.mjs')).toBe(path.join(dirs['pr-v2'], 'run.mjs'));
    expect(localOf('.claude/skills/mine/a.md')).toBe(path.join(dirs.mine, 'a.md'));
    expect(localOf('.claude/skills/cindy-learn/x.md')).toBe(path.join(project, '.claude/skills/cindy-learn/x.md'));
  });

  it('keeps a managed Skill next to a personal one with the staging name, and caps the entries', async () => {
    const home = path.join(root, 'home');
    write(path.join(home, '.claude', 'skills', 'cindy-pr', 'SKILL.md'), 'personal cindy-pr');
    const pr = path.join(root, 'bundle', 'pr');
    write(path.join(pr, 'SKILL.md'), 'managed pr');
    const both = await collectPersonalConfig('claude-code', [], { env: {}, home, managedSkills: [{ command: 'cindy:pr', dir: pr }] });
    const [managed] = both.personal.managedSkills!;
    expect(managed.dir).toMatch(/^\.claude\/skills\/cindy-pr-[0-9a-f]{8}$/);
    expect(decode(both.personal.files)).toEqual({
      '.claude/skills/cindy-pr/SKILL.md': 'personal cindy-pr',
      [`${managed.dir}/SKILL.md`]: 'managed pr',
    });
    const many = Array.from({ length: MAX_MANAGED_SKILLS + 1 }, (_, index) => {
      const dir = path.join(root, 'many', `s${index}`);
      write(path.join(dir, 'SKILL.md'), String(index));
      return { command: `cindy:s${index}`, dir };
    });
    const capped = await collectPersonalConfig('claude-code', [], { env: {}, home: path.join(root, 'nobody'), managedSkills: many, agentDigests: {} });
    expect(capped.personal.managedSkills).toHaveLength(MAX_MANAGED_SKILLS);
    expect(decodeOpenPayload({ sessionId: 's1', options: { model: 'm' }, workspace: { workingDir: '/p', platform: 'darwin', shell: 'zsh' }, personal: capped.personal }).personal.managedSkills)
      .toHaveLength(MAX_MANAGED_SKILLS);
  });

  it('leaves credential files in personal Skills for later on a shared provider', async () => {
    const home = path.join(root, 'home');
    write(path.join(home, '.claude', 'skills', 'deploy', 'SKILL.md'), 'deploy');
    write(path.join(home, '.claude', 'skills', 'deploy', '.env'), 'TOKEN=1');
    const { personal } = await collectPersonalConfig('claude-code', [], { env: {}, home, skipCredentials: true });
    expect(decode(personal.files)).toEqual({ '.claude/skills/deploy/SKILL.md': 'deploy' });
  });

  it('honours CLAUDE_CONFIG_DIR and syncs nothing when there is no personal config', async () => {
    const configDir = path.join(root, 'custom-claude');
    write(path.join(configDir, 'CLAUDE.md'), 'from custom dir');
    expect((await collectPersonalConfig('claude-code', [], { env: { CLAUDE_CONFIG_DIR: configDir }, home: path.join(root, 'nobody') }))
      .personal.memory).toBe('from custom dir');
    expect(await collectPersonalConfig('claude-code', [], { env: {}, home: path.join(root, 'nobody') }))
      .toEqual({ personal: { files: [] }, roots: [] });
  });

  it("uses Codex's personal instructions, preferring the override file", async () => {
    const codexHome = path.join(root, 'codex');
    write(path.join(codexHome, 'AGENTS.md'), 'base');
    expect((await collectPersonalConfig('codex', [], { env: { CODEX_HOME: codexHome }, home: root })).personal)
      .toEqual({ files: [], instructions: 'base' });
    write(path.join(codexHome, 'AGENTS.override.md'), 'override');
    expect((await collectPersonalConfig('codex', [], { env: { CODEX_HOME: codexHome }, home: root })).personal.instructions)
      .toBe('override');
  });
});

describe('collectInstructionImports', () => {
  const b64 = (text: string) => Buffer.from(text).toString('base64');
  const text = (data: string) => Buffer.from(data, 'base64').toString();

  it('brings imported files along and rewrites imports that would not resolve on the other computer', async () => {
    const home = path.join(root, 'home');
    const project = path.join(home, 'code', 'proj');
    write(path.join(project, 'docs', 'rules.md'), 'rules @more.md');
    write(path.join(project, 'docs', 'more.md'), 'more');
    write(path.join(project, 'docs', 'agents-extra.md'), 'extra');
    write(path.join(project, 'ignored.md'), 'ignored');
    write(path.join(project, 'AGENTS.md'), 'agents @docs/agents-extra.md');
    write(path.join(home, '.claude', 'style.md'), 'style');
    write(path.join(home, '.claude', 'RTK.md'), 'rtk');
    write(path.join(home, '.claude', 'tools.md'), 'tools');
    const claude = { path: 'CLAUDE.md', data: b64('See @docs/rules.md and @~/.claude/style.md.\n\`\`\`\n@ignored.md\n\`\`\`\nAlso @AGENTS.md, ask @someone') };
    const agents = { path: 'AGENTS.md', data: b64('agents @docs/agents-extra.md') };
    const rule = { path: '.claude/rules/team.md', data: b64('team rule @../style.md') };
    const personal = { memory: 'memory @RTK.md and @~/.claude/tools.md', files: [rule] };
    const files = await collectInstructionImports(
      { workingDir: project, projectFiles: [claude, agents], ancestorFiles: [], personal },
      { env: {}, home },
    );
    expect(Object.fromEntries(files.map((file) => [`${file.base}:${file.path}`, text(file.data)]))).toEqual({
      'workspace:docs/rules.md': 'rules @more.md',
      'workspace:docs/more.md': 'more',
      'workspace:../../.claude/style.md': 'style',
      'workspace:docs/agents-extra.md': 'extra',
      'session:RTK.md': 'rtk',
      'session:tools.md': 'tools',
    });
    expect(text(claude.data)).toBe('See @docs/rules.md and @../../.claude/style.md.\n\`\`\`\n@ignored.md\n\`\`\`\nAlso @AGENTS.md, ask @someone');
    expect(text(agents.data)).toBe('agents @docs/agents-extra.md');
    expect(text(rule.data)).toBe('team rule @../../../../.claude/style.md');
    expect(personal.memory).toBe('memory @RTK.md and @tools.md');
  });

  it('keeps sibling directory names when rewriting a nested import back into the project', async () => {
    const project = path.join(root, 'proj');
    write(path.join(root, 'a', 'rules.md'), '@../proj/notes.md');
    write(path.join(project, 'notes.md'), 'notes');
    const claude = { path: 'CLAUDE.md', data: b64('@../a/rules.md') };
    const files = await collectInstructionImports(
      { workingDir: project, projectFiles: [claude], ancestorFiles: [], personal: { files: [] } },
      { env: {}, home: root },
    );
    expect(text(claude.data)).toBe('@../a/rules.md');
    expect(text(files.find(file => file.path === '../a/rules.md')!.data)).toBe('@../proj/notes.md');
  });

  it('follows imports five levels deep, like Claude Code', async () => {
    const project = path.join(root, 'proj');
    for (let level = 1; level <= 7; level += 1) write(path.join(project, `l${level}.md`), `@l${level + 1}.md`);
    const files = await collectInstructionImports(
      { workingDir: project, projectFiles: [{ path: 'CLAUDE.md', data: b64('@l1.md') }], ancestorFiles: [], personal: { files: [] } },
      { env: {}, home: path.join(root, 'home') },
    );
    expect(files.map((file) => file.path)).toEqual(['l1.md', 'l2.md', 'l3.md', 'l4.md', 'l5.md']);
  });

  it('leaves imported credential files for later on a shared provider', async () => {
    const project = path.join(root, 'proj');
    write(path.join(project, '.env'), 'TOKEN=1');
    write(path.join(project, 'notes.md'), 'notes');
    const input = { workingDir: project, projectFiles: [{ path: 'CLAUDE.md', data: b64('@.env @notes.md') }], ancestorFiles: [], personal: { files: [] } };
    expect((await collectInstructionImports(input, { env: {}, home: root, skipCredentials: true })).map((file) => file.path))
      .toEqual(['notes.md']);
  });
});

function idleHandle(input: HostedStartInput): AgentSessionHandle {
  return {
    id: 'sdk-1',
    agentKind: input.kind,
    model: input.options.model,
    async send() {},
    async steer() {},
    async abort() {},
    async close() {},
    events: () => ({
      async *[Symbol.asyncIterator](): AsyncIterator<AgentEvent> {
      },
    }),
    getUsageSnapshot: () => ({ tokenUsage: 0, contextTokens: 0, contextWindow: 0, costUsd: 0 }),
    setInteractionResolver() {},
  };
}

describe('shadow on the other computer', () => {
  it.each(['linux', 'win32'] as const)('keeps generated imports intact and maps plain and JSON paths from %s', async platform => {
    const levels = LEGACY_WORKSPACE_SEGMENTS.length;
    const workingDir = platform === 'win32'
      ? 'C:\\imports' + '\\project'.repeat(levels - 1)
      : '/imports' + '/project'.repeat(levels - 1);
    const ref = '../'.repeat(levels) + 'shared.md';
    const dir = (platform === 'win32' ? path.win32 : path.posix).join(workingDir, 'notes.md');
    const note = `see @${ref}`;
    const content = [`@${ref}, see ${dir}`, JSON.stringify({ note, dir }), JSON.stringify({ dir, note })].join('\n');
    const inputs: HostedStartInput[] = [];
    const host = createRemoteAgentHost({
      checkHostedReserve: async () => 'ok' as const,
      isAgentAvailable: () => true,
      startHosted: async input => {
        inputs.push(input);
        return idleHandle(input);
      },
      isControllerAuthorized: () => true,
      captureOwner: () => 'owner',
      isOwnerCurrent: () => true,
      runsRoot: path.join(root, 'host'),
    });
    const client = new RemoteAgentRunClient(randomUUID(),
      new RemoteAgentPoller(async args => host.handle('controller-1', args[0])), {
        onEvent() {}, onState() {}, onWs() {}, onClosed() {},
        onRequest: async () => ({ type: 'callback', value: undefined }),
      }, randomUUID);
    try {
      await client.open('claude-code', {
        sessionId: 'task-1', virtualWorkspace: true, options: { model: 'claude-opus' },
        workspace: { workingDir, platform, shell: 'bash' },
        projectFiles: [{ path: 'CLAUDE.md', data: Buffer.from(content).toString('base64') }],
        importFiles: [{ base: 'workspace', path: ref, data: Buffer.from('shared rules').toString('base64') }],
        ancestorFiles: [], personal: { files: [] }, mcpServers: [],
      });
      const { shadowDir } = inputs[0];
      const text = fs.readFileSync(path.join(shadowDir, 'CLAUDE.md'), 'utf8');
      const [plain, ...lines] = text.split('\n');
      const [rewritten, mapped] = plain.split(', see ');
      expect(mapped).toBe(path.join(shadowDir, 'notes.md'));
      expect(fs.readFileSync(path.resolve(shadowDir, rewritten.slice(1)), 'utf8')).toBe('shared rules');
      const expected = { note: `see ${rewritten}`, dir: mapped };
      expect(lines.map(line => JSON.parse(line))).toEqual([expected, expected]);
    } finally {
      client.abandon('test-cleanup');
      host.dispose();
    }
  });

  it('never reuses a removed directory path when reopening a task with fewer extra directories', async () => {
    const project = path.join(root, 'Main Project');
    const first = path.join(root, 'Demo Project');
    const second = path.join(root, 'Demo Project Copy');
    const file = 'report draft.txt';
    fs.mkdirSync(project);
    write(path.join(first, file), 'first');
    write(path.join(second, file), 'second');
    const inputs: HostedStartInput[] = [];
    const host = createRemoteAgentHost({ checkHostedReserve: async () => 'ok' as const, 
      isAgentAvailable: () => true,
      startHosted: async (input) => {
        inputs.push(input);
        return idleHandle(input);
      },
      isControllerAuthorized: () => true,
      captureOwner: () => 'owner',
      isOwnerCurrent: () => true,
      runsRoot: path.join(root, 'host'),
    });
    const open = async (extraDirs: string[]) => {
      const handle = await startRemoteAgentSession('claude-code', {
        sessionId: 'task-1', workingDir: project, extraDirs, model: 'claude-opus', permissionMode: 'default',
      }, {
        invoke: async (args) => host.handle('controller-1', args[0]),
        rgPath: RG,
        prepareMcp: async () => ({ servers: new Map(), dispose() {} }),
        collectProjectFiles: async () => [],
        isGitRepo: async () => false,
        newId: randomUUID,
      });
      await handle.close({ reason: 'navigation' });
      const input = inputs.at(-1)!;
      const workspace = new ExecutorWorkspace({ workingDir: project, extraDirs });
      workspace.setAliases(shadowAliases({ ...input, virtualWorkspace: true }, project, [], { extraDirs, writableDirs: [] }));
      workspace.setVirtualRoot(input.mirrorRoot);
      return workspace;
    };
    try {
      const before = await open([first, second]);
      const removed = before.toAgentPath(path.join(first, file));
      const retained = before.toAgentPath(path.join(second, file));
      const after = await open([second]);
      expect(() => after.resolve(removed)).toThrow(/virtual workspace root/);
      const legacy = path.join(inputs[0].mirrorRoot, 'additional', 'dir-0', file);
      expect(() => after.resolve(legacy)).toThrow(/virtual workspace root/);
      expect(after.resolve(retained)).toBe(path.join(second, file));
      expect(after.toAgentPath(path.join(second, file))).toBe(retained);
    } finally {
      host.dispose();
    }
  });

  it.each([true, false])('round-trips startup home entries with Host entry support %s', async supportsEntries => {
    const home = path.join(root, 'real-home');
    const homeLink = path.join(root, 'home-link');
    const project = path.join(root, 'outside-project');
    fs.mkdirSync(home, { recursive: true });
    fs.mkdirSync(project, { recursive: true });
    linkDir(home, homeLink);
    const homedir = vi.spyOn(os, 'homedir').mockReturnValue(homeLink);
    const instructions = [
      `Remove ${homeLink}.`,
      `Read ${path.join(homeLink, 'project', 'AGENTS.md')}.`,
      `Physical home ${home}.`,
      `Project instructions ${path.join(project, 'AGENTS.md')}.`,
    ].join('\n');
    const inputs: HostedStartInput[] = [];
    const host = createRemoteAgentHost({ checkHostedReserve: async () => 'ok' as const,
      isAgentAvailable: () => true,
      startHosted: async (input) => {
        inputs.push(input);
        return idleHandle(input);
      },
      isControllerAuthorized: () => true,
      captureOwner: () => 'owner',
      isOwnerCurrent: () => true,
      runsRoot: path.join(root, 'host'),
    });
    let handle: AgentSessionHandle | undefined;
    try {
      handle = await startRemoteAgentSession('codex', {
        sessionId: 'task-home-link', workingDir: project, model: 'gpt-5', permissionMode: 'default',
      }, {
        invoke: async (args) => {
          const request = JSON.parse(JSON.stringify(args[0]));
          if (request.op === 'open' && !supportsEntries) delete request.payload.json.workspace.homeDirRealPath;
          return JSON.parse(JSON.stringify(await host.handle('controller-1', request) ?? null));
        },
        rgPath: RG,
        prepareMcp: async () => ({ servers: new Map(), dispose() {} }),
        collectProjectFiles: async () => [],
        collectPersonal: async () => ({ personal: { files: [], instructions }, roots: [] }),
        isGitRepo: async () => false,
        newId: randomUUID,
      });

      const input = inputs[0]!;
      expect(input.workspace.homeDir).toBe(homeLink);
      expect(input.workspace.homeDirRealPath).toBe(supportsEntries ? home : undefined);
      const shortHome = path.join(input.mirrorRoot, 'home');
      const homeEntry = supportsEntries ? path.join(input.mirrorRoot, 'additional', 'home-entry') : shortHome;
      expect(input.personalInstructions).toBe([
        `Remove ${homeEntry}.`,
        `Read ${path.join(input.mirrorRoot, 'home', 'project', 'AGENTS.md')}.`,
        `Physical home ${supportsEntries ? path.join(input.mirrorRoot, 'additional', 'home-real') : path.join(path.dirname(input.shadowDir), 'real-home')}.`,
        `Project instructions ${path.join(input.shadowDir, 'AGENTS.md')}.`,
      ].join('\n'));

      const workspace = new ExecutorWorkspace({ workingDir: project });
      workspace.setAliases(shadowAliases({
        shadowDir: input.shadowDir, mirrorRoot: input.mirrorRoot, virtualWorkspace: true,
      }, project, []));
      workspace.setVirtualRoot(input.mirrorRoot);
      expect(mapExecServerParams({ path: pathToFileURL(shortHome).href }, workspace, 'fs/remove'))
        .toEqual({ path: pathToFileURL(homeLink).href });
      expect(mapExecServerParams({ path: pathToFileURL(homeEntry).href }, workspace, 'fs/remove'))
        .toEqual({ path: pathToFileURL(homeLink).href });
    } finally {
      await handle?.close({ reason: 'navigation' });
      host.dispose();
      homedir.mockRestore();
    }
  });

  it.each(['pi', 'claude-code', 'codex'] as const)(
    'delivers read-only project query rules as input while collecting files only from scratch (%s)',
    async (kind) => {
      const project = path.join(root, 'project');
      const scratch = path.join(root, 'scratch');
      const marker = 'REMOTE_QUERY_ROOT_RULE_28424_F0E6';
      write(path.join(project, 'AGENTS.md'), marker);
      write(path.join(project, 'CLAUDE.md'), 'REMOTE_QUERY_OTHER_RULE_28424_A763');
      fs.mkdirSync(scratch);
      const collectProjectFiles = vi.fn(collectProjectInstructionFiles);
      const send = vi.fn<AgentSessionHandle['send']>(async () => {});
      const inputs: HostedStartInput[] = [];
      const host = createRemoteAgentHost({
        checkHostedReserve: async () => 'ok' as const,
        isAgentAvailable: () => true,
        startHosted: async (input) => {
          inputs.push(input);
          const { promise: closed, resolve: stop } = Promise.withResolvers<void>();
          return {
            ...idleHandle(input),
            send,
            async close() { stop(); },
            events: () => ({
              async *[Symbol.asyncIterator](): AsyncIterator<AgentEvent> { await closed; },
            }),
          };
        },
        isControllerAuthorized: () => true,
        captureOwner: () => 'owner',
        isOwnerCurrent: () => true,
        runsRoot: path.join(root, 'host'),
      });
      let handle: AgentSessionHandle | undefined;
      try {
        handle = await startRemoteAgentSession(kind, {
          sessionId: 'project-query', workingDir: scratch, projectDir: project, extraDirs: [project],
          model: 'query-model', readOnlyTools: true, imProjectQuery: { requested: false, imLazyWorktree: true },
        }, {
          invoke: async (args) => JSON.parse(JSON.stringify(await host.handle('controller-1', JSON.parse(JSON.stringify(args[0]))) ?? null)),
          rgPath: RG,
          prepareMcp: async () => ({ servers: new Map(), dispose() {} }),
          collectProjectFiles,
          isGitRepo: async () => false,
          newId: randomUUID,
        });
        const rules = await readProjectQueryRules(project, { warn: vi.fn() });
        await handle.send({ type: 'user', content: `${rules}\n\nWhich rules apply?` });

        expect(collectProjectFiles).toHaveBeenCalledExactlyOnceWith(scratch);
        expect(inputs).toHaveLength(1);
        expect(fs.existsSync(path.join(inputs[0].shadowDir, 'AGENTS.md'))).toBe(false);
        expect(fs.existsSync(path.join(inputs[0].shadowDir, 'CLAUDE.md'))).toBe(false);
        expect(send).toHaveBeenCalledOnce();
        expect(send.mock.calls[0][0]).toEqual({ type: 'user', content: `${marker}\n\nWhich rules apply?` });
      } finally {
        await handle?.close({ reason: 'navigation' });
        host.dispose();
      }
    },
  );

  it('places ancestor instructions at mirrored levels and personal config without overriding the project', async () => {
    const project = path.join(root, 'work', 'team', 'proj');
    fs.mkdirSync(project, { recursive: true });
    write(path.join(project, 'CLAUDE.md'), 'project rules');
    write(path.join(project, '.claude', 'commands', 'go.md'), 'project go');
    write(path.join(project, '.claude', 'settings.local.json'), JSON.stringify({ permissions: { allow: ['Bash(ls:*)'] } }));
    write(path.join(root, 'work', 'team', 'AGENTS.md'), 'team rules');
    write(path.join(root, 'work', 'CLAUDE.md'), 'work rules');

    const inputs: HostedStartInput[] = [];
    const host = createRemoteAgentHost({ checkHostedReserve: async () => 'ok' as const, 
      isAgentAvailable: () => true,
      startHosted: async (input) => {
        inputs.push(input);
        return idleHandle(input);
      },
      isControllerAuthorized: () => true,
      captureOwner: () => 'owner',
      isOwnerCurrent: () => true,
      runsRoot: path.join(root, 'host'),
    });
    const handle = await startRemoteAgentSession('claude-code', {
      sessionId: 'task-1',
      workingDir: project,
      extraDirs: [path.join(project, 'src'), path.join(root, 'external')],
      writableDirs: [path.join(root, 'external')],
      model: 'claude-opus',
      userPrompt: `Please inspect ${path.join(project, 'src', 'index.ts')}.`,
      permissionMode: 'default',
    }, {
      invoke: async (args) => JSON.parse(JSON.stringify(await host.handle('controller-1', JSON.parse(JSON.stringify(args[0]))) ?? null)),
      rgPath: RG,
      prepareMcp: async () => ({ servers: new Map(), dispose() {} }),
      collectProjectFiles: collectProjectInstructionFiles,
      collectAncestorFiles: collectAncestorInstructionFiles,
      collectPersonal: async () => ({
        personal: {
          memory: 'personal memory',
          files: [
            { path: '.claude/commands/go.md', data: Buffer.from('personal go').toString('base64') },
            { path: '.claude/agents/helper.md', data: Buffer.from('personal helper').toString('base64') },
          ],
          permissions: { allow: ['Bash(npm test:*)'], deny: [], ask: [] },
          instructions: 'personal instructions',
        },
        roots: [],
      }),
      isGitRepo: async () => false,
      newId: randomUUID,
    });

    const [input] = inputs;
    const read = (file: string) => fs.readFileSync(file, 'utf8');
    expect(input.shadowDir.startsWith(`${input.mirrorRoot}${path.sep}`)).toBe(true);
    expect(input.shadowDir).not.toContain(project);
    expect(path.relative(input.mirrorRoot, input.shadowDir).split(path.sep)).toHaveLength(NAMED_WORKSPACE_LEVELS + 1);
    expect(read(path.join(input.shadowDir, 'CLAUDE.md'))).toBe('project rules');
    expect(read(path.join(path.dirname(input.shadowDir), 'AGENTS.md'))).toBe('team rules');
    expect(read(path.join(path.dirname(path.dirname(input.shadowDir)), 'CLAUDE.md'))).toBe('work rules');
    expect(read(path.join(path.dirname(input.mirrorRoot), 'CLAUDE.md'))).toBe('personal memory');
    expect(read(path.join(input.shadowDir, '.claude', 'commands', 'go.md'))).toBe('project go');
    expect(read(path.join(input.shadowDir, '.claude', 'agents', 'helper.md'))).toBe('personal helper');
    expect(JSON.parse(read(path.join(input.shadowDir, '.claude', 'settings.local.json')))).toEqual({
      permissions: { allow: ['Bash(ls:*)', 'Bash(npm test:*)'] },
    });
    expect(input.personalInstructions).toBe('personal instructions');
    expect(input.extraDirs?.[0]).toBe(path.join(input.shadowDir, 'src'));
    const external = path.join(root, 'external');
    const key = process.platform === 'win32' ? external.toLowerCase() : external;
    const directoryId = createHash('sha256').update(key).digest('hex').slice(0, 24);
    expect(input.extraDirs?.[1]).toBe(path.join(input.mirrorRoot, 'additional', 'dir-v2-' + directoryId));
    expect(input.writableDirs?.[0]).toBe(input.extraDirs?.[1]);
    expect(input.workspace.homeDir).toBe(os.homedir());
    expect(input.options.userPrompt).toBe(`Please inspect ${path.join(input.shadowDir, 'src', 'index.ts')}.`);
    const opts = hostedStartOptions(input);
    const application = hostedStartOptions({ ...input,
      options: { ...input.options, localApplication: { mcpName: 'hhh', hostToolsOnly: true, storageKey: 'a'.repeat(64) } },
      localApplicationStorage: path.join(root, 'app-runtime'), mcpServers: ['hhh'],
    });
    expect(application[LOCAL_AGENT_CLIENT]).toEqual({ url: `${input.tunnel.url}/mcp/hhh`, token: input.tunnel.token,
      mcpName: 'hhh', hostToolsOnly: true, storageDirectory: path.join(root, 'app-runtime') });
    expect(application.deviceHosted?.tunnelUrl).toBe(input.tunnel.url);
    expect(() => hostedStartOptions({ ...input, options: { ...input.options, localApplication: { mcpName: 'hhh', hostToolsOnly: true, storageKey: 'a'.repeat(64) } } })).toThrow('REMOTE_AGENT_INVALID');
    expect(opts.deviceHosted?.workingDir).toBe(input.shadowDir);
    expect(opts.deviceHosted?.pathPlatform).toBe(process.platform);
    expect(opts.deviceHosted?.homeDir).toBeUndefined();
    expect(opts.extraDirs).toEqual(input.extraDirs);
    expect(opts.writableDirs).toEqual(input.writableDirs);
    const workspace = new ExecutorWorkspace({ workingDir: project });
    workspace.setAliases(shadowAliases({ ...input }, project, [], {
      extraDirs: [path.join(project, 'src'), path.join(root, 'external')], writableDirs: [path.join(root, 'external')],
    }));
    workspace.setVirtualRoot(input.mirrorRoot);
    expect(workspace.resolve(input.extraDirs![1])).toBe(path.join(root, 'external'));
    expect(workspace.toAgentPath(path.join(root, 'external', 'a.ts'))).toBe(path.join(input.extraDirs![1], 'a.ts'));

    await handle.close({ reason: 'navigation' });
    host.dispose();
  });

  it('answers lookups the task computer cannot map on this computer and forwards the rest', async () => {
    const project = path.join(root, 'work', 'proj');
    const external = path.join(root, 'external');
    fs.mkdirSync(external);
    write(path.join(project, 'hello.txt'), 'hi');
    write(path.join(root, 'work', '.git', 'HEAD'), 'ref: refs/heads/main\n');
    write(path.join(root, '.bashrc'), 'export TASK_SHELL_CONFIG=1\n');
    const pluginMarkers = ['.codex-plugin', '.claude-plugin', '.cursor-plugin'];
    for (const marker of pluginMarkers) {
      write(path.join(root, 'work', marker, 'plugin.json'), JSON.stringify({ name: 'qa-plugin' }));
    }
    const inputs: HostedStartInput[] = [];
    let stop!: () => void;
    const stopped = new Promise<void>((resolve) => { stop = resolve; });
    const host = createRemoteAgentHost({ checkHostedReserve: async () => 'ok' as const, 
      isAgentAvailable: () => true,
      startHosted: async (input) => {
        inputs.push(input);
        return {
          ...idleHandle(input),
          async close() { stop(); },
          events: () => ({
            [Symbol.asyncIterator]: (): AsyncIterator<AgentEvent> => ({
              next: async () => {
                await stopped;
                return { done: true, value: undefined };
              },
            }),
          }),
        };
      },
      isControllerAuthorized: () => true,
      captureOwner: () => 'owner',
      isOwnerCurrent: () => true,
      runsRoot: path.join(root, 'host'),
    });
    const forwarded = new Set<number>();
    const handle = await startRemoteAgentSession('claude-code', {
      sessionId: 'task-lookups',
      workingDir: project,
      extraDirs: [external],
      model: 'claude-opus',
      permissionMode: 'default',
    }, {
      invoke: async (args) => {
        const request = JSON.parse(JSON.stringify(args[0])) as { op: string };
        if (request.op === 'push') return {};
        const result = JSON.parse(JSON.stringify(await host.handle('controller-1', request) ?? null)) as { runs?: Array<{ data?: string }> } | null;
        for (const run of request.op === 'poll' ? result?.runs ?? [] : []) {
          for (const line of Buffer.from(run.data ?? '', 'base64').toString('utf8').split('\n').filter(Boolean)) {
            const item = JSON.parse(line) as { t?: string; kind?: string; data?: string };
            if (item.t === 'ws' && item.kind === 'message' && item.data) forwarded.add((JSON.parse(item.data) as { id: number }).id);
          }
        }
        return result;
      },
      rgPath: RG,
      prepareMcp: async () => ({ servers: new Map(), dispose() {} }),
      collectProjectFiles: async () => [],
      collectAncestorMarkers,
      isGitRepo: async () => false,
      newId: randomUUID,
    });
    const [input] = inputs;
    const mapped = new ExecutorWorkspace({ workingDir: project, aliases: shadowAliases(
      { ...input, virtualWorkspace: true }, project, [], { extraDirs: [external], writableDirs: [] },
    ) });
    let top = input.shadowDir;
    while (mapped.localPathFromAgent(path.dirname(top)) !== null && path.dirname(top) !== top) top = path.dirname(top);
    const padded = path.dirname(top);
    expect(padded.startsWith(path.join(input.mirrorRoot, 'workspace'))).toBe(true);
    const parent = path.dirname(input.shadowDir);
    const grandparent = path.dirname(parent);
    const mappedCaseVariants = process.platform === 'win32' ? [
      path.join(input.mirrorRoot, 'HOME'),
      path.join(input.mirrorRoot, 'TMP'),
      path.join(input.mirrorRoot, 'ADDITIONAL', path.basename(input.extraDirs![0]).toUpperCase()),
    ] : [];
    for (const target of mappedCaseVariants) expect(fs.existsSync(mapped.resolve(target))).toBe(true);
    const cases = [
      ...mappedCaseVariants.map((target) => ({ target, local: false })),
      { target: path.join(input.shadowDir, 'hello.txt'), local: false },
      { target: path.join(input.shadowDir, '.git'), local: false },
      { target: path.join(parent, '.git'), local: false },
      { target: path.join(parent, '.git', 'HEAD'), local: false },
      ...pluginMarkers.flatMap(marker => [
        { target: path.join(parent, marker, 'plugin.json'), local: false },
        { target: path.join(root, 'work', marker, 'plugin.json'), local: false },
      ]),
      { target: path.join(top, 'not-a-marker'), local: false },
      { target: path.join(input.mirrorRoot, 'home', '.agents', 'skills'), local: false },
      { target: path.join(path.parse(input.mirrorRoot).root, 'not-a-cindy-dir', 'tool'), local: false },
      { target: path.join(root, '.bashrc'), local: false },
      { target: path.join(root, 'work', '.git', 'HEAD'), local: false },
      { target: path.join(root, '.codex-plugin', 'plugin.json'), local: true },
      { target: path.join(grandparent, '.git'), local: true },
      { target: path.join(grandparent, '.cursor-plugin', 'plugin.json'), local: true },
      { target: path.join(padded, '.git'), local: true },
      { target: path.join(padded, '.codex-plugin', 'plugin.json'), local: true },
      { target: path.join(input.mirrorRoot, 'workspace', '.agents', 'skills'), local: true },
      { target: path.join(path.dirname(path.dirname(input.mirrorRoot)), '.claude-plugin', 'plugin.json'), local: false },
    ];
    const ws = new WebSocket(`${input.tunnel.url.replace(/^http/, 'ws')}/ws/exec-server`, { headers: { authorization: `Bearer ${input.tunnel.token}` } });
    const replies = new Map<number, { error?: { code?: number } }>();
    ws.on('message', (data) => {
      const message = JSON.parse(String(data)) as { id: number; error?: { code?: number } };
      replies.set(message.id, message);
    });
    await once(ws, 'open');
    try {
      cases.forEach(({ target }, index) => ws.send(JSON.stringify({ id: index + 1, method: 'fs/getMetadata', params: { path: pathToFileURL(target).href } })));
      const localIds = cases.flatMap(({ local }, index) => local ? [index + 1] : []);
      const forwardedIds = cases.flatMap(({ local }, index) => local ? [] : [index + 1]);
      await vi.waitFor(() => {
        expect([...replies.keys()].sort((a, b) => a - b)).toEqual(localIds);
        expect([...forwarded].sort((a, b) => a - b)).toEqual(forwardedIds);
      });
      for (const id of localIds) expect(replies.get(id)?.error?.code).toBe(EXEC_SERVER_NOT_FOUND_CODE);
      for (const { target } of cases.filter(({ local }) => local)) {
        const real = mapped.localPathFromAgent(target) ?? target;
        expect(fs.existsSync(real)).toBe(false);
      }
      expect(fs.existsSync(mapped.localPathFromAgent(path.join(parent, '.git', 'HEAD'))!)).toBe(true);
      expect(fs.readFileSync(path.join(root, '.bashrc'), 'utf8')).toContain('TASK_SHELL_CONFIG');
    } finally {
      ws.close();
      await handle.close({ reason: 'navigation' });
      host.dispose();
    }
  });

  it.each([
    { direction: 'upgrade', resumeSessionId: undefined, expectLegacyActive: false },
    { direction: 'downgrade', resumeSessionId: 'native-before-update', expectLegacyActive: true },
  ])('forwards historical twin workspace lookups over /ws/exec-server across $direction', async ({ direction, resumeSessionId, expectLegacyActive }) => {
    const project = path.join(root, 'work', 'proj');
    write(path.join(project, 'hello.txt'), 'hello twin');
    write(path.join(project, 'src', 'entry.ts'), 'export const ok = true;\n');
    write(path.join(root, 'work', 'shared.md'), 'shared parent\n');
    const inputs: HostedStartInput[] = [];
    let stop!: () => void;
    const stopped = new Promise<void>((resolve) => { stop = resolve; });
    const host = createRemoteAgentHost({ checkHostedReserve: async () => 'ok' as const, 
      isAgentAvailable: () => true,
      startHosted: async (input) => {
        inputs.push(input);
        return {
          ...idleHandle(input),
          async close() { stop(); },
          events: () => ({
            [Symbol.asyncIterator]: (): AsyncIterator<AgentEvent> => ({
              next: async () => {
                await stopped;
                return { done: true, value: undefined };
              },
            }),
          }),
        };
      },
      isControllerAuthorized: () => true,
      captureOwner: () => 'owner',
      isOwnerCurrent: () => true,
      runsRoot: path.join(root, 'host'),
    });
    const forwarded = new Set<number>();
    const handle = await startRemoteAgentSession('claude-code', {
      sessionId: `twin-lookups-${direction}`,
      workingDir: project,
      model: 'claude-opus',
      permissionMode: 'default',
      ...(resumeSessionId ? { resumeSessionId } : {}),
    }, {
      invoke: async (args) => {
        const request = JSON.parse(JSON.stringify(args[0])) as { op: string };
        if (request.op === 'push') return {};
        const result = JSON.parse(JSON.stringify(await host.handle('controller-1', request) ?? null)) as { runs?: Array<{ data?: string }> } | null;
        for (const run of request.op === 'poll' ? result?.runs ?? [] : []) {
          for (const line of Buffer.from(run.data ?? '', 'base64').toString('utf8').split('\n').filter(Boolean)) {
            const item = JSON.parse(line) as { t?: string; kind?: string; data?: string };
            if (item.t === 'ws' && item.kind === 'message' && item.data) forwarded.add((JSON.parse(item.data) as { id: number }).id);
          }
        }
        return result;
      },
      rgPath: RG,
      prepareMcp: async () => ({ servers: new Map(), dispose() {} }),
      collectProjectFiles: async () => [],
      collectAncestorMarkers,
      isGitRepo: async () => false,
      newId: randomUUID,
    });
    const [input] = inputs;
    const activeIsLegacy = path.relative(path.join(input.mirrorRoot, 'workspace'), input.shadowDir).split(path.sep).every((seg) => seg === 'p');
    expect(activeIsLegacy).toBe(expectLegacyActive);
    const twinDirRaw = twinWorkspaceDir(input.shadowDir, input.mirrorRoot);
    expect(twinDirRaw).not.toBeNull();
    const twinDir = path.resolve(twinDirRaw!);
    const mapped = new ExecutorWorkspace({
      workingDir: project,
      aliases: shadowAliases({ ...input, virtualWorkspace: true }, project, []),
    });
    let twinTop = twinDir;
    while (mapped.localPathFromAgent(path.dirname(twinTop)) !== null && path.dirname(twinTop) !== twinTop) twinTop = path.dirname(twinTop);
    const twinPadded = path.dirname(twinTop);
    expect(twinPadded.startsWith(path.join(input.mirrorRoot, 'workspace'))).toBe(true);
    expect(fs.readFileSync(mapped.resolve(path.join(twinDir, 'hello.txt')), 'utf8')).toBe('hello twin');
    expect(fs.readFileSync(mapped.resolve(path.join(path.dirname(twinDir), 'shared.md')), 'utf8')).toBe('shared parent\n');
    expect(mapped.localPathFromAgent(path.join(twinPadded, '.git'))).toBeNull();

    const messages: Array<{ id: number; payload: object; local: boolean }> = [
      { id: 1, payload: { id: 1, method: 'fs/readFile', params: { path: pathToFileURL(path.join(twinDir, 'hello.txt')).href } }, local: false },
      { id: 2, payload: { id: 2, method: 'fs/getMetadata', params: { path: pathToFileURL(path.join(twinDir, 'hello.txt')).href } }, local: false },
      { id: 3, payload: { id: 3, method: 'fs/canonicalize', params: { path: pathToFileURL(path.join(twinDir, 'hello.txt')).href } }, local: false },
      { id: 4, payload: { id: 4, method: 'fs/readDirectory', params: { path: pathToFileURL(path.join(twinDir, 'src')).href } }, local: false },
      { id: 5, payload: { id: 5, method: 'fs/getMetadata', params: { path: pathToFileURL(path.join(path.dirname(twinDir), 'shared.md')).href } }, local: false },
      { id: 6, payload: { id: 6, method: 'fs/getMetadata', params: { path: pathToFileURL(path.join(twinTop, 'not-a-marker')).href } }, local: false },
      {
        id: 7,
        payload: {
          id: 7,
          method: 'fs/getMetadataBatch',
          params: {
            paths: [
              pathToFileURL(path.join(twinPadded, '.git')).href,
              pathToFileURL(path.join(twinDir, 'hello.txt')).href,
            ],
          },
        },
        local: false,
      },
      { id: 8, payload: { id: 8, method: 'fs/getMetadata', params: { path: pathToFileURL(path.join(twinPadded, '.git')).href } }, local: true },
      { id: 9, payload: { id: 9, method: 'fs/readFile', params: { path: pathToFileURL(path.join(twinPadded, 'nope.txt')).href } }, local: true },
      { id: 10, payload: { id: 10, method: 'fs/getMetadata', params: { path: pathToFileURL(path.join(input.mirrorRoot, 'workspace', '.git')).href } }, local: true },
      {
        id: 11,
        payload: {
          id: 11,
          method: 'fs/getMetadataBatch',
          params: {
            paths: [
              pathToFileURL(path.join(twinPadded, '.git')).href,
              pathToFileURL(path.join(input.mirrorRoot, 'workspace', '.git')).href,
            ],
          },
        },
        local: true,
      },
    ];
    const ws = new WebSocket(`${input.tunnel.url.replace(/^http/, 'ws')}/ws/exec-server`, { headers: { authorization: `Bearer ${input.tunnel.token}` } });
    const replies = new Map<number, { error?: { code?: number }; result?: { results?: Array<{ Err?: { code?: number } }> } }>();
    ws.on('message', (data) => {
      const message = JSON.parse(String(data)) as { id: number; error?: { code?: number }; result?: { results?: Array<{ Err?: { code?: number } }> } };
      replies.set(message.id, message);
    });
    await once(ws, 'open');
    try {
      for (const item of messages) ws.send(JSON.stringify(item.payload));
      const localIds = messages.filter((item) => item.local).map((item) => item.id);
      const forwardedIds = messages.filter((item) => !item.local).map((item) => item.id);
      await vi.waitFor(() => {
        expect([...replies.keys()].sort((a, b) => a - b)).toEqual(localIds);
        expect([...forwarded].sort((a, b) => a - b)).toEqual(forwardedIds);
      });
      for (const id of [8, 9, 10]) expect(replies.get(id)?.error?.code).toBe(EXEC_SERVER_NOT_FOUND_CODE);
      expect(replies.get(11)?.result?.results?.every((entry) => entry.Err?.code === EXEC_SERVER_NOT_FOUND_CODE)).toBe(true);
    } finally {
      ws.close();
      await handle.close({ reason: 'navigation' });
      host.dispose();
    }
  });

  it.each([
    { active: 'named' as const, levels: NAMED_WORKSPACE_LEVELS, resume: true },
    { active: 'expanded' as const, levels: LEGACY_WORKSPACE_SEGMENTS.length, resume: true },
    { active: 'legacy' as const, levels: LEGACY_WORKSPACE_SEGMENTS.length, resume: false },
  ])('shortcuts lookups outside the workspace layout of a deep project with a $active active directory', async ({ active, levels, resume }) => {
    const outer = path.join(root, 'outer', ...Array<string>(LEGACY_WORKSPACE_SEGMENTS.length - levels).fill('nested'));
    const project = Array.from({ length: levels }, (_, index) => `d${index}`)
      .reduce((dir, name) => path.join(dir, name), outer);
    const home = path.join(root, 'home');
    write(path.join(home, '.claude', 'imports'), 'personal import');
    const ancestorNote = path.join(outer, 'shared', 'notes.md');
    write(path.join(project, 'probe.txt'), 'deep probe');
    const original = `project rules\nsee ${ancestorNote}\n`;
    const ref = '../'.repeat(levels) + 'imported.md';
    const missing = '../'.repeat(levels + 1) + 'a/imported.md';
    write(path.join(project, 'CLAUDE.md'), `${original}@${ref},\n\`@${ref}\`\n@${missing}\n`);
    write(path.join(project, '.claude', 'rules', 'imports.md'), `@${path.join(outer, 'd0', 'mapped-import.md')}\n@${path.join(outer, 'imported.md')}\n`);
    const mappedRule = active === 'expanded' ? 'AGENTS.md' : 'CLAUDE.md';
    write(path.join(outer, 'd0', mappedRule), 'mapped ancestor\n');
    if (active !== 'expanded') {
      write(path.join(outer, 'd0', 'CLAUDE.local.md'), 'mapped local rules\n');
    }
    write(path.join(outer, 'AGENTS.md'), 'other rules\n');
    if (active !== 'named') {
      write(path.join(outer, 'CLAUDE.md'), 'container ancestor\n');
      write(path.join(outer, 'CLAUDE.local.md'), 'container local rules\n');
    }
    if (active === 'expanded') {
      write(path.resolve(project, '../'.repeat(14), 'CLAUDE.md'), 'level 14');
      write(path.resolve(project, '../'.repeat(15), 'CLAUDE.md'), 'level 15');
    }
    write(path.join(outer, 'd0', 'mapped-import.md'), 'mapped import\n');
    write(path.join(outer, 'imported.md'), 'container import\n@nested/detail.txt\n@d0/mapped-import.md\n@a/mapped-import.md\n');
    write(path.join(outer, 'nested', 'detail.txt'), 'nested import');
    const controllerKey = createHash('sha256').update('controller-1').digest('hex').slice(0, 16);
    if (resume) {
      const store = createWorkspaceLayoutStore(path.join(root, 'host', 'workspace-layouts'), () => {});
      await store.record(controllerKey, ['sdk-1'], namedWorkspaceSegments(controllerKey));
      await store.flush();
    }
    const inputs: HostedStartInput[] = [];
    const host = createRemoteAgentHost({ checkHostedReserve: async () => 'ok' as const, 
      isAgentAvailable: () => true,
      startHosted: async (input) => {
        inputs.push(input);
        let stop!: () => void;
        const stopped = new Promise<void>((resolve) => { stop = resolve; });
        return {
          ...idleHandle(input),
          async close() { stop(); },
          events: () => ({
            [Symbol.asyncIterator]: (): AsyncIterator<AgentEvent> => ({
              next: async () => {
                await stopped;
                return { done: true, value: undefined };
              },
            }),
          }),
        };
      },
      isControllerAuthorized: () => true,
      captureOwner: () => 'owner',
      isOwnerCurrent: () => true,
      runsRoot: path.join(root, 'host'),
    });
    const forwarded = new Set<number>();
    const open = (resumeSessionId?: string) => startRemoteAgentSession('claude-code', {
      sessionId: `deep-workspace-lookups-${active}`,
      workingDir: project,
      model: 'claude-opus',
      userPrompt: `inspect ${ancestorNote}`,
      permissionMode: 'default',
      ...(resumeSessionId ? { resumeSessionId } : {}),
    }, {
      invoke: async (args) => {
        const request = JSON.parse(JSON.stringify(args[0])) as { op: string };
        if (request.op === 'push') return {};
        const result = JSON.parse(JSON.stringify(await host.handle('controller-1', request) ?? null)) as { runs?: Array<{ data?: string }> } | null;
        for (const run of request.op === 'poll' ? result?.runs ?? [] : []) {
          for (const line of Buffer.from(run.data ?? '', 'base64').toString('utf8').split('\n').filter(Boolean)) {
            const item = JSON.parse(line) as { t?: string; kind?: string; data?: string };
            if (item.t === 'ws' && item.kind === 'message' && item.data) forwarded.add((JSON.parse(item.data) as { id: number }).id);
          }
        }
        return result;
      },
      rgPath: RG,
      prepareMcp: async () => ({ servers: new Map(), dispose() {} }),
      collectProjectFiles: collectProjectInstructionFiles,
      collectAncestorFiles: collectAncestorInstructionFiles,
      collectImports: (input) => collectInstructionImports(input, { env: {}, home }),
      collectPersonal: async () => ({
        personal: { memory: '@imports', instructions: `personal at ${ancestorNote}`, files: [] },
        roots: [],
      }),
      collectAncestorMarkers,
      isGitRepo: async () => false,
      newId: randomUUID,
    });
    const first = await open(resume ? 'sdk-1' : undefined);
    const instructions = (dir: string) => fs.readFileSync(path.join(dir, 'CLAUDE.md'), 'utf8');
    const initial = instructions(inputs[0].shadowDir);
    await first.close({ reason: 'navigation' });
    const handle = await open('sdk-1');
    const input = inputs[1];
    expect(instructions(input.shadowDir)).toBe(initial);
    const up = (from: string, count: number): string => {
      let dir = from;
      for (let index = 0; index < count; index += 1) dir = path.dirname(dir);
      return dir;
    };
    const containerDir = path.join(input.mirrorRoot, 'workspace');
    const activeSegments = path.relative(containerDir, input.shadowDir).split(path.sep);
    expect(activeSegments).toHaveLength(levels);
    const read = (file: string) => fs.readFileSync(file, 'utf8');
    const session = path.dirname(input.mirrorRoot);
    expect(read(path.join(session, 'CLAUDE.md'))).toBe('@imports');
    expect(read(path.join(session, 'imports'))).toBe('personal import');
    const remote = read(path.join(input.shadowDir, 'CLAUDE.md'));
    const rewritten = remote.match(/^@(.+),$/m)![1];
    expect(remote).toBe(`${original}@${rewritten},\n\`@${ref}\`\n@${missing}\n`);
    const copy = path.resolve(input.shadowDir, rewritten);
    expect(copy).not.toBe(path.join(containerDir, 'imported.md'));
    expect(path.extname(copy)).toBe('.md');
    const nested = path.resolve(path.dirname(copy), read(copy).match(/^container import\n@(.+)$/m)![1]);
    expect(path.extname(nested)).toBe('.txt');
    expect(read(nested)).toBe('nested import');
    const copyLines = read(copy).trim().split('\n');
    const mapped = path.resolve(path.dirname(copy), copyLines[2].slice(1));
    expect(mapped).toBe(path.join(up(input.shadowDir, levels - 1), 'mapped-import.md'));
    expect(copyLines[3]).toBe('@a/mapped-import.md');
    const rules = path.join(input.shadowDir, '.claude', 'rules');
    const refs = read(path.join(rules, 'imports.md')).trim().split('\n').map(line => path.resolve(rules, line.slice(1)));
    expect(refs).toEqual([path.join(up(input.shadowDir, levels - 1), 'mapped-import.md'), copy]);
    expect(input.personalInstructions).toBe(`personal at ${ancestorNote}`);
    expect(input.options.userPrompt).toBe(`inspect ${ancestorNote}`);
    const mappedAncestorDir = up(input.shadowDir, levels - 1);
    expect(mappedAncestorDir).toBe(path.join(containerDir, activeSegments[0]!));
    expect(fs.readFileSync(path.join(mappedAncestorDir, mappedRule), 'utf8')).toBe('mapped ancestor\n');
    if (active !== 'expanded') {
      expect(fs.readFileSync(path.join(mappedAncestorDir, 'CLAUDE.local.md'), 'utf8')).toBe('mapped local rules\n');
    }
    expect(fs.readFileSync(path.join(mappedAncestorDir, 'mapped-import.md'), 'utf8')).toBe('mapped import\n');
    const boundaryRules = path.join(containerDir, 'CLAUDE.md');
    const boundaryLocalRules = path.join(containerDir, 'CLAUDE.local.md');
    if (active !== 'named') {
      expect(fs.readFileSync(boundaryRules, 'utf8')).toBe('container ancestor\n');
      expect(fs.readFileSync(boundaryLocalRules, 'utf8')).toBe('container local rules\n');
    } else {
      expect(fs.existsSync(boundaryRules)).toBe(false);
      expect(fs.existsSync(boundaryLocalRules)).toBe(false);
    }
    expect(fs.existsSync(path.join(containerDir, 'AGENTS.md'))).toBe(false);
    expect(fs.existsSync(path.join(containerDir, 'imported.md'))).toBe(false);
    const twinDir = path.resolve(twinWorkspaceDir(input.shadowDir, input.mirrorRoot)!);

    if (resume) {
      expect(input.options.resumeSessionId).toBe('sdk-1');
      const namedDir = path.join(containerDir, ...namedWorkspaceSegments(controllerKey));
      expect(active === 'named' ? input.shadowDir : twinDir).toBe(namedDir);
      const mapped = new ExecutorWorkspace({
        workingDir: project,
        aliases: shadowAliases({ ...input, virtualWorkspace: true }, project, []),
      });
      for (const dir of [input.shadowDir, namedDir]) {
        expect(fs.readFileSync(mapped.resolve(path.join(dir, 'probe.txt')), 'utf8')).toBe('deep probe');
      }
    }
    if (active === 'expanded') {
      for (const level of [14, 15]) {
        const rule = path.join(up(input.shadowDir, level), 'CLAUDE.md');
        expect(fs.readFileSync(rule, 'utf8')).toBe(`level ${level}`);
      }
    }
    const sibling = path.join(containerDir, 'another-task', 'other.txt');
    const requests: Array<{ id: number; method: string; target?: string; targets?: string[]; local: boolean }> = [
      { id: 1, method: 'fs/getMetadata', target: path.join(input.shadowDir, 'probe.txt'), local: false },
      { id: 2, method: 'fs/getMetadata', target: path.join(mappedAncestorDir, mappedRule), local: false },
      { id: 3, method: 'fs/getMetadata', target: path.join(twinDir, 'hello.txt'), local: false },
      { id: 4, method: 'fs/getMetadata', target: sibling, local: true },
      { id: 5, method: 'fs/getMetadata', target: containerDir, local: true },
      { id: 6, method: 'fs/readFile', target: path.join(containerDir, '.git'), local: true },
      { id: 7, method: 'fs/getMetadataBatch', targets: [sibling, path.join(containerDir, 'nope.txt')], local: true },
      { id: 8, method: 'fs/readFile', target: boundaryRules, local: true },
    ];
    const ws = new WebSocket(`${input.tunnel.url.replace(/^http/, 'ws')}/ws/exec-server`, { headers: { authorization: `Bearer ${input.tunnel.token}` } });
    const replies = new Map<number, { error?: { code?: number }; result?: { results?: Array<{ Err?: { code?: number } }> } }>();
    ws.on('message', (data) => {
      const message = JSON.parse(String(data)) as { id: number; error?: { code?: number }; result?: { results?: Array<{ Err?: { code?: number } }> } };
      replies.set(message.id, message);
    });
    await once(ws, 'open');
    try {
      for (const request of requests) {
        const payload = request.method === 'fs/getMetadataBatch'
          ? { id: request.id, method: request.method, params: { paths: request.targets!.map((target) => pathToFileURL(target).href) } }
          : { id: request.id, method: request.method, params: { path: pathToFileURL(request.target!).href } };
        ws.send(JSON.stringify(payload));
      }
      const localIds = requests.filter((request) => request.local).map((request) => request.id);
      const forwardedIds = requests.filter((request) => !request.local).map((request) => request.id);
      await vi.waitFor(() => {
        expect([...replies.keys()].sort((a, b) => a - b)).toEqual(localIds);
        expect([...forwarded].sort((a, b) => a - b)).toEqual(forwardedIds);
      });
      for (const id of localIds.filter((id) => id !== 7)) expect(replies.get(id)?.error?.code).toBe(EXEC_SERVER_NOT_FOUND_CODE);
      expect(replies.get(7)?.result?.results?.every((entry) => entry.Err?.code === EXEC_SERVER_NOT_FOUND_CODE)).toBe(true);
    } finally {
      ws.close();
      await handle.close({ reason: 'navigation' });
      await host.dispose();
    }
  });

  it('re-arms manifest batching during hosted send turns and records link progress for synthetic replies', async () => {
    const project = path.join(root, 'turn-batch-project');
    fs.mkdirSync(path.join(project, '.agents', 'skills', 's1'), { recursive: true });
    let hostInput!: HostedStartInput;
    let stop!: () => void;
    const stopped = new Promise<void>((resolve) => { stop = resolve; });
    let sendEntered!: () => void;
    const sendStarted = new Promise<void>((resolve) => { sendEntered = resolve; });
    let releaseSend!: () => void;
    const sendGate = new Promise<void>((resolve) => { releaseSend = resolve; });
    let clock = 10_000;
    const host = createRemoteAgentHost({ checkHostedReserve: async () => 'ok' as const, 
      now: () => clock,
      isAgentAvailable: () => true,
      startHosted: async (input) => {
        hostInput = input;
        return {
          ...idleHandle(input),
          async send() {
            sendEntered();
            await sendGate;
          },
          async close() { stop(); },
          events: () => ({
            [Symbol.asyncIterator]: (): AsyncIterator<AgentEvent> => ({
              next: async () => {
                await stopped;
                return { done: true, value: undefined };
              },
            }),
          }),
        };
      },
      isControllerAuthorized: () => true,
      captureOwner: () => 'owner',
      isOwnerCurrent: () => true,
      runsRoot: path.join(root, 'host-turn-batch'),
    });
    const forwarded: Array<{ runId: string; connId: string; rpc: { id: string | number; method: string; params?: { path?: string } } }> = [];
    const handle = await startRemoteAgentSession('claude-code', {
      sessionId: 'turn-batch-session',
      workingDir: project,
      model: 'claude-opus',
      permissionMode: 'default',
    }, {
      invoke: async (args) => {
        const request = JSON.parse(JSON.stringify(args[0])) as { op: string };
        if (request.op === 'push') return {};
        const result = JSON.parse(JSON.stringify(await host.handle('controller-1', request) ?? null)) as { runs?: Array<{ runId: string; data?: string }> } | null;
        for (const run of request.op === 'poll' ? result?.runs ?? [] : []) {
          for (const line of Buffer.from(run.data ?? '', 'base64').toString('utf8').split('\n').filter(Boolean)) {
            const item = JSON.parse(line) as { t?: string; kind?: string; connId?: string; data?: string };
            if (item.t === 'ws' && item.kind === 'message' && item.connId && item.data) {
              forwarded.push({ runId: run.runId, connId: item.connId, rpc: JSON.parse(item.data) });
            }
          }
        }
        return result;
      },
      rgPath: RG,
      prepareMcp: async () => ({ servers: new Map(), dispose() {} }),
      collectProjectFiles: async () => [],
      collectAncestorMarkers,
      isGitRepo: async () => false,
      newId: randomUUID,
    });
    const ws = new WebSocket(`${hostInput.tunnel.url.replace(/^http/, 'ws')}/ws/exec-server`, {
      headers: { authorization: `Bearer ${hostInput.tunnel.token}` },
    });
    const replies = new Map<number, { error?: { code?: number } }>();
    ws.on('message', (data) => {
      const message = JSON.parse(String(data)) as { id: number; error?: { code?: number } };
      replies.set(message.id, message);
    });
    await once(ws, 'open');
    let pushSeq = 1;
    const pushReply = async (runId: string, connId: string, id: string | number) => {
      await host.handle('controller-1', {
        op: 'push',
        runId,
        seq: pushSeq++,
        frames: [{ connId, kind: 'message', data: JSON.stringify({ id, error: { code: EXEC_SERVER_NOT_FOUND_CODE, message: 'missing' } }) }],
      });
    };
    try {
      const skillDir = path.join(hostInput.shadowDir, '.agents', 'skills', 's1');
      const primaryUri = pathToFileURL(path.join(skillDir, '.codex-plugin', 'plugin.json')).href;
      const siblingUri = pathToFileURL(path.join(skillDir, '.claude-plugin', 'plugin.json')).href;
      const sendPromise = handle.send({ type: 'user', content: 'start turn' });
      await sendStarted;
      ws.send(JSON.stringify({ id: 1, method: 'fs/getMetadata', params: { path: primaryUri, sandbox: null } }));
      await vi.waitFor(() => {
        expect(forwarded.some((item) => typeof item.rpc.id === 'string' && item.rpc.id.startsWith('cindy-startup-') && item.rpc.params?.path === siblingUri)).toBe(true);
      });
      const siblingForward = forwarded.find((item) => typeof item.rpc.id === 'string' && item.rpc.params?.path === siblingUri)!;
      const primaryForward = forwarded.find((item) => typeof item.rpc.id === 'string' && item.rpc.params?.path === primaryUri)!;
      const activityBefore = hostInput.tunnel.linkActivity?.().lastActivityAt ?? 0;
      clock += 5_000;
      await pushReply(siblingForward.runId, siblingForward.connId, siblingForward.rpc.id);
      expect(hostInput.tunnel.linkActivity?.().lastActivityAt).toBe(clock);
      expect(hostInput.tunnel.linkActivity?.().lastActivityAt).toBeGreaterThan(activityBefore);
      expect(replies.has(1)).toBe(false);
      await pushReply(primaryForward.runId, primaryForward.connId, primaryForward.rpc.id);
      await vi.waitFor(() => expect(replies.get(1)?.error?.code).toBe(EXEC_SERVER_NOT_FOUND_CODE));
      ws.send(JSON.stringify({ id: 2, method: 'fs/getMetadata', params: { path: siblingUri, sandbox: null } }));
      await vi.waitFor(() => expect(replies.get(2)?.error?.code).toBe(EXEC_SERVER_NOT_FOUND_CODE));
      releaseSend();
      await sendPromise;
      ws.send(JSON.stringify({ id: 3, method: 'fs/getMetadata', params: { path: siblingUri, sandbox: null } }));
      await vi.waitFor(() => expect(forwarded.some((item) => item.rpc.id === 3)).toBe(true));
    } finally {
      releaseSend();
      ws.close();
      await handle.close({ reason: 'navigation' });
      host.dispose();
    }
  });
});
