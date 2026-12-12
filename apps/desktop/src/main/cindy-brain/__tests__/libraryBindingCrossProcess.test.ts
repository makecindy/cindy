import { spawn, type ChildProcess } from 'node:child_process';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { LibraryBindingStore, type LibraryBindingDeps } from '../libraryBinding.js';

const PEER = fileURLToPath(new URL('./fixtures/library-binding-peer.mjs', import.meta.url));
const GHOST_A = 'mivo-canvas';
const GHOST_B = 'note-board';

interface Peer {
  reachedLockOrExited: Promise<void>;
  exited: Promise<{ code: number | null; stderr: string; blocked: boolean }>;
}

describe('libraries-binding.json shared by a Desktop and a Host process', () => {
  let tmp: string;
  let bindingFile: string;
  let managedRoot: string;
  let defaultBase: string;
  let candidateA: string;
  let deps: LibraryBindingDeps;
  const children: ChildProcess[] = [];

  beforeEach(async () => {
    tmp = await fs.promises.mkdtemp(path.join(os.tmpdir(), 'cindy-library-binding-xproc-'));
    bindingFile = path.join(tmp, 'owners', 'k1', 'libraries-binding.json');
    managedRoot = path.join(tmp, 'managed');
    defaultBase = path.join(tmp, 'owners', 'k1', 'libraries');
    candidateA = path.join(tmp, 'picked-a');
    const candidateB = path.join(tmp, 'picked-b');
    for (const dir of [managedRoot, candidateA, candidateB]) await fs.promises.mkdir(dir, { recursive: true });
    deps = {
      getFile: () => bindingFile,
      getManagedRoots: () => [managedRoot],
      getDefaultRoot: (ghostId) => path.join(defaultBase, ghostId),
    };
    expect((await new LibraryBindingStore(deps).setBinding(GHOST_B, candidateB)).ok).toBe(true);
  });

  afterEach(async () => {
    vi.restoreAllMocks();
    for (const child of children.splice(0)) {
      if (child.exitCode === null && child.signalCode === null) child.kill('SIGKILL');
    }
    await fs.promises.rm(tmp, { recursive: true, force: true });
  });

  function startPeer(op: 'ready' | 'bind', ghostId: string, candidate = ''): Peer {
    const child = spawn(process.execPath, ['--import', 'tsx', PEER, op, bindingFile, managedRoot, defaultBase, ghostId, candidate], {
      env: { ...process.env, TSX_DISABLE_CACHE: '1' },
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    children.push(child);
    let stdout = '';
    let stderr = '';
    let reached!: () => void;
    const reachedLockOrExited = new Promise<void>((resolve) => { reached = resolve; });
    child.stdout!.on('data', (chunk) => {
      stdout += String(chunk);
      if (stdout.includes('blocked\n')) reached();
    });
    child.stderr!.on('data', (chunk) => { stderr += String(chunk); });
    const exited = new Promise<{ code: number | null; stderr: string; blocked: boolean }>((resolve, reject) => {
      child.once('error', reject);
      child.once('close', (code) => {
        reached();
        resolve({ code, stderr, blocked: stdout.includes('blocked\n') });
      });
    });
    return { reachedLockOrExited, exited };
  }

  function runPeerInsideFirstBindingRead(op: 'ready' | 'bind', ghostId: string, candidate?: string): { peer: () => Peer } {
    let peer: Peer | null = null;
    const realRead = fs.promises.readFile.bind(fs.promises);
    vi.spyOn(fs.promises, 'readFile').mockImplementation((async (...args: Parameters<typeof fs.promises.readFile>) => {
      const result = await realRead(...args);
      if (!peer && args[0] === bindingFile) {
        peer = startPeer(op, ghostId, candidate);
        await peer.reachedLockOrExited;
      }
      return result;
    }) as typeof fs.promises.readFile);
    return { peer: () => { if (!peer) throw new Error('peer never started'); return peer; } };
  }

  function readBindings(): Record<string, { root: string; libraryReady?: boolean }> {
    return JSON.parse(fs.readFileSync(bindingFile, 'utf8')).bindings;
  }

  it('keeps the Host libraryReady mark when a Desktop bind runs in the same window', async () => {
    const window = runPeerInsideFirstBindingRead('ready', GHOST_B);

    expect((await new LibraryBindingStore(deps).setBinding(GHOST_A, candidateA)).ok).toBe(true);
    const peer = await window.peer().exited;
    expect(peer.code, peer.stderr).toBe(0);

    const bindings = readBindings();
    expect(bindings[GHOST_A]?.root).toBe(candidateA);
    expect(bindings[GHOST_B]?.libraryReady, 'the Host ready mark must survive the Desktop bind').toBe(true);
    expect(peer.blocked, 'the Host write waited for the Desktop lock').toBe(true);
  });

  it('keeps the Desktop library location when a Host ready mark runs in the same window', async () => {
    const window = runPeerInsideFirstBindingRead('bind', GHOST_A, candidateA);

    await new LibraryBindingStore(deps).markLibraryReady(GHOST_B);
    const peer = await window.peer().exited;
    expect(peer.code, peer.stderr).toBe(0);

    const bindings = readBindings();
    expect(bindings[GHOST_B]?.libraryReady).toBe(true);
    expect(bindings[GHOST_A]?.root, 'the Desktop bind must survive the Host ready mark').toBe(candidateA);
    expect(peer.blocked, 'the Desktop write waited for the Host lock').toBe(true);
  });
});
