import { clipboard } from 'electron';
import type { ChildProcessWithoutNullStreams } from 'node:child_process';
import type { RemoteClipboardContent } from '@cindy/device-link';

import {
  getWaylandDataControlErrorReason,
  hasWlCopyBinary,
  hasWlPasteBinary,
  readWaylandDataControlSnapshot,
  readWaylandDataControlTypes,
  readWlPasteBuffer,
  resolveLinuxClipboardBinary,
  spawnWaylandDataControlWriter,
  writeWlCopyText,
} from '../remote-desktop/linuxWaylandDataControl.js';

const WRITER_CLOSE_GRACE_MS = 500;
const ELECTRON_FALLBACK_MAX_READBACK_ATTEMPTS = 4;
const ELECTRON_FALLBACK_RETRY_DELAY_MS = 75;
const SYSTEM_TEXT_MAX_BYTES = 2 * 1024 * 1024;
const PREFERRED_TEXT_MIMES = [
  'text/plain;charset=utf-8',
  'text/plain',
  'UTF8_STRING',
] as const;

const META_CLIPBOARD_TARGETS = new Set([
  'targets',
  'timestamp',
  'multiple',
  'save_targets',
  'delete',
]);

const TEXT_CLIPBOARD_MIMES = new Set([
  'text/plain',
  'utf8_string',
  'string',
  'text',
  'compound_text',
]);

const HTML_CLIPBOARD_MIMES = new Set(['text/html']);
const RTF_CLIPBOARD_MIMES = new Set(['text/rtf', 'application/rtf']);

export type WaylandSystemClipboardSnapshot =
  | { kind: 'empty' }
  | { kind: 'native'; content: RemoteClipboardContent }
  | { kind: 'unsupported'; reason: string };

export type WaylandClipboardWriteResult =
  | {
      ok: true;
      verified: true;
      backend: 'data-control' | 'wl-copy' | 'electron';
      dataControlFailureReason?: string;
    }
  | {
      ok: true;
      verified: false;
      backend: 'data-control' | 'wl-copy' | 'electron';
      reason: 'no_system_verifier';
      dataControlFailureReason?: string;
    }
  | { ok: false; verified: false; reason: string; dataControlFailureReason?: string };

export type WaylandClipboardRestoreOutcome =
  | 'restored'
  | 'skipped-changed'
  | 'skipped-unsupported'
  | 'failed';

export interface WaylandVoiceClipboardDeps {
  hasWlPaste?: () => boolean;
  hasWlCopy?: () => boolean;
  writeWlCopy?: (text: string) => Promise<void>;
  resolveBinary?: () => Promise<string>;
  spawnWriter?: (
    executable: string,
    content: RemoteClipboardContent,
  ) => Promise<ChildProcessWithoutNullStreams>;
  readSnapshot?: () => Promise<{ formats: string[]; content: RemoteClipboardContent }>;
  readTypes?: () => Promise<string[]>;
  readMimeBuffer?: (mime: string) => Promise<Buffer>;
  electronWriteText?: (text: string) => void;
  sleep?: (ms: number) => Promise<void>;
}

function classifyWaylandClipboardMime(rawMime: string): 'meta' | 'text' | 'html' | 'rtf' | 'png' | 'unsupported' {
  const mime = rawMime.trim().toLowerCase();
  if (!mime) return 'meta';
  if (META_CLIPBOARD_TARGETS.has(mime)) return 'meta';
  if (TEXT_CLIPBOARD_MIMES.has(mime) || /^text\/plain;\s*charset=[a-z0-9._-]+$/.test(mime)) {
    return 'text';
  }
  if (HTML_CLIPBOARD_MIMES.has(mime) || /^text\/html;\s*charset=[a-z0-9._-]+$/.test(mime)) {
    return 'html';
  }
  if (RTF_CLIPBOARD_MIMES.has(mime)) return 'rtf';
  if (mime === 'image/png') return 'png';
  return 'unsupported';
}

export function isRestorableWaylandClipboardFormats(formats: readonly string[]): boolean {
  if (formats.length === 0) return true;
  let hasContentFormat = false;
  for (const format of formats) {
    const kind = classifyWaylandClipboardMime(format);
    if (kind === 'unsupported') return false;
    if (kind !== 'meta') hasContentFormat = true;
  }
  return hasContentFormat;
}

function closeWriterProcess(child: ChildProcessWithoutNullStreams): void {
  try {
    if (!child.stdin.destroyed && child.exitCode === null) {
      child.stdin.end();
    }
  } catch {
  }
  if (child.exitCode !== null) return;
  const timer = setTimeout(() => {
    if (child.exitCode === null) {
      try {
        child.kill('SIGTERM');
      } catch {
      }
    }
  }, WRITER_CLOSE_GRACE_MS);
  timer.unref?.();
  child.once('exit', () => clearTimeout(timer));
}

export class WaylandVoiceClipboard {
  private readonly hasWlPaste: () => boolean;
  private readonly hasWlCopy: () => boolean;
  private readonly writeWlCopy: (text: string) => Promise<void>;
  private readonly resolveBinary: () => Promise<string>;
  private readonly spawnWriter: (
    executable: string,
    content: RemoteClipboardContent,
  ) => Promise<ChildProcessWithoutNullStreams>;
  private readonly readSnapshot: () => Promise<{
    formats: string[];
    content: RemoteClipboardContent;
  }>;
  private readonly readTypes: () => Promise<string[]>;
  private readonly readMimeBuffer: (mime: string) => Promise<Buffer>;
  private readonly electronWriteText: (text: string) => void;
  private readonly sleep: (ms: number) => Promise<void>;

  private writer: ChildProcessWithoutNullStreams | null = null;

  constructor(deps: WaylandVoiceClipboardDeps = {}) {
    this.hasWlPaste = deps.hasWlPaste ?? hasWlPasteBinary;
    this.hasWlCopy = deps.hasWlCopy ?? hasWlCopyBinary;
    this.writeWlCopy = deps.writeWlCopy ?? writeWlCopyText;
    this.resolveBinary = deps.resolveBinary ?? resolveLinuxClipboardBinary;
    this.spawnWriter = deps.spawnWriter ?? spawnWaylandDataControlWriter;
    this.readSnapshot = deps.readSnapshot ?? (() => readWaylandDataControlSnapshot({ primary: false }));
    this.readTypes = deps.readTypes ?? (() => readWaylandDataControlTypes(false));
    this.readMimeBuffer =
      deps.readMimeBuffer ??
      ((mime: string) => readWlPasteBuffer(['--no-newline', '--type', mime], SYSTEM_TEXT_MAX_BYTES));
    this.electronWriteText =
      deps.electronWriteText ?? ((text: string) => clipboard.writeText(text, 'clipboard'));
    this.sleep =
      deps.sleep ?? ((ms: number) => new Promise((resolve) => setTimeout(resolve, ms)));
  }

  stopWriter(): void {
    const current = this.writer;
    this.writer = null;
    if (current) {
      closeWriterProcess(current);
    }
  }

  async readSystemText(): Promise<{ ok: true; text: string } | { ok: false; reason: string }> {
    if (!this.hasWlPaste()) {
      return { ok: false, reason: 'wl_paste_unavailable' };
    }
    try {
      const types = await this.readTypes();
      if (types.length === 0) {
        return { ok: true, text: '' };
      }
      const mime = PREFERRED_TEXT_MIMES.find((candidate) => types.includes(candidate));
      if (!mime) {
        return { ok: true, text: '' };
      }
      const buffer = await this.readMimeBuffer(mime);
      return { ok: true, text: buffer.toString('utf8') };
    } catch {
      return { ok: false, reason: 'wl_paste_failed' };
    }
  }

  async writeSystemContent(
    content: RemoteClipboardContent,
  ): Promise<{ ok: true } | { ok: false; reason: string }> {
    let executable: string;
    try {
      executable = await this.resolveBinary();
    } catch (error) {
      const reason = getWaylandDataControlErrorReason(error);
      return {
        ok: false,
        reason: reason ? `data_control_${reason}` : 'data_control_binary_unavailable',
      };
    }
    let child: ChildProcessWithoutNullStreams;
    try {
      child = await this.spawnWriter(executable, content);
    } catch (error) {
      const reason = getWaylandDataControlErrorReason(error);
      return {
        ok: false,
        reason: reason ? `data_control_${reason}` : 'data_control_write_failed',
      };
    }
    const previous = this.writer;
    this.writer = child;
    child.once('exit', () => {
      if (this.writer === child) {
        this.writer = null;
      }
    });
    if (previous && previous !== child) {
      closeWriterProcess(previous);
    }
    return { ok: true };
  }

  async writeAndVerifyText(
    text: string,
    options?: { allowElectronFallback?: boolean },
  ): Promise<WaylandClipboardWriteResult> {
    const allowElectronFallback = options?.allowElectronFallback ?? true;
    const dataControl = await this.writeSystemContent({ text });
    if (dataControl.ok) {
      const readback = await this.readSystemText();
      if (readback.ok) {
        if (readback.text === text) {
          return { ok: true, verified: true, backend: 'data-control' };
        }
        this.stopWriter();
        return { ok: false, verified: false, reason: 'system_readback_mismatch' };
      }
      return {
        ok: true,
        verified: false,
        backend: 'data-control',
        reason: 'no_system_verifier',
      };
    }

    if (!allowElectronFallback) {
      return { ok: false, verified: false, reason: dataControl.reason };
    }

    if (this.hasWlCopy()) {
      let wlCopyOk = false;
      try {
        await this.writeWlCopy(text);
        wlCopyOk = true;
      } catch {
        wlCopyOk = false;
      }
      if (wlCopyOk) {
        const wlCopyReadback = await this.readSystemText();
        if (!wlCopyReadback.ok) {
          return {
            ok: true,
            verified: false,
            backend: 'wl-copy',
            reason: 'no_system_verifier',
            dataControlFailureReason: dataControl.reason,
          };
        }
        if (wlCopyReadback.text === text) {
          return {
            ok: true,
            verified: true,
            backend: 'wl-copy',
            dataControlFailureReason: dataControl.reason,
          };
        }
      }
    }

    for (let attempt = 0; attempt < ELECTRON_FALLBACK_MAX_READBACK_ATTEMPTS; attempt += 1) {
      if (attempt > 0) {
        await this.sleep(ELECTRON_FALLBACK_RETRY_DELAY_MS);
      }
      try {
        this.electronWriteText(text);
      } catch {
        return {
          ok: false,
          verified: false,
          reason: 'electron_clipboard_write_failed',
          dataControlFailureReason: dataControl.reason,
        };
      }

      const readback = await this.readSystemText();
      if (!readback.ok) {
        return {
          ok: true,
          verified: false,
          backend: 'electron',
          reason: 'no_system_verifier',
          dataControlFailureReason: dataControl.reason,
        };
      }
      if (readback.text === text) {
        return {
          ok: true,
          verified: true,
          backend: 'electron',
          dataControlFailureReason: dataControl.reason,
        };
      }
    }
    return {
      ok: false,
      verified: false,
      reason: 'system_readback_mismatch',
      dataControlFailureReason: dataControl.reason,
    };
  }

  async captureSystemSnapshot(): Promise<WaylandSystemClipboardSnapshot> {
    if (!this.hasWlPaste()) {
      return { kind: 'unsupported', reason: 'wl_paste_unavailable' };
    }
    try {
      const snapshot = await this.readSnapshot();
      if (snapshot.formats.length === 0) {
        return { kind: 'empty' };
      }
      if (!isRestorableWaylandClipboardFormats(snapshot.formats)) {
        return { kind: 'unsupported', reason: 'unsupported_format' };
      }
      const offeredFamilies = new Set(
        snapshot.formats
          .map((format) => classifyWaylandClipboardMime(format))
          .filter((kind): kind is 'text' | 'html' | 'rtf' | 'png' => kind !== 'meta' && kind !== 'unsupported'),
      );
      if (
        (offeredFamilies.has('text') && !snapshot.content.text) ||
        (offeredFamilies.has('html') && !snapshot.content.html) ||
        (offeredFamilies.has('rtf') && !snapshot.content.rtf) ||
        (offeredFamilies.has('png') && !snapshot.content.png)
      ) {
        return { kind: 'unsupported', reason: 'incomplete_snapshot' };
      }
      if (
        !snapshot.content.text &&
        !snapshot.content.html &&
        !snapshot.content.rtf &&
        !snapshot.content.png
      ) {
        return { kind: 'empty' };
      }
      return { kind: 'native', content: snapshot.content };
    } catch (error) {
      return {
        kind: 'unsupported',
        reason: error instanceof Error ? error.message : 'snapshot_read_failed',
      };
    }
  }

  async restoreSystemSnapshot(
    snapshot: WaylandSystemClipboardSnapshot,
    expectedTemporaryText: string,
  ): Promise<WaylandClipboardRestoreOutcome> {
    if (snapshot.kind === 'unsupported') {
      return 'skipped-unsupported';
    }
    const current = await this.readSystemText();
    if (!current.ok) {
      return 'failed';
    }
    if (current.text !== expectedTemporaryText) {
      return 'skipped-changed';
    }
    if (snapshot.kind === 'empty') {
      this.stopWriter();
      return 'restored';
    }
    const restored = await this.writeSystemContent(snapshot.content);
    return restored.ok ? 'restored' : 'failed';
  }
}

export const waylandVoiceClipboard = new WaylandVoiceClipboard();
