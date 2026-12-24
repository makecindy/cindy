import { mkdirSync, mkdtempSync, realpathSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { basename, dirname, join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { AgentEvent, UserMessage } from '@cindy/maker-core';
import { discoverWorkspace, enterWorkspace, pairWorkspace, transferWorkspace, unlinkWorkspace, workspaceCandidates, workspaceStatus } from '../../workspace-handoff.js';
import { createWorkspaceTurns } from '../workspaceTurns.js';

const local = { app: 'cindy', task: 'task-1' };
const peer = { app: 'other', task: 'task-2' };
const message: UserMessage = { type: 'user', content: 'continue' };
const done: AgentEvent = { type: 'done', data: {} };
const base = realpathSync.native(tmpdir());
let root: string;
let cwd: string;

beforeEach(() => {
  root = realpathSync.native(mkdtempSync(join(base, 'workspace-turn-')));
  cwd = join(root, 'project');
  mkdirSync(join(cwd, '.git'), { recursive: true });
  vi.stubEnv('WORKSPACE_HANDOFF_HOME', join(root, 'state'));
});

afterEach(() => {
  vi.unstubAllEnvs();
  if (dirname(root) === base && basename(root).startsWith('workspace-turn-')) rmSync(root, { recursive: true });
});

function fixture(agentDeviceId: string | null = null) {
  let listen: ((event: AgentEvent) => void) | undefined;
  let notify: ((status: 'closed') => void) | undefined;
  const turns = createWorkspaceTurns({
    workDir: cwd, id: local.task, remoteHostId: null, agentDeviceId,
    onStatusChange(fn) {
      notify = fn;
      return () => { notify = undefined; };
    },
    onEvent(fn) {
      listen = fn;
      return () => { listen = undefined; };
    },
  });
  return { ...turns, emit: (event: AgentEvent) => listen?.(event), close: () => notify?.('closed') };
}

describe('workspace handoff at local provider dispatch', () => {
  it('leaves ordinary tasks alone before pairing and after unlink', () => {
    const turns = fixture();
    expect(turns.reserve(1)).toBe(false);
    expect(turns.forProvider(1, message)).toBe(message);
    const pair = pairWorkspace(cwd, local, peer, false);
    unlinkWorkspace(cwd, pair.revision);
    expect(turns.reserve(2)).toBe(false);
    expect(turns.forProvider(2, message)).toBe(message);
  });

  it('registers the local task only after a successful discovery turn and releases on close', () => {
    discoverWorkspace(cwd);
    const turns = fixture();
    turns.reserve(1);
    turns.close();
    expect(workspaceCandidates(cwd)?.peers).toEqual([]);
    turns.reserve(2);
    turns.finish(2, done);
    expect(workspaceCandidates(cwd)?.peers).toEqual([local]);
  });

  it('reserves until the matching terminal event and excludes both foreign tasks and transfers', () => {
    const pair = pairWorkspace(cwd, peer, local, false);
    const turns = fixture();
    expect(() => turns.reserve(1)).toThrow();
    const owned = transferWorkspace(cwd, pair.revision, 'take over');
    expect(() => enterWorkspace(cwd, local.app, 'unrelated')).toThrow();
    expect(turns.reserve(2)).toBe(true);
    turns.finish(1, done);
    expect(() => transferWorkspace(cwd, owned.revision)).toThrow();
    turns.finish(2, done);
    expect(turns.reserve(3)).toBe(true);
    expect(turns.forProvider(3, message)).toBe(message);
    turns.finish(3, done);
  });

  it('keeps notes and replies out of background turns, including during discovery', () => {
    discoverWorkspace(cwd);
    const turns = fixture();
    turns.reserve(1, false);
    turns.finish(1, done);
    expect(workspaceCandidates(cwd)?.peers).toEqual([]);
    turns.reserve(2);
    turns.finish(2, done);
    enterWorkspace(cwd, peer.app, peer.task)!.finish(true);
    const picked = workspaceCandidates(cwd)!;
    const pair = pairWorkspace(cwd, local, peer, true, picked.id);
    turns.reserve(3, false);
    turns.emit({ type: 'text', data: { text: 'private', isFinal: true }, sessionTurnGeneration: 3 });
    turns.finish(3, done);
    const switched = transferWorkspace(cwd, pair.revision);
    const other = enterWorkspace(cwd, peer.app, peer.task)!;
    expect(other.context).toBeUndefined();
    other.finish(false);
    transferWorkspace(cwd, switched.revision, 'for desktop');
    expect(() => turns.reserve(4, false)).toThrow();
    expect(turns.reserve(5)).toBe(true);
    expect(turns.forProvider(5, message).content).toContain('for desktop');
    turns.finish(5, done);
  });

  it('retains the handoff after a refused, cancelled, failed or undispatched attempt', () => {
    const pair = pairWorkspace(cwd, peer, local, false);
    transferWorkspace(cwd, pair.revision, 'prior note');
    expect(() => fixture('remote').reserve(1)).toThrow();
    const turns = fixture();
    for (const event of [undefined, { type: 'error', data: {} }, { type: 'done', data: { cancelled: true } },
      { type: 'done', data: { status: 'cancelled' } }, { type: 'done', data: { silentStop: true } }] as const) {
      turns.reserve(1);
      expect(turns.forProvider(1, message).content).toContain('prior note');
      expect(turns.forProvider(2, message)).toBe(message);
      turns.finish(1, event);
    }
    turns.reserve(2);
    const input: UserMessage = { type: 'user', content: [{ type: 'image', path: 'a.png' }] };
    const outgoing = turns.forProvider(2, input);
    expect(outgoing.content).toEqual([{ type: 'text', text: expect.stringContaining('prior note') }, { type: 'image', path: 'a.png' }]);
    expect(input.content).toEqual([{ type: 'image', path: 'a.png' }]);
    turns.finish(2, done);
  });

  it.each([true, false])('only forwards the final visible message when enabled (%s)', (share) => {
    pairWorkspace(cwd, local, peer, share);
    const turns = fixture();
    turns.reserve(1);
    const text: AgentEvent = { type: 'text', data: { isFinal: true, text: 'visible' }, sessionTurnGeneration: 1 };
    turns.emit(text);
    const other = { ...text, data: { isFinal: true, text: 'excluded' } };
    turns.emit({ ...other, type: 'thinking' });
    turns.emit({ ...other, turnScope: 'background' });
    turns.emit({ ...other, sessionTurnGeneration: 2 });
    turns.emit({ ...other, standaloneText: true });
    turns.finish(1, done);
    transferWorkspace(cwd, workspaceStatus(cwd)!.revision);
    const received = enterWorkspace(cwd, peer.app, peer.task)!;
    expect(received.context).toBe(share ? 'visible' : undefined);
    received.finish(true);
  });
});
