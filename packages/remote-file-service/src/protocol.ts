import type {
  DirEntry,
  FileReadResult,
  FileStat,
  ListAllFilesResult,
  SearchEvent,
} from '@cindy/file-browser-core';

import type { AbsFileStat } from './absFile.js';

export const FILE_SERVICE_SCHEMA_VERSION = 6;

export const FILE_SERVICE_BUNDLE_VERSION = '0.2.22';

export const SLACK_UPLOAD_TIMEOUT_MS = 15 * 60_000;

export interface FsRpcRequest {
  id: number;
  method: string;
  params?: unknown;
}

export interface FsRpcError {
  code: FsRpcErrorCode;
  message: string;
}

export type FsRpcResponse =
  | { id: number; ok: true; result: unknown }
  | { id: number; ok: false; error: FsRpcError };

export interface FsRpcEvent {
  event: string;
  data: unknown;
}

export type FsRpcFrame = FsRpcResponse | FsRpcEvent;

export function isFsRpcResponse(v: unknown): v is FsRpcResponse {
  return (
    typeof v === 'object' &&
    v !== null &&
    typeof (v as { id?: unknown }).id === 'number' &&
    typeof (v as { ok?: unknown }).ok === 'boolean'
  );
}

export function isFsRpcEvent(v: unknown): v is FsRpcEvent {
  return (
    typeof v === 'object' &&
    v !== null &&
    typeof (v as { event?: unknown }).event === 'string'
  );
}

export function isFsRpcRequest(v: unknown): v is FsRpcRequest {
  return (
    typeof v === 'object' &&
    v !== null &&
    typeof (v as { id?: unknown }).id === 'number' &&
    typeof (v as { method?: unknown }).method === 'string'
  );
}

export const FS_RPC_ERROR_CODES = [
  'BINARY_FILE',
  'SCHEMA_MISMATCH',
  'BAD_REQUEST',
  'FORBIDDEN',
  'RG_UNAVAILABLE',
  'UNKNOWN_METHOD',
  'OPERATION_FAILED',
] as const;

export type FsRpcErrorCode = (typeof FS_RPC_ERROR_CODES)[number];

export interface FsRpcMethods {
  handshake: {
    params: { clientSchemaVersion: number };
    result: {
      schemaVersion: number;
      bundleVersion: string;
      pid: number;
      platform: string;
      rgAvailable: boolean;
    };
  };
  listDir: {
    params: {
      workdir: string;
      relPath?: string;
      hideMetaFiles?: boolean;
      docMode?: boolean;
      includeIgnored?: boolean;
      maxEntries?: number;
      showIgnoredDirs?: boolean;
    };
    result: { entries: DirEntry[] };
  };
  inspectSlackFile: {
    params: { workdir: string; file: string };
    result: import('./slackUpload.js').SlackFileSnapshot;
  };
  postSlackFile: {
    params: { workdir: string; file: string; snapshot: import('./slackUpload.js').SlackFileSnapshot; url: string };
    result: { uploaded: true };
  };
  readFile: {
    params: { workdir: string; relPath: string };
    result: FileReadResult;
  };
  readFileChunk: {
    params: { workdir: string; relPath: string; offset: number; length: number };
    result: {
      dataBase64: string;
      eof: boolean;
      size: number;
      mtimeMs: number;
    };
  };
  stat: {
    params: { workdir: string; relPath: string };
    result: FileStat;
  };
  statAbs: {
    params: { absPath: string; baseDir?: string; directoryArchive?: boolean };
    result: AbsFileStat;
  };
  readFileChunkAbs: {
    params: {
      absPath: string;
      offset: number;
      length: number;
      baseDir?: string;
      maxBytes?: number;
    };
    result: {
      dataBase64: string;
      eof: boolean;
      size: number;
      mtimeMs: number;
    };
  };
  writeFile: {
    params: { workdir: string; relPath: string; content: string; expectedResolvedPath?: string };
    result: { size: number; mtimeMs: number; resolvedPath?: string };
  };
  createFile: {
    params: { workdir: string; relPath: string };
    result: FileStat;
  };
  createFolder: {
    params: { workdir: string; relPath: string };
    result: FileStat;
  };
  renameEntry: {
    params: { workdir: string; fromRel: string; toRel: string };
    result: FileStat;
  };
  deleteEntry: {
    params: { workdir: string; relPath: string };
    result: { ok: true };
  };
  listAllFiles: {
    params: { workdir: string; cap?: number };
    result: ListAllFilesResult;
  };
  searchStart: {
    params: { workdir: string; query: string; caseSensitive: boolean; maxMatches: number };
    result: { searchId: string };
  };
  searchCancel: {
    params: { searchId: string };
    result: { ok: true };
  };
  watchStart: {
    params: {
      workdir: string;
      hideMetaFiles?: boolean;
      showIgnoredDirs?: boolean;
      consumerId?: string;
    };
    result: { ok: true };
  };
  watchStop: {
    params: { workdir: string; consumerId?: string };
    result: { ok: true };
  };
}

export type FsRpcMethodName = keyof FsRpcMethods;

export interface FsRpcEvents {
  search: SearchEvent;
  fileTree: { workdir: string; type: 'add' | 'change' | 'unlink' | 'rescan'; relPath: string };
}

export type FsRpcEventName = keyof FsRpcEvents;
