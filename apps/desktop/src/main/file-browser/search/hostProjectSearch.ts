import { randomUUID } from 'node:crypto';
import type { IpcMain, IpcMainInvokeEvent, WebContents } from 'electron';
import type { SearchEvent } from '@cindy/file-browser-core';
import type { HostClient } from '../../host-delegation.js';
import type { DataOwnerPushStamp } from '../../../shared/dataOwnerPush.js';
import { HOST_PROJECT_SEARCH } from '@cindy/maker-shared/host-channel-contract';
import { extractIpcError } from '../../../shared/ipcError.js';
import { onceWebContentsEvent, onWebContentsEvent } from '../../webContentsEventHubCore.js';

type Stream = { id: string; owner: DataOwnerPushStamp; signal: AbortSignal; client: HostClient };
type Job = { id: string; uiId: string; target: WebContents; stream: Stream; window: WindowState };
type WindowState = { id: string; generation: number; job?: Job };

export function registerHostProjectSearch(input: {
  ipc: Pick<IpcMain, 'handle' | 'removeHandler'>;
  owner(): DataOwnerPushStamp | null;
  assertTrusted(event: IpcMainInvokeEvent): void;
  trusted(sender: WebContents): boolean;
  reconnect(): void;
}) {
  let stream: Stream | undefined;
  const windows = new WeakMap<WebContents, WindowState>();
  const jobs = new Map<string, Job>();
  const sameOwner = (s: Stream) => {
    const o = input.owner();
    return !!o?.dataOwnerId && o.dataOwnerId === s.owner.dataOwnerId && o.ownerGeneration === s.owner.ownerGeneration;
  };
  function forget(job: Job) {
    jobs.delete(job.id);
    if (job.window.job === job) job.window.job = undefined;
  }
  function cancel(job: Job) {
    forget(job);
    const { stream: s, window: w } = job;
    if (s !== stream || s.signal.aborted) return Promise.resolve();
    return s.client.request(HOST_PROJECT_SEARCH.cancel.path, {
      streamId: s.id, windowId: w.id, generation: ++w.generation, owner: s.owner,
    }, s.signal).then(result => {
      const reply = result as { ok?: boolean; code?: string } | null;
      if (!reply?.ok && reply?.code !== 'SEARCH_SUPERSEDED' && stream === s && !s.signal.aborted) input.reconnect();
    }, () => { if (stream === s && !s.signal.aborted) input.reconnect(); });
  }
  function windowFor(target: WebContents) {
    let w = windows.get(target);
    if (!w) {
      w = { id: randomUUID(), generation: 0 };
      windows.set(target, w);
      const invalidate = () => { if (w?.job) void cancel(w.job); };
      onceWebContentsEvent(target, 'destroyed', invalidate);
      onWebContentsEvent(target, 'render-process-gone', invalidate);
      onWebContentsEvent(target, 'did-start-navigation', (details, _url, inPlace, mainFrame) => {
        if ((details.isMainFrame ?? mainFrame) && !(details.isSameDocument ?? inPlace)) invalidate();
      });
    }
    return w;
  }

  input.ipc.removeHandler(HOST_PROJECT_SEARCH.start.desktopChannel);
  input.ipc.handle(HOST_PROJECT_SEARCH.start.desktopChannel, async (event, args) => {
    input.assertTrusted(event);
    const w = windowFor(event.sender);
    const s = stream;
    if (w.job) void cancel(w.job);
    if (args?.remoteHostId) return { ok: false, code: 'UNSUPPORTED_CAPABILITY', message: 'SSH project search is unavailable' };
    if (!s || s.signal.aborted || !sameOwner(s)) return { ok: false, code: 'SEARCH_DISCONNECTED', message: 'Search connection unavailable' };
    const id = randomUUID();
    const uiId = typeof args?.clientSearchId === 'string' ? args.clientSearchId : id;
    const job = { id, uiId, target: event.sender, window: w, stream: s };
    w.job = job;
    jobs.set(id, job);
    try {
      const result = await s.client.request(HOST_PROJECT_SEARCH.start.path, {
        sessionId: args?.sessionId, workdir: args?.workdir, query: args?.query,
        maxMatches: args?.maxMatches, caseSensitive: args?.caseSensitive,
        streamId: s.id, windowId: w.id, generation: ++w.generation, owner: s.owner, searchId: id,
      }, s.signal) as { ok: boolean; code?: string; message?: string };
      if (s !== stream || !sameOwner(s)) return { ok: false, message: 'Search account changed' };
      if (result.code === 'SEARCH_SCOPE_CHANGED' && stream === s) input.reconnect();
      if (result.ok) return { ok: true, searchId: uiId };
      forget(job);
      return result;
    } catch (error) {
      const failure = extractIpcError(error);
      if (failure?.code === 'UNSUPPORTED_CAPABILITY') {
        forget(job);
        return { ok: false, ...failure };
      }
      if (w.job === job) await cancel(job);
      throw error;
    }
  });
  input.ipc.removeHandler(HOST_PROJECT_SEARCH.cancel.desktopChannel);
  input.ipc.handle(HOST_PROJECT_SEARCH.cancel.desktopChannel, async (event, args) => {
    input.assertTrusted(event);
    const job = windows.get(event.sender)?.job;
    if (job && args?.searchId === job.uiId) await cancel(job);
    return { ok: true };
  });
  return {
    update(next?: Stream) {
      if (stream === next) return;
      for (const job of jobs.values()) {
        if (sameOwner(job.stream) && input.trusted(job.target)) {
          job.target.send('maker:search:event', { type: 'error', searchId: job.uiId, message: 'Search connection closed' });
        }
        forget(job);
      }
      stream = next;
    },
    forward(streamId: string, batch: { searchId: string; events: SearchEvent[] }) {
      const job = jobs.get(batch?.searchId);
      if (!job || !stream || job.stream !== stream || stream.id !== streamId || stream.signal.aborted ||
          !sameOwner(stream) || !input.trusted(job.target)) return;
      for (const event of batch.events) {
        if (event.searchId !== job.id) continue;
        job.target.send('maker:search:event', { ...event, searchId: job.uiId });
        if (event.type !== 'match') { forget(job); break; }
      }
    },
  };
}
