import { createHash } from 'node:crypto';
import type { BigIntStats } from 'node:fs';
import fs from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { getSystemErrorMap } from 'node:util';

import type { LiziMcpLogger } from '../../types.js';
import { LspMcpError } from '../errors.js';
import { FILE_SIZE_LIMIT_BYTES } from '../_shared.js';
import { LspJsonRpcClient } from './jsonrpc.js';

export interface Position {
  line: number;
  character: number;
}

export interface Range {
  start: Position;
  end: Position;
}

export interface Location {
  uri: string;
  range: Range;
}

export interface LocationLink {
  targetUri: string;
  targetRange: Range;
  targetSelectionRange: Range;
  originSelectionRange?: Range;
}

export interface SymbolInformation {
  name: string;
  kind: number;
  location: Location;
  containerName?: string;
}

export interface DocumentSymbol {
  name: string;
  detail?: string;
  kind: number;
  range: Range;
  selectionRange: Range;
  children?: DocumentSymbol[];
}

export interface Hover {
  contents: unknown;
  range?: Range;
}

export interface CallHierarchyItem {
  name: string;
  kind: number;
  tags?: number[];
  detail?: string;
  uri: string;
  range: Range;
  selectionRange: Range;
  data?: unknown;
}

export interface CallHierarchyIncomingCall {
  from: CallHierarchyItem;
  fromRanges: Range[];
}

export interface CallHierarchyOutgoingCall {
  to: CallHierarchyItem;
  fromRanges: Range[];
}

export type DefinitionResult = Location | Location[] | LocationLink[] | null;
export type ReferencesResult = Location[] | null;
export type WorkspaceSymbolResult = SymbolInformation[] | null;
export type DocumentSymbolResult = Array<DocumentSymbol | SymbolInformation> | null;
export type CallHierarchyPrepareResult = CallHierarchyItem[] | null;
export type CallHierarchyIncomingResult = CallHierarchyIncomingCall[] | null;
export type CallHierarchyOutgoingResult = CallHierarchyOutgoingCall[] | null;

const DEFAULT_SHUTDOWN_REQUEST_TIMEOUT_MS = 2_000;

export interface LspServerProcessOptions {
  command: string;
  args: string[];
  cwd: string;
  env?: NodeJS.ProcessEnv;
  logger: LiziMcpLogger;
  shutdownTimeoutMs?: number;
}

interface ProjectCheck {
  hash: string | undefined;
  ready: Promise<unknown>;
  waiting: number;
  drop: AbortController;
}

interface SourceState {
  hash: string;
  signature: string | null;
}

interface OpenDocument extends SourceState {
  file: string;
  version: number;
}

const RECENT_CHANGE_MS = 2_000;
const LOADING_WAIT_MS = 30_000;
const FILE_START: Position = { line: 0, character: 0 };
const SAFE_SOURCE_ERROR_CODES = new Set([
  'FILE_TOO_LARGE',
  ...Array.from(getSystemErrorMap().values(), ([code]) => code),
]);

export class LspServerProcess {
  private readonly rpc: LspJsonRpcClient;
  private readonly documents = new Map<string, OpenDocument>();
  private readonly firstDiagnostics: Promise<void>;
  private readonly projectChecks = new Map<string, ProjectCheck>();
  private syncQueue: Promise<unknown> = Promise.resolve();
  private initialized = false;

  constructor(private readonly opts: LspServerProcessOptions) {
    this.rpc = new LspJsonRpcClient({
      command: opts.command,
      args: opts.args,
      spawnOptions: {
        cwd: opts.cwd,
        env: opts.env,
      },
      logger: opts.logger,
    });

    this.rpc.onRequest('workspace/configuration', () => []);
    this.rpc.onRequest('client/registerCapability', () => null);
    this.rpc.onRequest('client/unregisterCapability', () => null);
    this.rpc.onRequest('workspace/workspaceFolders', () => null);
    this.firstDiagnostics = new Promise((resolve) => {
      this.rpc.onNotification('textDocument/publishDiagnostics', () => resolve());
      this.rpc.onClose(resolve);
    });
  }

  spawn(): void {
    this.rpc.spawnProcess();
  }

  isUsable(): boolean {
    return this.rpc.isUsable();
  }

  describeFailure(fallback: string): string {
    return this.rpc.describeFailure(fallback);
  }

  async initialize(rootUri: string): Promise<void> {
    if (this.initialized) return;
    await this.rpc.request('initialize', {
      processId: process.pid,
      rootUri,
      workspaceFolders: [
        {
          uri: rootUri,
          name: safeWorkspaceName(rootUri),
        },
      ],
      capabilities: {
        workspace: {
          configuration: true,
          workspaceFolders: true,
          symbol: { dynamicRegistration: false },
        },
        textDocument: {
          definition: { dynamicRegistration: false, linkSupport: true },
          references: { dynamicRegistration: false },
          documentSymbol: { dynamicRegistration: false, hierarchicalDocumentSymbolSupport: true },
          hover: { dynamicRegistration: false, contentFormat: ['markdown', 'plaintext'] },
          callHierarchy: { dynamicRegistration: false },
          publishDiagnostics: {},
        },
      },
    });
    this.rpc.notify('initialized', {});
    this.initialized = true;
  }

  async ensureFileOpen(absPath: string): Promise<string> {
    if (!this.rpc.isUsable()) {
      throw new Error('LSP textDocument/didOpen: language server unavailable');
    }
    const opened = this.syncQueue.then(async () => {
      await this.syncOpenDocuments();
      return this.openDocument(path.resolve(absPath));
    });
    this.syncQueue = opened.catch(() => undefined);
    return opened;
  }

  private async openDocument(file: string): Promise<string> {
    const uri = pathToFileURL(file).toString();
    if (this.documents.has(uri)) return uri;

    const { text, ...source } = await readSource(file);
    if (!this.rpc.isUsable()) {
      throw new Error('LSP textDocument/didOpen: language server unavailable');
    }
    this.rpc.notify('textDocument/didOpen', {
      textDocument: {
        uri,
        languageId: languageIdForFile(file),
        version: 1,
        text,
      },
    });
    if (this.rpc.isUsable()) {
      this.documents.set(uri, { file, version: 1, ...source });
    }
    return uri;
  }

  private async syncOpenDocuments(): Promise<void> {
    const documents = [...this.documents];
    const signatures = await Promise.all(
      documents.map(([, document]) => (document.signature ? readSignature(document.file) : null)),
    );
    for (const [index, [uri, document]] of documents.entries()) {
      if (document.signature && document.signature === signatures[index]) continue;

      const source = await readSource(document.file).catch((error: unknown) => {
        const code = (error as NodeJS.ErrnoException | null)?.code;
        if (code !== 'ENOENT' && code !== 'ENOTDIR') {
          this.opts.logger.warn('LSP open document sync failed', {
            code: code && SAFE_SOURCE_ERROR_CODES.has(code) ? code : 'INTERNAL',
          });
        }
        return null;
      });
      if (!source) {
        this.rpc.notify('textDocument/didClose', { textDocument: { uri } });
        this.documents.delete(uri);
        continue;
      }
      if (source.hash !== document.hash) {
        document.version += 1;
        this.rpc.notify('textDocument/didChange', {
          textDocument: { uri, version: document.version },
          contentChanges: [{ text: source.text }],
        });
      }
      document.hash = source.hash;
      document.signature = source.signature;
    }
  }

  async workspaceSymbol(query: string, anchorUri?: string, signal?: AbortSignal): Promise<WorkspaceSymbolResult> {
    if (anchorUri) await this.waitForProject(anchorUri, signal);
    return this.rpc.request('workspace/symbol', { query });
  }

  documentSymbol(uri: string): Promise<DocumentSymbolResult> {
    return this.rpc.request('textDocument/documentSymbol', { textDocument: { uri } });
  }

  async definition(uri: string, position: Position, signal?: AbortSignal): Promise<DefinitionResult> {
    await this.waitForProject(uri, signal);
    return this.rpc.request('textDocument/definition', { textDocument: { uri }, position });
  }

  async references(
    uri: string,
    position: Position,
    includeDeclaration: boolean,
    signal?: AbortSignal,
  ): Promise<ReferencesResult> {
    await this.waitForProject(uri, signal);
    return this.rpc.request('textDocument/references', {
      textDocument: { uri },
      position,
      context: { includeDeclaration },
    });
  }

  async hover(uri: string, position: Position, signal?: AbortSignal): Promise<Hover | null> {
    await this.waitForProject(uri, signal);
    return this.rpc.request('textDocument/hover', { textDocument: { uri }, position });
  }

  async prepareCallHierarchy(
    uri: string,
    position: Position,
    signal?: AbortSignal,
  ): Promise<CallHierarchyPrepareResult> {
    await this.waitForProject(uri, signal);
    return this.rpc.request('textDocument/prepareCallHierarchy', { textDocument: { uri }, position });
  }

  incomingCalls(item: CallHierarchyItem): Promise<CallHierarchyIncomingResult> {
    return this.rpc.request('callHierarchy/incomingCalls', { item });
  }

  outgoingCalls(item: CallHierarchyItem): Promise<CallHierarchyOutgoingResult> {
    return this.rpc.request('callHierarchy/outgoingCalls', { item });
  }

  private async waitForProject(uri: string, signal?: AbortSignal): Promise<void> {
    signal?.throwIfAborted();
    const check = this.joinProjectCheck(uri);
    let timer: NodeJS.Timeout | undefined;
    let onCancel = (): void => {};
    const gaveUp = new Promise<never>((_, reject) => {
      onCancel = () => reject(signal?.reason);
      signal?.addEventListener('abort', onCancel, { once: true });
      timer = setTimeout(() => {
        this.retireProjectCheck(uri, check);
        reject(
          new LspMcpError(
            'LSP_TIMEOUT',
            'The TypeScript project is still loading, so there is no result yet. Loading continues in the background; try again shortly, or use lsp_outline or text search in the meantime.',
          ),
        );
      }, LOADING_WAIT_MS);
    });
    try {
      await Promise.race([check.ready, gaveUp]);
    } finally {
      clearTimeout(timer);
      signal?.removeEventListener('abort', onCancel);
      check.waiting -= 1;
      if (check.waiting === 0) {
        this.retireProjectCheck(uri, check);
        check.drop.abort();
      }
    }
    if (!this.rpc.isUsable()) {
      throw new Error(this.rpc.describeFailure('language server stopped while the project was loading'));
    }
    await this.ensureFileOpen(fileURLToPath(uri));
    signal?.throwIfAborted();
  }

  private joinProjectCheck(uri: string): ProjectCheck {
    const hash = this.documents.get(uri)?.hash;
    let check = this.projectChecks.get(uri);
    if (!check || check.hash !== hash) {
      const drop = new AbortController();
      const answered = this.rpc.request(
        'textDocument/prepareCallHierarchy',
        { textDocument: { uri }, position: FILE_START },
        undefined,
        drop.signal,
      ).catch((err: { code?: unknown }) => {
        if (typeof err.code !== 'number') throw err;
      });
      const created = { hash, ready: Promise.all([answered, this.firstDiagnostics]), waiting: 0, drop };
      const retire = () => this.retireProjectCheck(uri, created);
      void created.ready.then(retire, retire);
      this.projectChecks.set(uri, created);
      check = created;
    }
    check.waiting += 1;
    return check;
  }

  private retireProjectCheck(uri: string, check: ProjectCheck): void {
    if (this.projectChecks.get(uri) === check) this.projectChecks.delete(uri);
  }

  async shutdown(): Promise<void> {
    if (this.initialized && this.rpc.isUsable()) {
      try {
        await this.rpc.request(
          'shutdown',
          null,
          this.opts.shutdownTimeoutMs ?? DEFAULT_SHUTDOWN_REQUEST_TIMEOUT_MS,
        );
      } catch (err) {
        this.opts.logger.warn('LSP shutdown request failed', {
          message: err instanceof Error ? err.message : String(err),
        });
      }
      this.rpc.notify('exit');
    }
    this.initialized = false;
    this.documents.clear();
    await this.rpc.close('LspServerProcess.shutdown()');
  }
}

function signatureOf(stat: BigIntStats): string {
  return [stat.dev, stat.ino, stat.size, stat.mtimeNs, stat.ctimeNs].join(':');
}

async function readSignature(file: string): Promise<string | null> {
  return fs.stat(file, { bigint: true }).then(signatureOf, () => null);
}

async function readSource(file: string): Promise<SourceState & { text: string }> {
  const stat = await fs.stat(file, { bigint: true });
  if (stat.size > FILE_SIZE_LIMIT_BYTES) {
    throw new LspMcpError(
      'FILE_TOO_LARGE',
      `File too large for LSP analysis (${Math.ceil(Number(stat.size) / 1_000_000)}MB exceeds ${Math.floor(FILE_SIZE_LIMIT_BYTES / 1_000_000)}MB limit): ${file}`,
    );
  }

  const changedAt = Math.max(Number(stat.mtimeMs), Number(stat.ctimeMs));
  const settled = Date.now() - changedAt > RECENT_CHANGE_MS;
  const text = await fs.readFile(file, 'utf8');
  return {
    text,
    hash: createHash('sha256').update(text).digest('hex'),
    signature: settled ? signatureOf(stat) : null,
  };
}

function safeWorkspaceName(rootUri: string): string {
  try {
    const parts = fileURLToPath(rootUri).split(/[\\/]/).filter(Boolean);
    return parts.at(-1) ?? 'workspace';
  } catch {
    return 'workspace';
  }
}

function languageIdForFile(absPath: string): 'typescript' | 'typescriptreact' {
  return absPath.endsWith('.tsx') ? 'typescriptreact' : 'typescript';
}
