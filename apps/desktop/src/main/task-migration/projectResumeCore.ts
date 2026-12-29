import fs from 'node:fs/promises';
import path from 'node:path';
import type { MigrationFile, PeerUploadCheckpoint, ProjectCopyRequest, ProjectTransferStats } from '@cindy/device-link';
import { publishProject, stageProject, type ProjectSender } from './projectTransferCore.js';
import { createProjectPull } from './projectPullCore.js';
import { stageProjectDelta } from './projectDeltaCore.js';

export interface ProjectFileCheckpoint {
  partBytes?: number;
  parts: PeerUploadCheckpoint[];
}

type Snapshot = Awaited<ReturnType<typeof stageProject>>;
type Receipt = { pullToken?: string; moveToken?: string; file: MigrationFile; transfer: ProjectTransferStats };
type Active = {
  owner: object;
  access?: string;
  pull?: ReturnType<typeof createProjectPull>;
  expiresAt?: number;
  projectHistory?: boolean;
  projectReplay?: boolean;
  deltas?: Map<number, { mask: string; reply: Awaited<ReturnType<typeof stageProjectDelta>> }>;
  peer: string;
  roots: string[];
  directory: string;
  snapshot?: Snapshot;
  moveToken?: string;
  files: Map<string, ProjectFileCheckpoint>;
  busy: boolean;
  timer?: ReturnType<typeof setTimeout>;
  receipt?: Receipt;
};

function stats(files: Active['files']): ProjectTransferStats {
  let resumedBytes = 0;
  const paths = new Set<'direct' | 'relay'>();
  for (const { parts } of files.values())
    for (const part of parts) {
      resumedBytes += part.resumedBytes ?? 0;
      for (const route of part.paths ?? []) paths.add(route);
    }
  return { resumedBytes, paths: [...paths] };
}

export function createProjectResumes() {
  const states = new Map<string, Active>();
  async function release(state: Active) {
    state.snapshot = undefined;
    state.pull = undefined;
    state.files.clear();
    if (state.directory) await fs.rm(state.directory, { recursive: true, force: true });
    state.directory = '';
  }
  function expire(id: string, state: Active) {
    if (states.get(id) === state) states.delete(id);
    clearTimeout(state.timer);
    return release(state);
  }
  function schedule(id: string, state: Active) {
    clearTimeout(state.timer);
    state.expiresAt = Date.now() + 30 * 60_000;
    state.timer = setTimeout(() => {
      void expire(id, state).catch(() => undefined);
    }, 30 * 60_000);
    state.timer.unref();
  }
  async function serve(
    request: Extract<ProjectCopyRequest, {action: 'project-read' | 'project-release' | 'project-delta'}>,
    owner: object,
    peer: string,
    access: () => string,
    check: () => void,
  ) {
    check();
    const pair = [...states].find(([, entry]) => entry.receipt?.pullToken === request.token);
    if (!pair) throw new Error('MIGRATION_ACCESS_REVOKED');
    const [id, state] = pair;
    const verify = () => {
      check();
      if (states.get(id) !== state || state.owner !== owner || state.peer !== peer ||
          state.access !== access() || !state.expiresAt || Date.now() >= state.expiresAt)
        throw new Error('MIGRATION_ACCESS_REVOKED');
    };
    verify();
    if (!state.pull || state.busy) throw new Error('MIGRATION_TASK_RUNNING');
    if (request.action === 'project-release') {
      await expire(id, state);
      return;
    }
    state.busy = true;
    try {
      if (request.action === 'project-delta') {
        if (!state.deltas) throw new Error('MIGRATION_ACCESS_REVOKED');
        const tree = state.snapshot?.trees[request.tree];
        if (!tree) throw new Error('MIGRATION_ACCESS_REVOKED');
        const cached = state.deltas.get(request.tree);
        if (cached && cached.mask !== request.mask) throw new Error('MIGRATION_WORKSPACE_CHANGED');
        const reply = cached?.reply ?? await stageProjectDelta(tree, request.mask, verify, state.pull.register);
        verify();
        state.deltas.set(request.tree, { mask: request.mask, reply });
        schedule(id, state);
        return { projectDeltaArchive: reply };
      }
      const block = await state.pull.block(request.ticket, request.offset, verify);
      verify();
      schedule(id, state);
      return block;
    } finally {
      state.busy = false;
    }
  }
  async function transfer(input: {
    id: string;
    owner: object;
    peer: string;
    access?: string;
    roots: string[];
    root: string;
    source: Omit<ProjectSender, 'send'>;
    current(): boolean;
    issueMove?(snapshot: Snapshot): Promise<string | undefined>;
    upload(file: string, checkpoint: ProjectFileCheckpoint): Promise<MigrationFile>;
  }): Promise<Receipt> {
    const { id, owner, peer, roots, source } = input;
    source.check();
    let state = states.get(id);
    if (state) {
      if (
        state.owner !== owner ||
        state.projectHistory !== source.projectHistory ||
        state.projectReplay !== source.projectReplay ||
        !!state.deltas !== !!source.projectDelta ||
        state.peer !== peer ||
        JSON.stringify(state.roots) !== JSON.stringify(roots)
      )
        throw new Error('MIGRATION_ACCESS_REVOKED');
      if (state.busy) throw new Error('MIGRATION_TASK_RUNNING');
      if (state.access !== input.access || (state.expiresAt && Date.now() >= state.expiresAt)) {
        await expire(id, state);
        throw new Error('MIGRATION_ACCESS_REVOKED');
      }
      if (state.receipt) return state.receipt;
      clearTimeout(state.timer);
    } else {
      if (states.size >= 64) {
        const oldest = [...states].find(([, entry]) => !entry.busy && entry.receipt && !entry.pull);
        if (!oldest) throw new Error('MIGRATION_NO_SPACE');
        states.delete(oldest[0]);
        clearTimeout(oldest[1].timer);
      }
      state = {
        owner,
        access: input.access,
        projectHistory: source.projectHistory,
        projectReplay: source.projectReplay,
        deltas: source.projectDelta ? new Map() : undefined,
        peer,
        roots: [...roots],
        directory: '',
        files: new Map(),
        busy: true,
      };
      states.set(id, state);
    }
    const active = state;
    active.busy = true;
    try {
      if (!active.snapshot) {
        active.directory = await fs.mkdtemp(path.join(input.root, 'resume-'));
        source.check();
        active.snapshot = await stageProject(roots, active.directory, source);
        source.check();
        active.moveToken = await input.issueMove?.(active.snapshot);
      }
      if (active.access !== undefined) active.pull = createProjectPull(active.directory);
      const file = await publishProject(active.snapshot, active.directory, async (file) => {
        source.check();
        if (active.pull) return active.pull.register(file, source.check);
        const checkpoint = active.files.get(file) ?? { parts: [] };
        active.files.set(file, checkpoint);
        return input.upload(file, checkpoint);
      });
      source.check();
      const { moveToken } = active;
      active.receipt = {
        file, transfer: stats(active.files), ...(moveToken && { moveToken }),
        ...(active.pull && { pullToken: active.pull.token }),
      };
      if (!active.pull) await release(active);
      else if (!active.deltas) active.snapshot = undefined;
      return active.receipt;
    } finally {
      active.busy = false;
      if (!input.current() || (!active.receipt && (!active.snapshot || active.access !== undefined)))
        await expire(id, active);
      else schedule(id, active);
    }
  }
  return Object.assign(transfer, { serve });
}
