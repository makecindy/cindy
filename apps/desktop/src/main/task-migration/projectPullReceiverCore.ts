import {
  PROJECT_READ_BYTES,
  parsePeerAttachmentRef,
  uploadPeerAttachment,
  type MigrationFile,
  type MigrationFileRef,
  type PeerUploadCheckpoint,
  type ProjectTransferStats,
  type TaskMigrationView,
} from '@cindy/device-link';
import { projectFiles, type ProjectInbox, type ProjectPullPorts } from './projectBatchCore.js';
import { readProjectOffer, type ProjectReceiver } from './projectTransferCore.js';

interface PartialCopy {
  owner: object;
  device: string;
  source: string;
  files: Map<string, { part: MigrationFileRef; checkpoint: PeerUploadCheckpoint }>;
  paths: Set<'direct' | 'relay'>;
  busy: boolean;
  expires?: ReturnType<typeof setTimeout>;
  discard?: () => Promise<void>;
}

function invalid(): never {
  throw new Error('MIGRATION_INVALID_FILE');
}

export function createProjectPullReceiver() {
  const pending = new Map<string, PartialCopy>();
  const receive = async (input: {
    manifestOnly?: boolean;
    cached?: Awaited<ReturnType<typeof readProjectOffer>>;
    select?(bundle: Awaited<ReturnType<typeof readProjectOffer>>): Promise<MigrationFile[]>;
    owner: object;
    token: string;
    device: string;
    source: string;
    file: MigrationFile;
    directory: string;
    inbox: ProjectInbox;
    pull: ProjectPullPorts;
    take: ProjectReceiver['receive'];
    check(): void;
    current(): boolean;
    read(ticket: string, offset: number, onResponsePath: (path: 'direct' | 'relay') => void): Promise<TaskMigrationView['projectBlock']>;
  }) => {
    const { token, device, source, owner, pull, check, current } = input;
    check();
    if (!/^[a-f0-9-]{36}$/.test(token)) invalid();
    const entry = pending.get(token);
    if (entry && (entry.owner !== owner || entry.source !== source || entry.device !== device))
      throw new Error('MIGRATION_ACCESS_REVOKED');
    if (entry?.busy) throw new Error('MIGRATION_TASK_RUNNING');
    if (!entry && pending.size >= 64) throw new Error('MIGRATION_NO_SPACE');
    const state: PartialCopy = entry ?? { owner, device, source, files: new Map(), paths: new Set(), busy: true };
    clearTimeout(state.expires);
    state.busy = true;
    pending.set(token, state);
    const expire = async () => {
      if (pending.get(token) !== state) return;
      pending.delete(token);
      clearTimeout(state.expires);
      for (const { part, checkpoint } of state.files.values()) {
        if (!current()) return;
        if (checkpoint.ticket) await input.inbox.discard(device, {
          ticket: checkpoint.ticket, size: part.size, sha256: part.sha256,
        }).catch(() => undefined);
      }
    };
    state.discard = expire;
    let resumedBytes = 0;
    let payloadBytes = 0;
    const seen = new Set<string>();
    const copy = async (part: MigrationFileRef, manifest: boolean) => {
      check();
      const ref = parsePeerAttachmentRef(part.ref);
      if (!ref || ref.size !== part.size || ref.sha256 !== part.sha256 || seen.has(ref.ticket)) invalid();
      seen.add(ref.ticket);
      const previous = state.files.get(ref.ticket);
      if (previous && previous.part.ref !== part.ref) invalid();
      const checkpoint: PeerUploadCheckpoint = previous?.checkpoint ?? {};
      if (!manifest) state.files.set(ref.ticket, { part: { ...part }, checkpoint });
      const read = async (start: number, size: number) => {
        const buffers: Buffer[] = [];
        for (let offset = start; offset < start + size; offset += PROJECT_READ_BYTES) {
          check();
          const received = new Set<'direct' | 'relay'>();
          const result = await input.read(ref.ticket, offset, path => received.add(path));
          check();
          const length = Math.min(start + size - offset, PROJECT_READ_BYTES);
          if (result?.offset !== offset || typeof result.data !== 'string' ||
              result.data.length !== Math.ceil(length / 3) * 4) invalid();
          const data = Buffer.from(result.data, 'base64');
          if (data.length !== length || data.toString('base64') !== result.data) invalid();
          buffers.push(data);
          if (!manifest) payloadBytes += data.length;
          if (!received.size) {
            const route = pull.path(device);
            if (route) received.add(route);
          }
          for (const path of received) state.paths.add(path);
        }
        return Buffer.concat(buffers).toString('base64');
      };
      const local = await uploadPeerAttachment(
        { size: part.size, sha256: part.sha256 },
        read,
        (request) => pull.store(device, request, check, check),
        check, undefined, false, check, manifest ? undefined : checkpoint,
      );
      resumedBytes += checkpoint.resumedBytes ?? 0;
      part.ref = local;
    };
    try {
      const bundle = input.cached ? structuredClone(input.cached) : await readProjectOffer(source, structuredClone(input.file), input.directory, async (file, target) => {
        const refs = 'parts' in file ? file.parts : [file];
        const staged: MigrationFileRef[] = [];
        try {
          for (const part of refs) {
            await copy(part, true);
            staged.push(part);
          }
          await input.take(file, target);
        } finally {
          for (const part of staged) {
            if (!current()) break;
            const ref = parsePeerAttachmentRef(part.ref);
            if (ref) await input.inbox.discard(device, ref).catch(() => undefined);
          }
        }
      });
      const files = projectFiles(bundle);
      const selected = input.manifestOnly ? [] : input.select ? await input.select(bundle) : files;
      for (const file of selected) {
        if (!file) continue;
        for (const part of 'parts' in file ? file.parts : [file]) await copy(part, false);
      }
      for (const [ticket, { part, checkpoint }] of state.files) {
        if (seen.has(ticket) || !checkpoint.ticket) continue;
        check();
        await input.inbox.discard(device, {
          ticket: checkpoint.ticket, size: part.size, sha256: part.sha256,
        }).catch(() => undefined);
      }
      check();
      pending.delete(token);
      const total = files.reduce((size, file) => size + (file?.size ?? 0), 0);
      const requested = selected.reduce((size, file) => size + (file?.size ?? 0), 0);
      const transfer: ProjectTransferStats = {
        paths: [...state.paths], resumedBytes,
        ...(input.manifestOnly ? { manifestOnly: true } : {
          payloadBytes, avoidedBytes: Math.max(0, total - requested),
        }),
      };
      return { bundle, transfer };
    } catch (error) {
      state.busy = false;
      const message = error instanceof Error ? error.message : '';
      if (!current() || /INVALID_|DENIED|INTEGRITY|REVOKED|OWNER_CHANGED|WORKSPACE_CHANGED/.test(message)) {
        await expire();
      } else {
        state.expires = setTimeout(() => { void expire(); }, 30 * 60_000);
        state.expires.unref();
      }
      if (message === 'FILE_PEER_STORAGE') throw new Error('MIGRATION_NO_SPACE');
      if (message === 'FILE_PEER_INTEGRITY') invalid();
      throw error;
    }
  };
  return Object.assign(receive, {
    async discard(token: string, owner: object, device: string) {
      const state = pending.get(token);
      if (state && state.owner === owner && state.device === device && !state.busy)
        await state.discard?.();
    },
  });
}
