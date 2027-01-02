import { randomUUID } from 'node:crypto';
import { setTimeout as wait } from 'node:timers/promises';
import {
  DESKTOP_FILE_CHUNK, DESKTOP_FILE_STREAM_CHUNK, DESKTOP_FILE_WINDOW, type DesktopFileAction, type DesktopFilePoint, type DesktopFileRequest,
  desktopFilePage, desktopFilesNeedDirect, parseDesktopFileEntries, parseDesktopFilePage, type DesktopFileEntry, type DesktopInput,
} from '@cindy/device-link';
import { DesktopFileSink, DesktopFileSource, fileBytes, type CheckTransfer, type TransferActivity } from './desktopFilesCore.js';
import type { DropTarget } from './desktopDropTargetCore.js';
import { DesktopFileReceiver, transferBlocks } from './desktopFileWindowCore.js';
import { fileClipboard, type FileClipboardPort } from './fileClipboardCore.js';
import type { ExplorerFiles, ExplorerView } from './windowsExplorerFiles.js';

type Input = (events: DesktopInput[]) => void | Promise<boolean>;
type Session = {
  id: string;
  lease: string;
  peer: string;
  stream: boolean;
  direct: boolean;
  manifest?: {
    entries: DesktopFileEntry[];
    names: Set<string>;
    directories: Set<string>;
    bytes: number;
    target?: string;
  };
  drag: boolean;
  inflight: number;
  committing?: boolean;
  receiver?: DesktopFileReceiver;
  source?: DesktopFileSource;
  listedUpTo?: number;
  sink?: DesktopFileSink;
  version?: string;
  explorer?: ExplorerView;
};

function shortcut(code: 'KeyC' | 'KeyV'): DesktopInput[] {
  const modifier = process.platform === 'darwin' ? 'MetaLeft' : 'ControlLeft';
  return [
    { kind: 'release' },
    { kind: 'key', code: modifier, down: true },
    { kind: 'key', code, down: true },
    { kind: 'key', code, down: false },
    { kind: 'key', code: modifier, down: false },
  ];
}

async function readCopiedFiles(board: FileClipboardPort, previous: string, check: CheckTransfer) {
  const deadline = performance.now() + 900;
  for (let delay = 20; ; delay = Math.min(200, delay * 2)) {
    check();
    const { version } = await board({}, check);
    check();
    if (version !== previous) {
      const snapshot = await board({ read: true, version }, check);
      check();
      if (snapshot.version !== version) throw new Error('DESKTOP_CLIPBOARD_CHANGED');
      return snapshot.paths;
    }
    const remaining = deadline - performance.now();
    if (remaining <= 0) throw new Error('DESKTOP_CLIPBOARD_COPY_FAILED');
    await wait(Math.min(remaining, delay));
  }
}

export const FILE_RESUME_MS = 10 * 60_000;

export class DesktopFileHost {
  private session?: Session;
  private held?: Session;
  private timer?: NodeJS.Timeout;
  private expiry?: NodeJS.Timeout;
  private busy = false;
  private revision = 0;
  private receipt?: { id: string; peer: string; expires: number };

  constructor(
    private readonly board: FileClipboardPort = fileClipboard,
    private readonly dropTarget?: DropTarget,
    private readonly explorer?: ExplorerFiles,
  ) {}

  private async verifyExplorer(view: ExplorerView, display: string, action: 'copy' | 'paste', check: CheckTransfer) {
    check();
    const current = await this.explorer?.(display, action);
    check();
    if (!current || current.window !== view.window || current.folder !== view.folder ||
        current.paths.length !== view.paths.length || current.paths.some((file, i) => file !== view.paths[i]))
      throw new Error(action === 'copy' ? 'DESKTOP_CLIPBOARD_CHANGED' : 'DESKTOP_DROP_TARGET');
  }

  private discardHeld() {
    clearTimeout(this.expiry);
    void this.held?.sink?.discard();
    this.held = undefined;
  }

  reset(clearHeld = false) {
    this.revision++;
    clearTimeout(this.timer);
    const cleanup = this.session?.sink?.discard();
    this.session = undefined;
    if (clearHeld) {
      this.discardHeld();
      this.receipt = undefined;
    }
    return cleanup;
  }

  disconnect() {
    const session = this.session;
    if (session?.drag && session.stream && !session.committing && !session.manifest) {
      this.discardHeld();
      this.held = session;
      this.session = undefined;
      this.expiry = setTimeout(() => this.discardHeld(), FILE_RESUME_MS).unref();
    }
    this.reset();
  }

  private arm(session: Session) {
    clearTimeout(this.timer);
    this.timer = setTimeout(() => this.reset(), session.stream && session.drag ? FILE_RESUME_MS : 60_000).unref();
  }

  private async openSink(session: Session, entries: DesktopFileEntry[], target: string | undefined, check: CheckTransfer, onActivity?: TransferActivity) {
    const sink = await DesktopFileSink.create(entries, check, target, session.stream, session.direct, onActivity);
    try { check(); } catch (error) { await sink.discard(); throw error; }
    session.sink = sink;
    if (session.stream) session.receiver = new DesktopFileReceiver(sink);
  }

  async handle(
    request: DesktopFileRequest,
    current: () => boolean,
    input: Input,
    peer = '',
    display = '',
    directPath: () => boolean = () => false,
    onActivity?: TransferActivity,
  ) {
    const direct = request.direct === true;
    const cleanup = request.action === 'pause' || request.action === 'cancel';
    const revision = this.revision;
    const reportActivity: TransferActivity | undefined = onActivity
      ? (stage = 'commit') => onActivity(stage, () => revision === this.revision)
      : undefined;
    const check = () => {
      if (revision !== this.revision || !current()) throw new Error('DESKTOP_LEASE_EXPIRED');
      if (direct && !cleanup && request.action !== 'commit' && !directPath()) throw new Error('DESKTOP_FILE_DIRECT_REQUIRED');
    };
    const send = async (events: DesktopInput[]) => {
      check();
      if ((await input(events)) !== true) throw new Error('DESKTOP_INPUT_UNAVAILABLE');
      check();
    };
    check();
    const { lease, action } = request;
    const stream = request.stream === true;
    const session = this.session;
    if (this.busy) throw new Error('DESKTOP_CLIPBOARD_BUSY');
    if (action === 'resume' || (action === 'cancel' && this.held?.id === request.id)) {
      if (this.receipt?.peer === peer && this.receipt.id === request.id && this.receipt.expires > Date.now())
        return { committed: true };
      const saved = session?.id === request.id ? session : this.held;
      if (!stream || !saved?.stream || !saved.drag || saved.id !== request.id || saved.peer !== peer)
        throw new Error('CLIPBOARD_EXPIRED');
      if (action === 'cancel') {
        this.discardHeld();
        return { ok: true };
      }
      if (saved.direct !== direct || saved.manifest) throw new Error('CLIPBOARD_EXPIRED');
      if (session && saved !== session) throw new Error('DESKTOP_CLIPBOARD_BUSY');
      reportActivity?.('pending');
      this.busy = true;
      try {
        await saved.receiver?.idle();
        if (saved.source) await saved.source.verify(check, reportActivity);
        if (saved.sink) await saved.sink.verify(check, reportActivity);
        check();
        if (saved !== this.held && saved !== this.session) throw new Error('CLIPBOARD_EXPIRED');
        if (this.held === saved) {
          clearTimeout(this.expiry);
          this.held = undefined;
        }
        this.session = { ...saved, lease, receiver: saved.sink && new DesktopFileReceiver(saved.sink) };
        this.arm(this.session);
        reportActivity?.('commit');
        return { offset: saved.sink?.offset ?? 0 };
      } finally {
        this.busy = false;
      }
    }
    if ('id' in request) {
      if (!session || session.id !== request.id || session.lease !== lease ||
          session.peer !== peer || stream !== session.stream || (!cleanup && session.direct !== direct)) throw new Error('CLIPBOARD_EXPIRED');
    } else if (session) throw new Error('DESKTOP_CLIPBOARD_BUSY');
    if (session && action === 'list' && session.source && direct) {
      const page = desktopFilePage(session.source.entries, request.index);
      const nextEnd = request.index + page.entries.length;
      if (nextEnd > (session.listedUpTo ?? 0)) {
        session.listedUpTo = nextEnd;
        reportActivity?.();
      }
      this.arm(session);
      return page;
    }
    if (session && (action === 'read' || action === 'write')) {
      this.arm(session);
      if (session.inflight >= DESKTOP_FILE_WINDOW * 2) throw new Error('DESKTOP_CLIPBOARD_BUSY');
      session.inflight++;
      try {
        if (action === 'read' && session.source) {
          const data = await session.source.read(request.offset, check, stream ? DESKTOP_FILE_STREAM_CHUNK : DESKTOP_FILE_CHUNK, reportActivity);
          check();
          return { data };
        }
        if (action === 'write' && session.sink) {
          if (session.receiver) {
            return { offset: await session.receiver.write(request.offset, request.data, check, reportActivity) };
          }
          if (session.inflight !== 1) throw new Error('DESKTOP_CLIPBOARD_BUSY');
          await session.sink.write(request.offset, request.data, check, reportActivity);
          check();
          return { offset: session.sink.offset };
        }
        throw new Error('INVALID_REQUEST');
      } catch (error) {
        if (error instanceof Error && /^(CLIPBOARD|DESKTOP)_[A-Z_]+$/.test(error.message)) throw error;
        throw new Error('DESKTOP_FILE_TRANSFER_FAILED');
      } finally {
        session.inflight--;
      }
    }
    this.busy = true;
    clearTimeout(this.timer);
    try {
      if (action === 'begin') {
        const point = request.point;
        if (point && !this.dropTarget) throw new Error('DESKTOP_DROP_TARGET');
        if (!request.more) parseDesktopFileEntries(request.entries, stream && direct);
        reportActivity?.('pending');
        const version = point ? undefined : (await this.board({}, check)).version;
        check();
        const explorer = point ? undefined : await this.explorer?.(display, 'paste') ?? undefined;
        check();
        const target = point ? await this.dropTarget!(display, point) : explorer?.folder;
        check();
        if (point && !target) throw new Error('DESKTOP_DROP_TARGET');
        const next: Session = { lease, peer, stream, direct, drag: !!point, explorer, version, id: randomUUID(), inflight: 0 };
        if (request.more) {
          const names = new Set<string>();
          const directories = new Set<string>();
          let bytes = 0;
          for (const entry of request.entries) {
            names.add(entry.path.normalize('NFC').toLowerCase());
            if (entry.size === null) directories.add(entry.path);
            else bytes += entry.size;
          }
          next.manifest = { entries: [...request.entries], names, directories, bytes, target };
          reportActivity?.('commit');
        }
        else await this.openSink(next, request.entries, target, check, reportActivity);
        this.session = next;
        return { id: next.id };
      }
      if (action === 'append' && session?.manifest && direct) {
        const { entries, names, directories, target } = session.manifest;
        if (entries.length !== request.index) throw new Error('INVALID_REQUEST');
        let nextBytes = session.manifest.bytes;
        const pageNames = new Set<string>();
        const pageDirs = new Set<string>();
        for (const entry of request.entries) {
          if (entry.size !== null) {
            nextBytes += entry.size;
            if (!Number.isSafeInteger(nextBytes)) throw new Error('INVALID_REQUEST');
          }
          const key = entry.path.normalize('NFC').toLowerCase();
          const slash = entry.path.lastIndexOf('/');
          const parent = slash > 0 ? entry.path.slice(0, slash) : '';
          if (names.has(key) || pageNames.has(key) || (parent && !directories.has(parent) && !pageDirs.has(parent))) {
            throw new Error('INVALID_REQUEST');
          }
          pageNames.add(key);
          if (entry.size === null) pageDirs.add(entry.path);
        }
        for (const key of pageNames) names.add(key);
        for (const dir of pageDirs) directories.add(dir);
        session.manifest.bytes = nextBytes;
        entries.push(...request.entries);
        if (!request.more) {
          reportActivity?.('pending');
          await this.openSink(session, entries, target, check, reportActivity);
          session.manifest = undefined;
        } else {
          reportActivity?.();
        }
        return { index: entries.length };
      }
      if (action === 'offer') {
        reportActivity?.('pending');
        if (request.drag) {
          await send([{ kind: 'key', code: 'Escape', down: true },
            { kind: 'key', code: 'Escape', down: false }, { kind: 'release' }]);
          await wait(80);
        }
        const before = await this.board({}, check).catch(() => undefined);
        check();
        const explorer = before && await this.explorer?.(display, 'copy');
        check();
        let paths: string[];
        if (explorer) {
          if (!explorer.paths.length) throw new Error('DESKTOP_CLIPBOARD_COPY_FAILED');
          await send([{ kind: 'release' }]);
          paths = explorer.paths;
        } else {
          await send(shortcut('KeyC'));
          if (!before) throw new Error('DESKTOP_CLIPBOARD_UNAVAILABLE');
          paths = await readCopiedFiles(this.board, before.version, check);
        }
        if (!paths.length) {
          reportActivity?.('commit');
          return { files: false };
        }
        const canExtend = stream && request.allowDirect === true && directPath();
        const source = await DesktopFileSource.prepare(paths, check, canExtend, reportActivity);
        check();
        const extended = desktopFilesNeedDirect(source.entries);
        if (extended && !directPath()) throw new Error('DESKTOP_FILE_DIRECT_REQUIRED');
        if (explorer) {
          await this.verifyExplorer(explorer, display, 'copy', check);
          await this.board({ paths, version: before.version }, check);
          check();
        }
        const firstPage = desktopFilePage(source.entries);
        this.session = {
          lease, peer, stream, direct: extended, drag: request.drag, source,
          listedUpTo: firstPage.entries.length, id: randomUUID(), inflight: 0,
        };
        reportActivity?.('commit');
        return { id: this.session.id, ...(extended ? { direct: true } : {}), ...firstPage };
      }
      if (action === 'cancel') {
        await this.reset();
        return { ok: true };
      }
      if (action === 'pause' && session?.drag && session.stream) {
        this.disconnect();
        return { ok: true };
      }
      if (action !== 'commit' || !session?.sink || session.inflight) throw new Error('INVALID_REQUEST');
      const paths = session.sink.complete();
      reportActivity?.('pending');
      session.committing = true;
      if (session.explorer) {
        await this.verifyExplorer(session.explorer, display, 'paste', check);
        const latest = await this.board({}, check);
        check();
        if (latest.version !== session.version) throw new Error('DESKTOP_CLIPBOARD_CHANGED');
        await send([{ kind: 'release' }]);
        await session.sink.publishDrop(check, reportActivity);
      } else if (session.drag) {
        await session.sink.publishDrop(check, reportActivity);
        this.receipt = { id: session.id, peer, expires: Date.now() + FILE_RESUME_MS };
      } else {
        await session.sink.verify(check, reportActivity);
        const written = await this.board({ paths, version: session.version }, check);
        check();
        const latest = await this.board({}, check);
        if (latest.version !== written.version) throw new Error('DESKTOP_CLIPBOARD_CHANGED');
        await send(shortcut('KeyV'));
        session.sink.retain();
      }
      this.session = undefined;
      reportActivity?.('commit');
      return { ok: true };
    } catch (error) {
      if (revision === this.revision) await this.reset();
      if (error instanceof Error && /^(CLIPBOARD|DESKTOP)_[A-Z_]+$/.test(error.message)) throw error;
      throw new Error('DESKTOP_FILE_TRANSFER_FAILED');
    } finally {
      this.busy = false;
      if (this.session) this.arm(this.session);
    }
  }
}

export type ViewerFileAction = 'copy' | 'paste' | 'download' | {
  paths: string[];
  point: DesktopFilePoint;
};

export type DesktopFileCheckpoint = {
  id: string;
  direct?: true;
  source?: DesktopFileSource;
  sink?: DesktopFileSink;
  progress: number;
};

type TransferOptions = {
  check: CheckTransfer;
  request: (action: DesktopFileAction) => Promise<unknown>;
  progress: (fraction: number) => void;
  board?: FileClipboardPort;
  downloads?: () => string;
  stream?: boolean;
  direct?: () => boolean;
  resume?: DesktopFileCheckpoint;
  pause?: (checkpoint: DesktopFileCheckpoint) => void;
};

function interrupted(error: unknown): boolean {
  return error instanceof Error &&
    /^(DESKTOP_FILE_DIRECT_REQUIRED|INVOKE_TIMEOUT|BACKPRESSURE|DEVICE_OFFLINE|PEER_OFFLINE|LINK_CLOSED|NOT_CONNECTED|CONNECTION_LOST|DISCONNECTED|NETWORK_ERROR|TIMEOUT|DESKTOP_(STOPPED|LEASE_EXPIRED|VIEW_ONLY|CLIPBOARD_BUSY)|DEVICE_LINK_(OFFLINE|DISCONNECTED|NOT_CONNECTED|TIMEOUT|INVOKE_TIMEOUT|BACKPRESSURE|UNAVAILABLE)|ECONNRESET|ETIMEDOUT)$/.test(error.message);
}

export async function transferViewerFiles(
  action: ViewerFileAction | 'resume',
  options: TransferOptions,
): Promise<boolean | 'paused'> {
  const { check, progress, board = fileClipboard, resume, stream = false } = options;
  const directPath = () => stream && options.direct?.() === true;
  let direct = resume?.direct === true;
  const wire = (message: DesktopFileAction): DesktopFileAction =>
    stream ? { ...message, stream: true, ...(direct ? { direct: true as const } : {}) } : message;
  const send = async (message: DesktopFileAction) => {
    check();
    if (direct && !directPath()) throw new Error('DESKTOP_FILE_DIRECT_REQUIRED');
    const result = await options.request(wire(message));
    check();
    if (!result || typeof result !== 'object') throw new Error('INVALID_REQUEST');
    return result as Record<string, unknown>;
  };
  const finish = async (action: 'cancel' | 'pause', id: string) => {
    try { await options.request(wire({ action, id })); } catch {}
  };
  let id = resume?.id;
  let sink = resume?.sink;
  let source = resume?.source;
  let version: string | undefined;
  let fraction = resume?.progress ?? 0;
  let ready = !!resume;
  const drag = action === 'download' || action === 'resume' || typeof action === 'object';
  const report = (value: number) => {
    fraction = value;
    progress(value);
  };
  try {
    check();
    if (action === 'resume') {
      if (!resume || !stream) throw new Error('CLIPBOARD_EXPIRED');
      if (direct && !directPath()) {
        if (!options.pause) throw new Error('DESKTOP_FILE_DIRECT_REQUIRED');
        options.pause(resume);
        id = undefined;
        sink = undefined;
        return 'paused';
      }
    } else {
      let response: Record<string, unknown>;
      let firstPage: ReturnType<typeof desktopFilePage> | undefined;
      if (action === 'copy' || action === 'download') {
        if (action === 'copy') version = (await board({}, check).catch(() => undefined))?.version;
        const allowDirect = directPath();
        response = await send({ action: 'offer', drag, ...(allowDirect ? { allowDirect: true as const } : {}) });
        if (response.files === false) return false;
        direct = response.direct === true;
        if (direct && !allowDirect) throw new Error('INVALID_REQUEST');
      } else {
        const paths = action === 'paste' ? (await board({ read: true }, check)).paths : action.paths;
        if (!paths.length && action === 'paste') return false;
        source = await DesktopFileSource.prepare(paths, check, directPath());
        direct = desktopFilesNeedDirect(source.entries);
        firstPage = desktopFilePage(source.entries);
        response = await send({ action: 'begin', ...firstPage,
          ...(typeof action === 'object' ? { point: action.point } : {}) });
      }
      if (typeof response.id !== 'string' || !/^[0-9a-f-]{36}$/.test(response.id))
        throw new Error('INVALID_REQUEST');
      id = response.id;
      if (source && firstPage) {
        let page = firstPage;
        let index = page.entries.length;
        while (page.more) {
          page = desktopFilePage(source.entries, index);
          const ack = await send({ action: 'append', id, index, ...page });
          index += page.entries.length;
          if (ack.index !== index) throw new Error('INVALID_REQUEST');
        }
      } else {
        if (action === 'copy' && !version) throw new Error('DESKTOP_CLIPBOARD_UNAVAILABLE');
        const dir = action === 'download' ? options.downloads?.() : undefined;
        if (action === 'download' && !dir) throw new Error('DESKTOP_UNAVAILABLE');
        const entries = parseDesktopFilePage(response.entries);
        while (response.more !== undefined) {
          if (!direct || response.more !== true) throw new Error('INVALID_REQUEST');
          response = await send({ action: 'list', id, index: entries.length });
          entries.push(...parseDesktopFilePage(response.entries, true));
        }
        if (!direct && desktopFilesNeedDirect(entries)) throw new Error('CLIPBOARD_TOO_LONG');
        if (direct && !directPath()) throw new Error('DESKTOP_FILE_DIRECT_REQUIRED');
        sink = await DesktopFileSink.create(entries, check, dir, stream, direct);
      }
    }
    if (!id || (!source && !sink)) throw new Error('INVALID_REQUEST');
    ready = true;
    const key = id;
    const entries = source?.entries ?? sink!.entries;
    const total = fileBytes(entries);
    for (let attempt = 0; ; attempt++) {
      try {
        let offset = 0;
        if (resume || attempt) {
          if (sink) await sink.verify(check);
          const reply = await send({ action: 'resume', id: key });
          if (reply.committed === true && source) {
            id = undefined;
            return true;
          }
          if (typeof reply.offset !== 'number' || !Number.isSafeInteger(reply.offset) ||
              reply.offset < 0 || reply.offset > total) throw new Error('INVALID_REQUEST');
          if (source) await source.verify(check);
          offset = sink?.offset ?? reply.offset;
        }
        report(total ? offset / total : 0);
        await transferBlocks(entries, offset, stream, check,
          async block => {
            if (source) {
              const data = await source.read(block.offset, check, block.length);
              const reply = await send({ action: 'write', id: key, offset: block.offset, data });
              if (reply.offset !== block.offset + block.length) throw new Error('INVALID_REQUEST');
              return;
            }
            const part = await send({ action: 'read', id: key, offset: block.offset });
            if (typeof part.data !== 'string' || part.data.length > Math.ceil(block.length / 3) * 4 ||
                Buffer.byteLength(part.data, 'base64') !== block.length) throw new Error('INVALID_REQUEST');
            return part.data;
          },
          async (block, data) => {
            if (sink && typeof data === 'string') await sink.write(block.offset, data, check);
            report((block.offset + block.length) / total);
          });
        check();
        if (source) {
          if ((await send({ action: 'commit', id: key })).ok !== true) throw new Error('INVALID_REQUEST');
          id = undefined;
        } else if (sink) {
          const paths = sink.complete();
          if (action === 'copy') {
            await sink.verify(check);
            await board({ paths, version }, check);
            sink.retain();
          } else {
            await sink.publishDownload(check);
          }
          sink = undefined;
        }
        return true;
      } catch (error) {
        if (!stream || !drag || attempt || !(error instanceof Error) ||
            !['INVOKE_TIMEOUT', 'BACKPRESSURE', 'ETIMEDOUT', 'DESKTOP_CLIPBOARD_BUSY'].includes(error.message))
          throw error;
        await wait(350);
      }
    }
  } catch (error) {
    if (ready && id && stream && drag && options.pause && (source || sink) && interrupted(error)) {
      await finish('pause', id);
      options.pause({ id, source, sink, progress: fraction, ...(direct ? { direct: true as const } : {}) });
      sink = undefined;
      id = undefined;
      return 'paused';
    }
    throw error;
  } finally {
    await sink?.discard();
    if (id) await finish('cancel', id);
  }
}
