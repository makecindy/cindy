import fs from 'node:fs';
import path from 'node:path';
import { randomUUID } from 'node:crypto';
import { app, dialog } from 'electron';
import { normalizeBinaryVersion, readBinaryVersionOutput } from './binary-version-probe.js';
import { systemRuntimeVersionSupportsPin } from './linux-runtime-fallback.js';
import { configuredEngineRoot } from './managed-root.js';
import { t } from '../i18n.desktop.js';

type Kind = 'claude-code' | 'codex';
interface Selection { binary: string; identity: string; version: string }
export type LocalEngineErrorCode =
  | 'invalid_request'
  | 'dialog_failed'
  | 'managed_executable'
  | 'invalid_executable'
  | 'probe_timeout'
  | 'probe_empty_output'
  | 'probe_failed'
  | 'selection_superseded'
  | 'incompatible_version'
  | 'file_changed'
  | 'persist_failed'
  | 'reset_failed'
  | 'unknown';

export class LocalEngineError extends Error {
  readonly code: LocalEngineErrorCode;
  constructor(code: LocalEngineErrorCode, options?: ErrorOptions) {
    super(code, options);
    this.name = 'LocalEngineError';
    this.code = code;
  }
}

export function localEngineErrorCode(error: unknown): LocalEngineErrorCode {
  return error instanceof LocalEngineError ? error.code : 'unknown';
}

function classifyProbeError(error: unknown): LocalEngineErrorCode {
  const err = error as { message?: unknown; killed?: unknown; name?: unknown; cause?: { killed?: unknown } } | null;
  if (err?.killed === true || err?.cause?.killed === true || err?.name === 'AbortError') {
    return 'probe_timeout';
  }
  if (typeof err?.message === 'string') {
    if (err.message === 'empty --version output') return 'probe_empty_output';
    if (/timed out/i.test(err.message)) return 'probe_timeout';
  }
  return 'probe_failed';
}

const pending = new Map<Kind, symbol>();
const active = new Map<Kind, Selection | undefined>();
const settings = (kind: Kind) => path.join(app.getPath('userData'), 'local-' + kind + '.json');

function read(kind: Kind): Selection | undefined {
  try {
    const value = JSON.parse(fs.readFileSync(settings(kind), 'utf8'));
    if (typeof value.binary === 'string' && typeof value.version === 'string' &&
      typeof value.identity === 'string') return value;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return;
  }
  console.warn('Invalid local engine selection', kind);
  return { binary: '', identity: '', version: '' };
}

function identity(binary: string): string {
  if (!/^[a-z]:[\\/][^:]*\.exe$/i.test(binary)) throw new Error('Invalid executable');
  fs.accessSync(binary, fs.constants.X_OK);
  const file = fs.statSync(binary, { bigint: true });
  if (!file.isFile()) throw new Error('Invalid executable');
  return [file.dev, file.ino, file.size, file.mtimeNs, file.ctimeNs].join(':');
}

function compatible(kind: Kind, output: string): boolean {
  const match = kind === 'codex' ? /^codex-cli (\S+)$/.exec(output) : /^(\S+) \(Claude Code\)$/.exec(output);
  return !!match && !!normalizeBinaryVersion(match[1]) && systemRuntimeVersionSupportsPin(kind, match[1]);
}

// Settings can point at a different executable until the next restart.
const activeFailures = new Map<Kind, string>();
const savedFailures = new Map<Kind, string>();

function validationFailure(kind: Kind, selected: Selection): string | undefined {
  if (!compatible(kind, selected.version)) return 'incompatible_version';
  try {
    if (identity(selected.binary) !== selected.identity) return 'file_changed';
  } catch (error) {
    const code = (error as NodeJS.ErrnoException)?.code;
    if (code === 'ENOENT' || code === 'EACCES' || code === 'EPERM') return code;
    return 'invalid_executable';
  }
}

function valid(kind: Kind, selected: Selection): boolean {
  const current = active.get(kind);
  const failures = current?.binary === selected.binary && current.identity === selected.identity &&
    current.version === selected.version ? activeFailures : savedFailures;
  const reason = validationFailure(kind, selected);
  if (!reason) {
    failures.delete(kind);
    return true;
  }
  if (failures.get(kind) !== reason) {
    failures.set(kind, reason);
    console.warn('Local engine validation failed', kind, reason);
  }
  return false;
}

export function localEngine(kind: Kind | 'pi'): Selection | null | undefined {
  if (process.platform !== 'win32' || kind === 'pi') return;
  if (!active.has(kind)) active.set(kind, read(kind));
  const selected = active.get(kind);
  return selected && !valid(kind, selected) ? null : selected;
}

export async function windowsSource(kind: Kind, action: 'get' | 'choose' | 'reset', initial = false) {
  if (process.platform !== 'win32' || (kind !== 'codex' && kind !== 'claude-code') ||
    !['get', 'choose', 'reset'].includes(action)) throw new LocalEngineError('invalid_request');
  localEngine(kind);
  const file = settings(kind);
  if (action === 'reset') {
    pending.delete(kind);
    try {
      fs.rmSync(file, { force: true });
    } catch (error) {
      throw new LocalEngineError('reset_failed', { cause: error });
    }
  } else if (action === 'choose') {
    const name = kind === 'codex' ? 'Codex' : 'Claude Code';
    let binary: string | undefined;
    try {
      binary = dialog.showOpenDialogSync({
        title: name + ' — ' + t('settings.about.storage.localEngine'),
        properties: ['openFile'], filters: [{ name, extensions: ['exe'] }],
      })?.[0];
    } catch (error) {
      throw new LocalEngineError('dialog_failed', { cause: error });
    }
    if (binary) {
      for (const root of [app.getPath('userData'), configuredEngineRoot()].filter(Boolean)) {
        const relative = path.win32.relative(root, binary);
        if (/^(claude-code|codex-package|agent-runtime|agent-binary-downloads)\\/i.test(relative)) {
          throw new LocalEngineError('managed_executable');
        }
      }
      const request = Symbol();
      pending.set(kind, request);
      let before: string;
      try {
        before = identity(binary);
      } catch (error) {
        throw new LocalEngineError('invalid_executable', { cause: error });
      }
      let version: string;
      try {
        version = await readBinaryVersionOutput(binary);
      } catch (error) {
        throw new LocalEngineError(classifyProbeError(error), { cause: error });
      }
      if (pending.get(kind) !== request) throw new LocalEngineError('selection_superseded');
      if (!compatible(kind, version)) throw new LocalEngineError('incompatible_version');
      let after: string;
      try {
        after = identity(binary);
      } catch (error) {
        throw new LocalEngineError('file_changed', { cause: error });
      }
      if (after !== before) throw new LocalEngineError('file_changed');
      const selected = { binary, identity: before, version };
      const temp = file + '.' + randomUUID();
      try {
        fs.writeFileSync(temp, JSON.stringify(selected), { flag: 'wx' });
        fs.renameSync(temp, file);
      } catch (error) {
        throw new LocalEngineError('persist_failed', { cause: error });
      } finally {
        fs.rmSync(temp, { force: true });
      }
    }
  }
  const selected = read(kind);
  if (initial) {
    active.set(kind, selected);
    activeFailures.delete(kind);
  }
  if (!selected || initial) savedFailures.delete(kind);
  return { path: selected?.binary ?? '', invalid: !!selected && !valid(kind, selected) };
}
