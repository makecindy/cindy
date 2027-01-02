import { EventEmitter } from 'node:events';
import { randomUUID } from 'node:crypto';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import {
  DL_REMOTE_TERMINAL_EVENT_CHANNEL,
  REMOTE_TERMINAL_FLUSH_INTERVAL_MS,
  REMOTE_TERMINAL_IDLE_TIMEOUT_MS,
  REMOTE_TERMINAL_MAX_INPUT_BYTES,
  REMOTE_TERMINAL_MAX_PUSH_BYTES,
  REMOTE_TERMINAL_MAX_SESSIONS_PER_CONTROLLER,
  REMOTE_TERMINAL_MAX_SESSIONS_TOTAL,
  REMOTE_TERMINAL_PENDING_MAX_BYTES,
  REMOTE_TERMINAL_PROTOCOL_VERSION,
  REMOTE_TERMINAL_RING_MAX_BYTES,
  parseRemoteTerminalRequest,
  type RemoteTerminalCloseReason,
  type RemoteTerminalExitInfo,
  type RemoteTerminalOpenReply,
  type RemoteTerminalOutputChunk,
  type RemoteTerminalPingReply,
  type RemoteTerminalPushPayload,
  type RemoteTerminalReadReply,
  type RemoteTerminalStatusReply,
} from '@cindy/device-link';
import type { ShellId } from '../../shared/terminal-bridge.js';
import { createLogger } from '../logger.js';
import type { HostTerminalService } from './hostTerminalService.js';
import type { PtyOwner } from './ptyManager.js';

const log = createLogger('remote-terminal');

const DEFAULT_COLS = 80;
const DEFAULT_ROWS = 24;
const READ_MAX_BYTES = 32 * 1024;

export type RemoteTerminalPushSender = (
  channel: typeof DL_REMOTE_TERMINAL_EVENT_CHANNEL,
  payload: RemoteTerminalPushPayload,
) => void;

export interface RemoteTerminalHostDeps {
  terminalService: HostTerminalService;
  isEnabled: () => boolean;
  isControllerAllowed?: (controllerDeviceId: string) => boolean;
  getDefaultShellPref?: () => ShellId;
  getDefaultCwd?: () => string;
  getEnvForWorkingDir?: (cwd: string) => Record<string, string> | undefined;
  now?: () => number;
  ringMaxBytes?: number;
  pendingMaxBytes?: number;
  maxPushBytes?: number;
  flushIntervalMs?: number;
  idleTimeoutMs?: number;
  maxSessionsPerController?: number;
  maxSessionsTotal?: number;
}

class RemoteControllerPtyOwner extends EventEmitter implements PtyOwner {
  private destroyed = false;
  isDestroyed(): boolean {
    return this.destroyed;
  }
  destroy(): void {
    if (this.destroyed) return;
    this.destroyed = true;
    this.emit('destroyed');
  }
}

interface PendingChunk {
  seq: number;
  data: string;
  bytes: number;
}

interface RemoteTerminalSession {
  sessionId: string;
  ptyId: string;
  generation: string;
  controllerDeviceId: string;
  owner: RemoteControllerPtyOwner;
  cwd: string;
  shellId: Exclude<ShellId, 'auto'>;
  shellDisplayName: string;
  cols: number;
  rows: number;
  exit: RemoteTerminalExitInfo | null;
  lastActivityAt: number;
  sendPush: RemoteTerminalPushSender;
  seq: number;
  ring: PendingChunk[];
  ringBytes: number;
  ringTruncated: boolean;
  ringDroppedBytes: number;
  pending: PendingChunk[];
  pendingBytes: number;
  pendingTruncated: boolean;
  pendingDroppedBytes: number;
  flushTimer: ReturnType<typeof setTimeout> | null;
}

function remotePtyId(sessionId: string): string {
  return `remote-cli:${sessionId}`;
}

function splitByUtf8Bytes(text: string, maxBytes: number): [string, string] {
  if (Buffer.byteLength(text, 'utf8') <= maxBytes) return [text, ''];
  let low = 1;
  let high = text.length;
  while (low < high) {
    const mid = Math.ceil((low + high) / 2);
    if (Buffer.byteLength(text.slice(0, mid), 'utf8') <= maxBytes) {
      low = mid;
    } else {
      high = mid - 1;
    }
  }
  let cut = low;
  if (cut > 1 && cut < text.length) {
    const code = text.charCodeAt(cut - 1);
    if (code >= 0xd800 && code <= 0xdbff) cut -= 1;
  }
  if (cut <= 0) cut = 1;
  if (cut === 1 && text.length >= 2) {
    const first = text.charCodeAt(0);
    const second = text.charCodeAt(1);
    if (first >= 0xd800 && first <= 0xdbff && second >= 0xdc00 && second <= 0xdfff) {
      cut = 2;
    }
  }
  return [text.slice(0, cut), text.slice(cut)];
}

function splitAllByUtf8Bytes(text: string, maxBytes: number): string[] {
  if (Buffer.byteLength(text, 'utf8') <= maxBytes) return [text];
  const parts: string[] = [];
  let remaining = text;
  while (remaining.length > 0) {
    const [prefix, rest] = splitByUtf8Bytes(remaining, maxBytes);
    parts.push(prefix);
    remaining = rest;
  }
  return parts;
}

interface PendingOpen {
  sessionId: string;
  controllerDeviceId: string;
  cancelled: boolean;
  promise: Promise<RemoteTerminalOpenReply>;
}

export class RemoteTerminalHostService {
  private readonly terminalService: HostTerminalService;
  private readonly isEnabled: () => boolean;
  private readonly isControllerAllowed?: (controllerDeviceId: string) => boolean;
  private readonly getDefaultShellPref: () => ShellId;
  private readonly getDefaultCwd: () => string;
  private readonly getEnvForWorkingDir?: (cwd: string) => Record<string, string> | undefined;
  private readonly now: () => number;
  private readonly ringMaxBytes: number;
  private readonly pendingMaxBytes: number;
  private readonly maxPushBytes: number;
  private readonly flushIntervalMs: number;
  private readonly idleTimeoutMs: number;
  private readonly maxSessionsPerController: number;
  private readonly maxSessionsTotal: number;

  private readonly sessions = new Map<string, RemoteTerminalSession>();
  private readonly pendingOpens = new Map<string, PendingOpen>();
  private readonly ptyToSessionId = new Map<string, string>();
  private sweepTimer: ReturnType<typeof setInterval> | null = null;

  constructor(deps: RemoteTerminalHostDeps) {
    this.terminalService = deps.terminalService;
    this.isEnabled = deps.isEnabled;
    this.isControllerAllowed = deps.isControllerAllowed;
    this.getDefaultShellPref = deps.getDefaultShellPref ?? (() => 'auto');
    this.getDefaultCwd = deps.getDefaultCwd ?? (() => os.homedir());
    this.getEnvForWorkingDir = deps.getEnvForWorkingDir;
    this.now = deps.now ?? (() => Date.now());
    this.ringMaxBytes = deps.ringMaxBytes ?? REMOTE_TERMINAL_RING_MAX_BYTES;
    this.pendingMaxBytes = deps.pendingMaxBytes ?? REMOTE_TERMINAL_PENDING_MAX_BYTES;
    this.maxPushBytes = deps.maxPushBytes ?? REMOTE_TERMINAL_MAX_PUSH_BYTES;
    this.flushIntervalMs = deps.flushIntervalMs ?? REMOTE_TERMINAL_FLUSH_INTERVAL_MS;
    this.idleTimeoutMs = deps.idleTimeoutMs ?? REMOTE_TERMINAL_IDLE_TIMEOUT_MS;
    this.maxSessionsPerController =
      deps.maxSessionsPerController ?? REMOTE_TERMINAL_MAX_SESSIONS_PER_CONTROLLER;
    this.maxSessionsTotal = deps.maxSessionsTotal ?? REMOTE_TERMINAL_MAX_SESSIONS_TOTAL;
  }

  async handleInvoke(
    controllerDeviceId: string,
    rawRequest: unknown,
    sendPush: RemoteTerminalPushSender,
  ): Promise<unknown> {
    const req = parseRemoteTerminalRequest(rawRequest);
    if (!req) {
      throw new Error('[REMOTE_TERMINAL_INVALID] invalid remote terminal request');
    }

    if (req.op === 'status') {
      const enabled = this.isEnabled();
      const reply: RemoteTerminalStatusReply = {
        version: REMOTE_TERMINAL_PROTOCOL_VERSION,
        enabled,
        ...(enabled ? { defaultCwd: this.getDefaultCwd() } : {}),
      };
      return reply;
    }

    if (req.op === 'close') {
      const pending = this.pendingOpens.get(req.sessionId);
      if (pending && pending.controllerDeviceId === controllerDeviceId) {
        pending.cancelled = true;
      }
      const existing = this.sessions.get(req.sessionId);
      if (existing && existing.controllerDeviceId === controllerDeviceId) {
        this.disposeSession(existing, 'closed', false);
      }
      return { ok: true };
    }

    if (!this.isEnabled()) {
      throw new Error('[REMOTE_TERMINAL_DISABLED] remote terminal is disabled on this computer');
    }
    if (this.isControllerAllowed && !this.isControllerAllowed(controllerDeviceId)) {
      throw new Error('[ACCESS_REVOKED] remote terminal access revoked');
    }

    switch (req.op) {
      case 'open':
        return this.handleOpen(controllerDeviceId, req, sendPush);
      case 'write':
        return this.handleWrite(controllerDeviceId, req.sessionId, req.data, sendPush);
      case 'resize':
        return this.handleResize(controllerDeviceId, req.sessionId, req.cols, req.rows, sendPush);
      case 'read':
        return this.handleRead(controllerDeviceId, req.sessionId, req.cursor, req.generation, sendPush);
      case 'ping':
        return this.handlePing(controllerDeviceId, req.sessionId, sendPush);
      case 'restart':
        return this.handleRestart(controllerDeviceId, req.sessionId, req.cols, req.rows, sendPush);
    }
  }

  controllerGone(controllerDeviceId: string): void {
    for (const pending of this.pendingOpens.values()) {
      if (pending.controllerDeviceId === controllerDeviceId) {
        pending.cancelled = true;
      }
    }
    const toDispose: RemoteTerminalSession[] = [];
    for (const session of this.sessions.values()) {
      if (session.controllerDeviceId === controllerDeviceId) {
        toDispose.push(session);
      }
    }
    for (const session of toDispose) {
      this.disposeSession(session, 'closed', false);
    }
  }

  closeAll(reason: RemoteTerminalCloseReason = 'closed'): void {
    for (const pending of this.pendingOpens.values()) {
      pending.cancelled = true;
    }
    const all = [...this.sessions.values()];
    for (const session of all) {
      this.disposeSession(session, reason, true);
    }
  }

  activeSessionCount(): number {
    return this.sessions.size;
  }

  isTerminalEnabled(): boolean {
    return this.isEnabled();
  }

  private requireOwnedSession(
    controllerDeviceId: string,
    sessionId: string,
    sendPush: RemoteTerminalPushSender,
  ): RemoteTerminalSession {
    const session = this.sessions.get(sessionId);
    if (!session || session.controllerDeviceId !== controllerDeviceId) {
      throw new Error('[REMOTE_TERMINAL_NOT_FOUND] remote terminal session not found');
    }
    session.sendPush = sendPush;
    session.lastActivityAt = this.now();
    return session;
  }

  private handleOpen(
    controllerDeviceId: string,
    req: Extract<ReturnType<typeof parseRemoteTerminalRequest>, { op: 'open' }>,
    sendPush: RemoteTerminalPushSender,
  ): Promise<RemoteTerminalOpenReply> {
    if (req.sessionId) {
      const pending = this.pendingOpens.get(req.sessionId);
      if (pending) {
        if (pending.controllerDeviceId !== controllerDeviceId) {
          return Promise.reject(
            new Error('[REMOTE_TERMINAL_NOT_FOUND] remote terminal session not found'),
          );
        }
        return pending.promise.then((reply) => {
          const existing = this.sessions.get(req.sessionId!);
          if (
            !existing ||
            existing.controllerDeviceId !== controllerDeviceId ||
            existing.generation !== reply.generation
          ) {
            throw new Error('[REMOTE_TERMINAL_NOT_FOUND] remote terminal session not found');
          }
          if (!this.isEnabled()) {
            throw new Error('[REMOTE_TERMINAL_DISABLED] remote terminal is disabled on this computer');
          }
          if (this.isControllerAllowed && !this.isControllerAllowed(controllerDeviceId)) {
            throw new Error('[ACCESS_REVOKED] remote terminal access revoked');
          }
          existing.sendPush = sendPush;
          existing.lastActivityAt = this.now();
          if (!existing.exit && req.cols !== undefined && req.rows !== undefined) {
            this.terminalService.manager.resize(existing.ptyId, req.cols, req.rows);
            existing.cols = req.cols;
            existing.rows = req.rows;
          }
          return this.toOpenReply(existing, true);
        });
      }

      const existing = this.sessions.get(req.sessionId);
      if (existing) {
        if (existing.controllerDeviceId !== controllerDeviceId) {
          return Promise.reject(
            new Error('[REMOTE_TERMINAL_NOT_FOUND] remote terminal session not found'),
          );
        }
        existing.sendPush = sendPush;
        existing.lastActivityAt = this.now();
        if (!existing.exit && req.cols !== undefined && req.rows !== undefined) {
          this.terminalService.manager.resize(existing.ptyId, req.cols, req.rows);
          existing.cols = req.cols;
          existing.rows = req.rows;
        }
        return this.toOpenReply(existing, true);
      }
    }

    let controllerCount = 0;
    for (const s of this.sessions.values()) {
      if (s.controllerDeviceId === controllerDeviceId) controllerCount += 1;
    }
    let pendingOnlyTotal = 0;
    for (const p of this.pendingOpens.values()) {
      if (this.sessions.has(p.sessionId)) continue;
      pendingOnlyTotal += 1;
      if (p.controllerDeviceId === controllerDeviceId) controllerCount += 1;
    }
    const totalCount = this.sessions.size + pendingOnlyTotal;
    if (
      controllerCount >= this.maxSessionsPerController ||
      totalCount >= this.maxSessionsTotal
    ) {
      return Promise.reject(
        new Error('[REMOTE_TERMINAL_LIMIT] remote terminal session limit reached'),
      );
    }

    let sessionId = req.sessionId ?? randomUUID().replace(/-/g, '').slice(0, 24);
    while (!req.sessionId && (this.sessions.has(sessionId) || this.pendingOpens.has(sessionId))) {
      sessionId = randomUUID().replace(/-/g, '').slice(0, 24);
    }

    const pendingEntry: PendingOpen = {
      sessionId,
      controllerDeviceId,
      cancelled: false,
      promise: Promise.resolve(null as unknown as RemoteTerminalOpenReply),
    };
    this.pendingOpens.set(sessionId, pendingEntry);

    const openPromise = (async (): Promise<RemoteTerminalOpenReply> => {
      try {
        const cwd = await this.resolveWorkingDir(req.cwd);
        if (!this.isEnabled()) {
          throw new Error('[REMOTE_TERMINAL_DISABLED] remote terminal is disabled on this computer');
        }
        if (
          pendingEntry.cancelled ||
          (this.isControllerAllowed && !this.isControllerAllowed(controllerDeviceId))
        ) {
          throw new Error('[ACCESS_REVOKED] remote terminal access revoked');
        }

        const ptyId = remotePtyId(sessionId);
        const cols = req.cols ?? DEFAULT_COLS;
        const rows = req.rows ?? DEFAULT_ROWS;
        const shellPref = req.shellPref === undefined ? this.getDefaultShellPref() : req.shellPref;
        const owner = new RemoteControllerPtyOwner();

        const session: RemoteTerminalSession = {
          sessionId,
          ptyId,
          generation: randomUUID(),
          controllerDeviceId,
          owner,
          cwd,
          shellId: 'sh',
          shellDisplayName: 'Shell',
          cols,
          rows,
          exit: null,
          lastActivityAt: this.now(),
          sendPush,
          seq: 0,
          ring: [],
          ringBytes: 0,
          ringTruncated: false,
          ringDroppedBytes: 0,
          pending: [],
          pendingBytes: 0,
          pendingTruncated: false,
          pendingDroppedBytes: 0,
          flushTimer: null,
        };

        this.terminalService.attachOwnerSink(owner, {
          emitData: (payload) => {
            const sid = this.ptyToSessionId.get(payload.id);
            if (!sid) return;
            const target = this.sessions.get(sid);
            if (target) this.onPtyData(target, payload.chunk);
          },
          emitExit: (payload) => {
            const sid = this.ptyToSessionId.get(payload.id);
            if (!sid) return;
            const target = this.sessions.get(sid);
            if (target) this.onPtyExit(target, payload.exit);
          },
        });

        this.sessions.set(sessionId, session);
        this.ptyToSessionId.set(ptyId, sessionId);

        try {
          const multiboxEnv = this.getEnvForWorkingDir?.(cwd);
          const created = this.terminalService.manager.create({
            id: ptyId,
            cwd,
            cols,
            rows,
            shellPref,
            owner,
            retainOutput: false,
            ...(multiboxEnv ? { env: multiboxEnv } : {}),
          });
          session.shellId = created.shellId === 'program' ? 'sh' : created.shellId;
          session.shellDisplayName = created.shellDisplayName;
          this.ensureSweepTimer();
          log.info('remote terminal opened', {
            safe: { sessionId, shellId: created.shellId, cols, rows },
          });
        } catch (error) {
          this.sessions.delete(sessionId);
          this.ptyToSessionId.delete(ptyId);
          this.terminalService.detachOwnerSink(owner);
          owner.destroy();
          log.warn('remote terminal spawn failed', {
            safe: { sessionId, cols, rows },
          });
          throw new Error(
            `[REMOTE_TERMINAL_SPAWN_FAILED] ${error instanceof Error ? error.message : 'failed to spawn shell'}`,
          );
        }
        return await this.toOpenReply(session, false);
      } finally {
        this.pendingOpens.delete(sessionId);
      }
    })();

    pendingEntry.promise = openPromise;
    return openPromise;
  }

  private handleWrite(
    controllerDeviceId: string,
    sessionId: string,
    data: string,
    sendPush: RemoteTerminalPushSender,
  ): { ok: true } {
    if (Buffer.byteLength(data, 'utf8') > REMOTE_TERMINAL_MAX_INPUT_BYTES) {
      throw new Error('[REMOTE_TERMINAL_INPUT_TOO_LARGE] terminal input exceeds maximum size');
    }
    const session = this.requireOwnedSession(controllerDeviceId, sessionId, sendPush);
    if (session.exit) {
      throw new Error('[REMOTE_TERMINAL_NOT_FOUND] terminal session has already exited');
    }
    this.terminalService.manager.write(session.ptyId, data);
    return { ok: true };
  }

  private handleResize(
    controllerDeviceId: string,
    sessionId: string,
    cols: number,
    rows: number,
    sendPush: RemoteTerminalPushSender,
  ): { ok: true } {
    const session = this.requireOwnedSession(controllerDeviceId, sessionId, sendPush);
    if (!session.exit) {
      this.terminalService.manager.resize(session.ptyId, cols, rows);
    }
    session.cols = cols;
    session.rows = rows;
    return { ok: true };
  }

  private handleRead(
    controllerDeviceId: string,
    sessionId: string,
    cursor: number,
    generation: string | undefined,
    sendPush: RemoteTerminalPushSender,
  ): RemoteTerminalReadReply {
    const session = this.requireOwnedSession(controllerDeviceId, sessionId, sendPush);
    const oldest = session.ring[0]?.seq ?? session.seq + 1;
    const resetRequired =
      (generation !== undefined && generation !== session.generation) ||
      cursor < oldest - 1 ||
      cursor > session.seq;
    let nextCursor = resetRequired ? oldest - 1 : cursor;
    const chunks: RemoteTerminalOutputChunk[] = [];
    let bytes = 0;
    for (const item of session.ring) {
      if (item.seq <= nextCursor) continue;
      if (chunks.length > 0 && bytes + item.bytes > READ_MAX_BYTES) break;
      chunks.push({ seq: item.seq, data: item.data });
      bytes += item.bytes;
      nextCursor = item.seq;
    }
    return {
      version: REMOTE_TERMINAL_PROTOCOL_VERSION,
      sessionId: session.sessionId,
      generation: session.generation,
      chunks,
      cursor: nextCursor,
      hasMore: nextCursor < session.seq,
      resetRequired,
      truncated: session.ringTruncated,
      droppedBytes: session.ringDroppedBytes,
      exit: session.exit ? { ...session.exit } : null,
    };
  }

  private handlePing(
    controllerDeviceId: string,
    sessionId: string,
    sendPush: RemoteTerminalPushSender,
  ): RemoteTerminalPingReply {
    const session = this.requireOwnedSession(controllerDeviceId, sessionId, sendPush);
    return {
      ok: true,
      status: session.exit ? 'exited' : 'running',
      exit: session.exit ? { ...session.exit } : null,
      cursor: session.seq,
    };
  }

  private handleRestart(
    controllerDeviceId: string,
    sessionId: string,
    cols: number | undefined,
    rows: number | undefined,
    sendPush: RemoteTerminalPushSender,
  ): Promise<RemoteTerminalOpenReply> {
    const session = this.requireOwnedSession(controllerDeviceId, sessionId, sendPush);
    if (!session.exit) {
      throw new Error('[REMOTE_TERMINAL_INVALID] cannot restart a running terminal session');
    }
    if (session.flushTimer) {
      clearTimeout(session.flushTimer);
      session.flushTimer = null;
    }
    session.pending = [];
    session.pendingBytes = 0;
    session.pendingTruncated = false;
    session.pendingDroppedBytes = 0;
    session.ring = [];
    session.ringBytes = 0;
    session.ringTruncated = false;
    session.ringDroppedBytes = 0;
    session.seq = 0;
    session.exit = null;
    session.generation = randomUUID();

    try {
      const restarted = this.terminalService.manager.restart(session.ptyId, session.owner);
      session.shellId = restarted.shellId === 'program' ? 'sh' : restarted.shellId;
      session.shellDisplayName = restarted.shellDisplayName;
      if (cols !== undefined && rows !== undefined) {
        this.terminalService.manager.resize(session.ptyId, cols, rows);
        session.cols = cols;
        session.rows = rows;
      }
      log.info('remote terminal restarted', {
        safe: { sessionId, shellId: restarted.shellId, cols: session.cols, rows: session.rows },
      });
      return this.toOpenReply(session, false);
    } catch (error) {
      this.disposeSession(session, 'closed', false);
      throw new Error(
        `[REMOTE_TERMINAL_SPAWN_FAILED] ${error instanceof Error ? error.message : 'restart failed'}`,
      );
    }
  }

  private async resolveWorkingDir(requested?: string): Promise<string> {
    const fallback = this.getDefaultCwd();
    const target = requested ?? fallback;
    if (!path.isAbsolute(target) || target.includes('\0')) {
      throw new Error('[REMOTE_TERMINAL_INVALID] working directory must be an absolute path');
    }
    try {
      const resolved = await fs.realpath(target);
      const stat = await fs.stat(resolved);
      if (stat.isDirectory()) return resolved;
    } catch {
      if (requested !== undefined && target !== fallback) {
        try {
          const resolvedFallback = await fs.realpath(fallback);
          const stat = await fs.stat(resolvedFallback);
          if (stat.isDirectory()) return resolvedFallback;
        } catch {
        }
      }
    }
    throw new Error('[REMOTE_TERMINAL_INVALID] working directory is unavailable');
  }

  private onPtyData(session: RemoteTerminalSession, chunk: string): void {
    if (!chunk) return;
    session.lastActivityAt = this.now();
    const sliceMaxBytes = Math.max(4, Math.min(this.maxPushBytes, READ_MAX_BYTES));
    const parts = splitAllByUtf8Bytes(chunk, sliceMaxBytes);
    for (const data of parts) {
      const bytes = Buffer.byteLength(data, 'utf8');
      const seq = ++session.seq;

      session.ring.push({ seq, data, bytes });
      session.ringBytes += bytes;
      while (session.ringBytes > this.ringMaxBytes && session.ring.length > 0) {
        const dropped = session.ring.shift()!;
        session.ringBytes -= dropped.bytes;
        session.ringDroppedBytes += dropped.bytes;
        session.ringTruncated = true;
      }

      session.pending.push({ seq, data, bytes });
      session.pendingBytes += bytes;
      while (session.pendingBytes > this.pendingMaxBytes && session.pending.length > 0) {
        const dropped = session.pending.shift()!;
        session.pendingBytes -= dropped.bytes;
        session.pendingDroppedBytes += dropped.bytes;
        session.pendingTruncated = true;
      }
    }
    this.scheduleFlush(session);
  }

  private onPtyExit(session: RemoteTerminalSession, exit: RemoteTerminalExitInfo): void {
    this.flushPending(session, true);
    session.exit = { ...exit };
    log.info('remote terminal exited', {
      safe: { sessionId: session.sessionId, code: exit.code, signal: exit.signal },
    });
    this.safeSendPush(session, {
      sessionId: session.sessionId,
      generation: session.generation,
      event: { type: 'exit', exit: { ...exit }, cursor: session.seq },
    });
  }

  private scheduleFlush(session: RemoteTerminalSession): void {
    if (session.flushTimer || session.pending.length === 0) return;
    session.flushTimer = setTimeout(() => {
      session.flushTimer = null;
      if (!this.sessions.has(session.sessionId)) return;
      this.flushPending(session, false);
    }, this.flushIntervalMs);
    if (typeof session.flushTimer.unref === 'function') session.flushTimer.unref();
  }

  private flushPending(session: RemoteTerminalSession, drainAll: boolean): void {
    if (session.flushTimer) {
      clearTimeout(session.flushTimer);
      session.flushTimer = null;
    }
    while (session.pending.length > 0) {
      const batch: RemoteTerminalOutputChunk[] = [];
      let combinedBytes = 0;
      let lastSeq = session.seq;

      while (session.pending.length > 0) {
        const head = session.pending[0]!;
        if (combinedBytes > 0 && combinedBytes + head.bytes > this.maxPushBytes) break;
        session.pending.shift();
        session.pendingBytes -= head.bytes;
        batch.push({ seq: head.seq, data: head.data });
        combinedBytes += head.bytes;
        lastSeq = head.seq;
      }

      const truncated = session.pendingTruncated;
      const droppedBytes = session.pendingDroppedBytes;
      session.pendingTruncated = false;
      session.pendingDroppedBytes = 0;

      if (batch.length === 1) {
        const only = batch[0]!;
        this.safeSendPush(session, {
          sessionId: session.sessionId,
          generation: session.generation,
          event: {
            type: 'data',
            seq: only.seq,
            chunk: only.data,
            ...(truncated ? { truncated: true, droppedBytes } : {}),
          },
        });
      } else if (batch.length > 1) {
        this.safeSendPush(session, {
          sessionId: session.sessionId,
          generation: session.generation,
          event: {
            type: 'data',
            seq: lastSeq,
            chunk: '',
            chunks: batch,
            ...(truncated ? { truncated: true, droppedBytes } : {}),
          },
        });
      } else if (truncated) {
        this.safeSendPush(session, {
          sessionId: session.sessionId,
          generation: session.generation,
          event: {
            type: 'data',
            seq: lastSeq,
            chunk: '',
            truncated: true,
            droppedBytes,
          },
        });
      }

      if (!drainAll) break;
    }

    if (session.pending.length > 0) {
      this.scheduleFlush(session);
    }
  }

  private disposeSession(
    session: RemoteTerminalSession,
    reason: RemoteTerminalCloseReason,
    notifyController: boolean,
  ): void {
    if (!this.sessions.delete(session.sessionId)) return;
    this.ptyToSessionId.delete(session.ptyId);
    if (session.flushTimer) {
      clearTimeout(session.flushTimer);
      session.flushTimer = null;
    }
    session.pending = [];
    session.pendingBytes = 0;
    if (notifyController) {
      this.safeSendPush(session, {
        sessionId: session.sessionId,
        generation: session.generation,
        event: { type: 'closed', reason },
      });
    }
    this.terminalService.detachOwnerSink(session.owner);
    this.terminalService.manager.dispose(session.ptyId);
    session.owner.destroy();
    log.info('remote terminal closed', {
      safe: { sessionId: session.sessionId, reason },
    });
    this.stopSweepTimerIfIdle();
  }

  private safeSendPush(session: RemoteTerminalSession, payload: RemoteTerminalPushPayload): void {
    try {
      session.sendPush(DL_REMOTE_TERMINAL_EVENT_CHANNEL, payload);
    } catch {
    }
  }

  private async toOpenReply(session: RemoteTerminalSession, reattached: boolean): Promise<RemoteTerminalOpenReply> {
    const { generation, sessionId, owner, ptyId } = session;
    const deadline = Date.now() + 5000;
    const currentPid = () => this.terminalService.manager.list(owner).find(item => item.id === ptyId)?.pid;
    let pid = currentPid();
    while (pid === 0 && !session.exit) {
      if (Date.now() >= deadline) {
        this.disposeSession(session, 'closed', false);
        throw new Error('[REMOTE_TERMINAL_SPAWN_FAILED] terminal startup timed out');
      }
      await new Promise(resolve => setTimeout(resolve, 25));
      if (this.sessions.get(sessionId) !== session || session.generation !== generation) {
        throw new Error('[REMOTE_TERMINAL_NOT_FOUND] remote terminal session not found');
      }
      pid = currentPid();
    }
    if (pid === undefined) {
      throw new Error('[REMOTE_TERMINAL_NOT_FOUND] remote terminal session not found');
    }
    if (pid === 0 && session.exit) {
      this.disposeSession(session, 'closed', false);
      throw new Error('[REMOTE_TERMINAL_SPAWN_FAILED] terminal failed to start');
    }
    return {
      version: REMOTE_TERMINAL_PROTOCOL_VERSION,
      sessionId: session.sessionId,
      generation: session.generation,
      shellId: session.shellId,
      shellDisplayName: session.shellDisplayName,
      pid,
      cwd: session.cwd,
      cols: session.cols,
      rows: session.rows,
      cursor: session.seq,
      status: session.exit ? 'exited' : 'running',
      exit: session.exit ? { ...session.exit } : null,
      reattached,
    };
  }

  private ensureSweepTimer(): void {
    if (this.sweepTimer || this.sessions.size === 0) return;
    const interval = Math.min(15_000, Math.max(1_000, Math.floor(this.idleTimeoutMs / 4)));
    this.sweepTimer = setInterval(() => {
      const current = this.now();
      const expired: RemoteTerminalSession[] = [];
      for (const session of this.sessions.values()) {
        if (current - session.lastActivityAt >= this.idleTimeoutMs) {
          expired.push(session);
        }
      }
      for (const session of expired) {
        this.disposeSession(session, 'idle-timeout', true);
      }
    }, interval);
    if (typeof this.sweepTimer.unref === 'function') this.sweepTimer.unref();
  }

  private stopSweepTimerIfIdle(): void {
    if (this.sessions.size === 0 && this.sweepTimer) {
      clearInterval(this.sweepTimer);
      this.sweepTimer = null;
    }
  }
}
