import path from 'node:path';
import { realpath } from 'node:fs/promises';
import { RipgrepSearcher, type SearchEvent, type SearcherLogger } from '@cindy/file-browser-core';
import { isDataOwnerPushStamp, type DataOwnerPushStamp } from '../../../desktop/src/shared/dataOwnerPush.js';

type Owner = DataOwnerPushStamp;
type Batch = { searchId: string; events: SearchEvent[] };
type Sink = (batch: Batch) => boolean;
type Connected = { owner: Owner; send: Sink; windows: Map<string, Slot> };
type Slot = { generation: number; stop?: (reason?: string) => void };
type Row = { workingDir: string | null; remoteHostId?: string | null; agentDeviceId?: string | null };
const same = (a: Owner, b: Owner | null) => !!b && !!a.dataOwnerId &&
  a.dataOwnerId === b.dataOwnerId && a.ownerGeneration === b.ownerGeneration;
const fail = (code: string, message: string) => ({ ok: false as const, code, message });
const workdirSeparator = path.sep === '\\' ? /[\\/]/ : path.sep;

export function assembleProjectSearch(input: {
  currentOwner(): Owner | null;
  held(): boolean;
  onHold(listener: () => void): void;
  session(id: string): Promise<Row | null>;
  localDevice(id: string): boolean;
  binary(): string;
  logger: SearcherLogger;
}) {
  const streams = new Map<string, Connected>();
  input.onHold(() => {
    for (const stream of streams.values()) {
      for (const [windowId, slot] of stream.windows) {
        stream.windows.set(windowId, { generation: slot.generation });
        slot.stop?.(same(stream.owner, input.currentOwner()) ? 'Project search stopped because the profile is in use' : undefined);
      }
    }
  });
  function disconnect(id: string, stream: Connected) {
    if (streams.get(id) !== stream) return;
    streams.delete(id);
    for (const slot of stream.windows.values()) slot.stop?.();
    stream.windows.clear();
  }
  return {
    connect(id: string, owner: Owner, send: Sink) {
      if (!same(owner, input.currentOwner()) || streams.has(id)) return undefined;
      const stream: Connected = { owner, send, windows: new Map() };
      streams.set(id, stream);
      return () => disconnect(id, stream);
    },
    reset() {
      for (const [id, stream] of streams) disconnect(id, stream);
    },
    async invoke(action: string, raw: unknown) {
      if (!raw || typeof raw !== 'object') return fail('INVALID_PARAMS', 'Invalid search request');
      const b = raw as Record<string, unknown>;
      const { streamId, windowId, generation, owner } = b;
      if (typeof streamId !== 'string' || typeof windowId !== 'string' || windowId.length > 80 ||
          typeof generation !== 'number' || !Number.isSafeInteger(generation) || generation < 1 ||
          !isDataOwnerPushStamp(owner)) return fail('INVALID_PARAMS', 'Invalid search identity');
      const stream = streams.get(streamId);
      if (!stream || !same(owner, stream.owner) || !same(owner, input.currentOwner())) {
        return fail('SEARCH_SCOPE_CHANGED', 'Search connection or account changed');
      }
      if (action !== 'start' && action !== 'cancel') return fail('INVALID_PARAMS', 'Unknown search operation');
      if (action === 'start' && input.held()) return fail('PRECONDITION_FAILED', 'The profile is in use');
      const previous = stream.windows.get(windowId);
      if (!previous && stream.windows.size >= 1024) return fail('SEARCH_SCOPE_CHANGED', 'Reconnect the search stream');
      if (previous && generation <= previous.generation) return fail('SEARCH_SUPERSEDED', 'Search has been replaced');
      const slot: Slot = { generation };
      stream.windows.set(windowId, slot);
      previous?.stop?.();
      if (action === 'cancel') return { ok: true };
      const current = () => streams.get(streamId) === stream && stream.windows.get(windowId) === slot &&
        same(owner, input.currentOwner());
      const { searchId, sessionId, workdir, query, caseSensitive, maxMatches } = b;
      if (b.remoteHostId) return fail('UNSUPPORTED_CAPABILITY', 'SSH project search is unavailable');
      if (typeof searchId !== 'string' || searchId.length > 80 || typeof sessionId !== 'string' || !sessionId ||
          typeof query !== 'string' || !query.trim() || query.length > 8192 || typeof caseSensitive !== 'boolean' ||
          typeof workdir !== 'string' || !path.isAbsolute(workdir) || workdir.split(workdirSeparator).includes('..') ||
          typeof maxMatches !== 'number' || !Number.isInteger(maxMatches) || maxMatches < 1 || maxMatches > 1000) {
        return fail('INVALID_PARAMS', 'Invalid search parameters');
      }
      const row = await input.session(sessionId);
      if (row?.remoteHostId || (row?.agentDeviceId && !input.localDevice(row.agentDeviceId))) return fail('UNSUPPORTED_CAPABILITY', 'Remote project search is unavailable');
      if (!row?.workingDir || !path.isAbsolute(row.workingDir) || path.relative(row.workingDir, workdir) !== '') {
        return fail('PERMISSION_DENIED', 'Search requires the session working directory');
      }
      const root = await realpath(row.workingDir);
      if (!current()) return fail('SEARCH_SUPERSEDED', 'Search has been replaced');
      const searcher = new RipgrepSearcher({ rgPath: input.binary(), logger: input.logger, projectRootOnly: true });
      let timer: ReturnType<typeof setTimeout> | undefined;
      let pending: SearchEvent[] = [];
      const batchOverhead = Buffer.byteLength(JSON.stringify({ searchId, events: [] }));
      let bytes = batchOverhead;
      function stop(reason?: string) {
        clearTimeout(timer);
        pending = [];
        searcher.removeListener('event', event);
        searcher.cancelAll();
        slot.stop = undefined;
        if (reason) stream!.send({ searchId: searchId as string, events: [{ type: 'error', searchId: searchId as string, message: reason }] });
      }
      function flush() {
        clearTimeout(timer);
        timer = undefined;
        const events = pending;
        bytes = batchOverhead;
        pending = [];
        if (!current() || !stream!.send({ searchId: searchId as string, events })) stop();
      }
      function event(evt: SearchEvent) {
        if (!current()) { stop(); return; }
        const payload = { ...evt, searchId: searchId as string };
        const size = Buffer.byteLength(JSON.stringify(payload));
        if (batchOverhead + size > 512 * 1024) {
          if (pending.length) flush();
          if (!slot.stop) return;
          pending.push({ type: 'error', searchId: payload.searchId, message: 'A search result exceeds the size limit' });
          flush();
          stop();
          return;
        }
        if (bytes + size + (pending.length ? 1 : 0) > 512 * 1024) flush();
        if (!slot.stop) return;
        pending.push(payload);
        bytes += size + (pending.length > 1 ? 1 : 0);
        if (evt.type !== 'match' || pending.length >= 32) flush();
        else timer ??= setTimeout(flush, 16);
        if (evt.type !== 'match') stop();
      }
      slot.stop = stop;
      searcher.on('event', event);
      searcher.start({ workdir: root, query, caseSensitive, maxMatches });
      return { ok: true, searchId };
    },
  };
}
