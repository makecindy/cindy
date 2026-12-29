import { createHash, randomUUID } from 'node:crypto';
import * as fs from 'node:fs';
import * as path from 'node:path';
import { pipeline } from 'node:stream/promises';
import { isDeepStrictEqual } from 'node:util';

export interface LibraryDocument {
  readonly connection: string;
  readonly hostInstance: string;
  readonly owner: string;
  readonly generation: number;
  readonly pluginId: string;
  readonly installation: string;
  readonly approval: string;
  readonly libraryIdentity: string;
  readonly libraryGeneration: number;
  readonly document: string;
  readonly window: string;
}

export type LibraryWindowTarget = Pick<LibraryDocument,
  'pluginId' | 'installation' | 'approval' | 'libraryIdentity' | 'libraryGeneration'> & { owner: string | null };

function matchesLibraryTarget(document: LibraryDocument, target: LibraryWindowTarget): boolean {
  return document.pluginId === target.pluginId && document.owner === target.owner &&
    document.installation === target.installation && document.approval === target.approval &&
    document.libraryIdentity === target.libraryIdentity && document.libraryGeneration === target.libraryGeneration;
}

type Artifact = { root: string; original: string; file: string; identity: string };
type WindowAction =
  | { op: 'reveal'; relative: string; artifact: Artifact }
  | { op: 'saveAs'; relative: string; artifact: Artifact; defaultName: string; ghostName: string }
  | { op: 'clipboardWrite'; bytes: number; digest: string }
  | { op: 'readonly'; root: string; sessionId: string }
  | { op: 'revokeReadonly' };
type WindowReply = { op: 'reveal' | 'clipboardWrite' | 'revokeReadonly' } | { op: 'readonly'; granted: boolean } |
  { op: 'saveAs'; bytes: number } | { op: 'saveAs'; cancelled: true };

export interface LibraryWindowTicket {
  readonly requestId: string;
  readonly document: LibraryDocument;
}
export interface LibraryWindowPorts {
  assertCurrent(): void;
  showItemInFolder(file: string): void;
  showSaveDialog(defaultName: string, ghostName: string): Promise<string | null>;
  writeClipboardPng(bytes: Buffer): void;
  decodePngPixels(bytes: Buffer): Buffer;
  readClipboardPixels(): Buffer;
  isFocused(): boolean;
  grantReadonly(root: string, assertCurrent: () => void): Promise<LibraryReadonlyGrant | null>;
}

export interface LibraryReadonlyGrant {
  isGranted(): boolean;
  revoke(): void;
}

const hash = (bytes: Buffer) => createHash('sha256').update(bytes).digest('hex');

export class LibraryWindowRootUnavailable extends Error {}

function requireWindowRoot(root: string): string {
  try {
    if (fs.lstatSync(root, { bigint: true }).isDirectory()) return fs.realpathSync.native(root);
  } catch (cause) {
    throw new LibraryWindowRootUnavailable('Library 根目录不可访问', { cause });
  }
  throw new LibraryWindowRootUnavailable('Library 根目录不是普通目录');
}

function fileIdentity(stat: fs.BigIntStats): string {
  if (!stat.isFile() || stat.ino === 0n) throw new Error('Library file identity unavailable');
  return [stat.dev, stat.ino, stat.size, stat.mtimeNs, stat.ctimeNs].join('/');
}

function checkArtifact({ root, original, file, identity }: Artifact) {
  const relative = path.relative(root,file);
  if (requireWindowRoot(root) !== root) throw new LibraryWindowRootUnavailable('Library 根目录已变更');
  if (!relative || relative === '..' || relative.startsWith('..' + path.sep) || path.isAbsolute(relative) ||
      !path.isAbsolute(file) || fs.realpathSync.native(original) !== file ||
      fileIdentity(fs.lstatSync(original, { bigint: true })) !== identity ||
      fileIdentity(fs.lstatSync(file, { bigint: true })) !== identity) throw new Error('Library file changed');
}

async function exportFile(artifact: Artifact, destination: string, assertCurrent: () => void) {
  checkArtifact(artifact);
  const parent = path.dirname(destination);
  const parentIdentity = fs.statSync(parent, { bigint: true });
  const sameParent = () => {
    const current = fs.statSync(parent, { bigint: true });
    return parentIdentity.ino !== 0n && current.ino === parentIdentity.ino && current.dev === parentIdentity.dev;
  };
  const temporary = path.join(parent, '.cindy-saveas-' + randomUUID() + '.tmp');
  const source = await fs.promises.open(artifact.file, fs.constants.O_RDONLY | (fs.constants.O_NOFOLLOW ?? 0));
  try {
    const before = await source.stat({ bigint: true });
    if (fileIdentity(before) !== artifact.identity) throw new Error('Library export source changed');
    assertCurrent();
    const output = await fs.promises.open(temporary, 'wx', 0o600);
    const owned = await output.stat({ bigint: true });
    const ownsTemporary = () => {
      const current = fs.lstatSync(temporary, { bigint: true, throwIfNoEntry: false });
      return sameParent() && current?.isFile() && owned.ino !== 0n &&
        current.dev === owned.dev && current.ino === owned.ino && current.nlink === 1n;
    };
    let published = false;
    try {
      try {
        await pipeline(source.createReadStream(), output.createWriteStream());
      } finally {
        await output.close();
      }
      checkArtifact(artifact);
      if (!ownsTemporary()) throw new Error('Library export destination changed');
      assertCurrent();
      fs.renameSync(temporary, destination);
      published = true;
      return Number(before.size);
    } finally {
      if (!published && ownsTemporary()) fs.unlinkSync(temporary);
    }
  } finally {
    await source.close();
  }
}

export class DesktopLibraryWindows {
  private grant: { requestId: string; document: LibraryDocument; sessionId: string; handle: LibraryReadonlyGrant } | undefined;
  private latestGrant: symbol | undefined;
  private requestSequence = 0;
  private readonly revokedSessions = new Map<string, number>();

  invalidateLibraryReadonly(sessionId: string) {
    if (this.pending.size) this.revokedSessions.set(sessionId, this.requestSequence);
    const grant = this.grant;
    if (grant?.sessionId === sessionId) this.revokeAttempt(grant.requestId, grant.document);
  }

  private pruneRevokedSessions() {
    const earliest = this.pending.values().next().value?.sequence ?? Infinity;
    for (const [sessionId, through] of this.revokedSessions) {
      if (through < earliest) this.revokedSessions.delete(sessionId);
    }
  }

  invalidateInstallation(pluginId: string) {
    for (const { document } of this.pending.values()) {
      if (document.pluginId === pluginId) this.invalidateDocument(document);
    }
    if (this.grant?.document.pluginId === pluginId) this.invalidateDocument(this.grant.document);
  }

  invalidateDocument(document: LibraryDocument) {
    for (const [id, entry] of this.pending) {
      if (isDeepStrictEqual(entry.document, document)) this.pending.delete(id);
    }
    this.pruneRevokedSessions();
    if (this.grant && isDeepStrictEqual(this.grant.document, document)) {
      this.grant.handle.revoke();
      this.grant = undefined;
    }
  }

  private readonly pending = new Map<string, {
    document: LibraryDocument;
    sequence: number;
    request: { op?: unknown; path?: unknown; content?: unknown };
    ports: LibraryWindowPorts;
    consumed: boolean;
    readonlyRevoked: boolean;
  }>();

  ownsTicket(ticket: LibraryWindowTicket): boolean {
    const entry = this.pending.get(ticket.requestId);
    return entry !== undefined && isDeepStrictEqual(entry.document, ticket.document);
  }

  async request<T>(document: LibraryDocument, request: { op?: unknown; path?: unknown; content?: unknown },
    ports: LibraryWindowPorts, send: (ticket: LibraryWindowTicket) => Promise<T>): Promise<T> {
    ports.assertCurrent();
    const requestId = randomUUID();
    const binding = { ...document };
    this.pending.set(requestId, { document: binding, sequence: ++this.requestSequence,
      ports, request: { ...request }, consumed: false, readonlyRevoked: false });
    let confirmed = false;
    try {
      const reply = await send({ requestId, document: { ...binding } });
      ports.assertCurrent();
      confirmed = typeof reply === 'object' && reply !== null &&
        'ok' in reply && reply.ok === true && 'authorizedReadonly' in reply && reply.authorizedReadonly === true;
      if (confirmed && (this.grant?.requestId !== requestId || !this.grant.handle.isGranted())) {
        confirmed = false;
        throw new Error('Library readonly grant expired before reply');
      }
      return reply;
    } finally {
      if (!confirmed) this.revokeAttempt(requestId,binding);
      this.pending.delete(requestId);
      this.pruneRevokedSessions();
    }
  }

  private revokeAttempt(requestId: string, document: LibraryDocument) {
    const pending = this.pending.get(requestId);
    if (pending && isDeepStrictEqual(pending.document,document)) pending.readonlyRevoked = true;
    if (this.grant?.requestId === requestId && isDeepStrictEqual(this.grant.document,document)) {
      this.grant.handle.revoke();
      this.grant = undefined;
    }
  }

  async deliver(ticket: LibraryWindowTicket, action: WindowAction): Promise<WindowReply> {
    if (action.op === 'revokeReadonly') {
      this.revokeAttempt(ticket.requestId,ticket.document);
      return { op: 'revokeReadonly' };
    }
    const entry = this.pending.get(ticket.requestId);
    if (!entry || entry.consumed || !isDeepStrictEqual(entry.document, ticket.document)) {
      throw new Error('Library window request expired');
    }
    const { request, ports } = entry;
    const assertCurrent = () => {
      if (action.op === 'readonly' && (!action.sessionId || entry.readonlyRevoked ||
          entry.sequence <= (this.revokedSessions.get(action.sessionId) ?? 0))) {
        throw new Error('Library readonly grant revoked');
      }
      if (this.pending.get(ticket.requestId) !== entry) throw new Error('Library window document expired');
      ports.assertCurrent();
    };
    assertCurrent();
    entry.consumed = true;
    if (action.op === 'readonly') {
      if (request.op !== 'open' && request.op !== 'status') throw new Error('Unexpected library grant');
      if (!ports.isFocused()) {
        if (this.grant && isDeepStrictEqual(this.grant.document, entry.document)) {
          this.grant.handle.revoke();
          this.grant = undefined;
        }
        return { op: 'readonly', granted: false };
      }
      const attempt = Symbol();
      this.latestGrant = attempt;
      this.grant?.handle.revoke();
      this.grant = undefined;
      const check = () => {
        assertCurrent();
        if (this.latestGrant !== attempt || !ports.isFocused()) throw new Error('Library focus changed');
      };
      const handle = await ports.grantReadonly(action.root, check);
      try {
        check();
        if (!handle?.isGranted()) {
          handle?.revoke();
          return { op: 'readonly', granted: false };
        }
        this.grant = { requestId: ticket.requestId, document: entry.document, sessionId: action.sessionId, handle };
        return { op: 'readonly', granted: true };
      } catch (error) {
        handle?.revoke();
        throw error;
      }
    }
    if (request.op !== action.op) throw new Error('Library window action changed');
    if (action.op === 'clipboardWrite') {
      if (typeof request.content !== 'string') throw new Error('Missing original library PNG');
      const bytes = Buffer.from(request.content, 'base64');
      if (bytes.length !== action.bytes || hash(bytes) !== action.digest) throw new Error('Library PNG changed');
      const pixels = ports.decodePngPixels(bytes);
      if (!pixels.length) throw new Error('Invalid library PNG');
      assertCurrent();
      ports.writeClipboardPng(bytes);
      if (!pixels.equals(ports.readClipboardPixels())) throw new Error('Clipboard confirmation failed');
      return { op: 'clipboardWrite' };
    }
    if (request.path !== action.relative) throw new Error('Library window path changed');
    checkArtifact(action.artifact);
    assertCurrent();
    if (action.op === 'reveal') {
      ports.showItemInFolder(action.artifact.file);
      return { op: 'reveal' };
    }
    const destination = await ports.showSaveDialog(action.defaultName, action.ghostName);
    assertCurrent();
    if (destination === null) return { op: 'saveAs', cancelled: true };
    return { op: 'saveAs', bytes: await exportFile(action.artifact, destination, assertCurrent) };
  }
}

export function authorizeLibraryWindow(ticket: LibraryWindowTicket, assertCurrent: (document: LibraryDocument) => void,
  deliver: (ticket: LibraryWindowTicket, action: WindowAction) => Promise<WindowReply>) {
  const captured = { requestId: ticket.requestId, document: { ...ticket.document } };
  const route = async (action: WindowAction) => {
    assertCurrent(captured.document);
    const reply = await deliver(captured, action);
    assertCurrent(captured.document);
    if (reply.op !== action.op) throw new Error('Invalid library window receipt');
    return reply;
  };
  const artifact = (original: string, root: string): Artifact => {
    const reference = { original, root: requireWindowRoot(root), file: fs.realpathSync.native(original),
      identity: fileIdentity(fs.lstatSync(original, { bigint: true })) };
    checkArtifact(reference);
    return reference;
  };
  return {
    isIssuedBy: (windows: DesktopLibraryWindows) => windows.ownsTicket(captured),
    assertTarget(target: LibraryWindowTarget) {
      const doc = captured.document;
      assertCurrent(doc);
      if (!matchesLibraryTarget(doc, target)) throw new Error('Library window target changed');
    },
    async reveal(file: string, relative: string, root: string) {
      await route({ op: 'reveal', relative, artifact: artifact(file,root) });
    },
    async saveAs(file: string, relative: string, defaultName: string, ghostName: string, root: string) {
      const reply = await route({ op: 'saveAs', relative, artifact: artifact(file,root), defaultName, ghostName });
      if (reply.op !== 'saveAs') throw new Error('Missing export receipt');
      return 'cancelled' in reply ? { ok: true as const, ...reply } :
        { ok: true as const, cancelled: false as const, path: relative, ...reply };
    },
    async clipboardWrite(bytes: Buffer) {
      await route({ op: 'clipboardWrite', bytes: bytes.length, digest: hash(bytes) });
    },
    async readonly(root: string, sessionId: string) {
      try {
        const reply = await route({ op: 'readonly', root, sessionId });
        return reply.op === 'readonly' && reply.granted === true;
      } catch (error) {
        await deliver(captured,{ op: 'revokeReadonly' });
        throw error;
      }
    },
  };
}

export type AuthorizedLibraryWindow = ReturnType<typeof authorizeLibraryWindow>;
