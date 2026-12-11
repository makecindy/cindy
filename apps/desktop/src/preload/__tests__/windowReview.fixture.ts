import { fork } from 'node:child_process';
import { once } from 'node:events';
import Database from 'better-sqlite3';
import { findHostIpcEntry, HOST_IPC_MANIFEST_PATH } from '@cindy/maker-shared/host-ipc-registry';
import { startReviewOnDevice } from '../../renderer/lib/startReviewOnDevice';
import { startHostEventBridge } from '../../main/host-delegation';
import { createHostIpcProxy } from '../../main/host-ipc-proxy';
import { mkdir, mkdtemp, open, readFile, realpath, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import type { BrowserWindow, IpcMainInvokeEvent } from 'electron';
import { expect, vi } from 'vitest';
import { markAppContentWindow } from '../../main/windowFocusClassifier';
import { HOST_CLIENT_MODE_ARGUMENT } from '../../shared/windowSlashCommands';

const ipc = vi.hoisted(() => ({ expose: vi.fn(), invoke: vi.fn(), parent: vi.fn(), decision: vi.fn() }));
export { ipc };
export const openedFiles = () => vi.mocked(open);
vi.mock('node:fs/promises', async original => {
  const fs = await original<typeof import('node:fs/promises')>();
  return { ...fs, open: vi.fn(fs.open) };
});
vi.mock('electron', () => ({
  app: { getPreferredSystemLanguages: () => ['zh-CN'] }, BrowserWindow: { fromWebContents: ipc.parent }, dialog: {},
  contextBridge: { exposeInMainWorld: ipc.expose }, webUtils: { getPathForFile: vi.fn() },
  ipcRenderer: { invoke: ipc.invoke, on: vi.fn(), removeListener: vi.fn(), send: vi.fn(), sendSync: () => ({}) },
}));
vi.mock('../../main/reviewer/reviewArtifactConfirmWindow', () => ({ showReviewArtifactConfirmWindow: ipc.decision }));
import { consumeWindowReview, releaseWindowReview, requestWindowReview, windowReviewStart } from '../../main/reviewer/windowReviewStart';

export let root: string;
export async function setupWindow() {
  ipc.decision.mockReset();
  root = await realpath(await mkdtemp(path.join(tmpdir(), 'review-action-')));
  process.argv.push(HOST_CLIENT_MODE_ARGUMENT);
  vi.stubGlobal('MAIN_WINDOW_VITE_DEV_SERVER_URL', 'http://127.0.0.1');
  vi.stubGlobal('MAIN_WINDOW_VITE_NAME', 'main_window');
}
export async function disposeWindow() {
  process.argv.splice(process.argv.lastIndexOf(HOST_CLIENT_MODE_ARGUMENT), 1);
  vi.unstubAllGlobals();
  await rm(root, { recursive: true, force: true });
}
export async function windowFixture(start?: (request: Record<string, unknown>) => unknown) {
  await import('../preload');
  const api = ipc.expose.mock.calls.find(([name]) => name === 'electronAPI')![1].maker;
  const parent = { isDestroyed: () => false } as BrowserWindow;
  const frame = { parent: null, url: 'http://127.0.0.1/index.html' };
  const event = { senderFrame: frame, sender: { mainFrame: frame } } as unknown as IpcMainInvokeEvent;
  markAppContentWindow(parent);
  ipc.parent.mockImplementation(sender => sender === event.sender ? parent : null);
  const abort = new AbortController(), doc = { id: crypto.randomUUID(), signal: abort.signal };
  const owner = { dataOwnerId: 'A', ownerGeneration: 7 };
  const peer = { id: 'peer' };
  const actions: Record<string, unknown>[] = [];
  const file = path.join(root, 'finding.txt'), dir = path.join(root, 'work');
  await mkdir(dir);
  await writeFile(file, 'synthetic review material');
  const call = async (r: Record<string, unknown>) => {
    actions.push(r);
    if (r.step === 'describe') return { workingDir: dir, databaseId: 'db', sourceStamp: start ? 'source-live' : null };
    if (r.step === 'resolve') return { absPath: file, managed: false };
    if (start) return start(r);
    throw new Error('Unexpected material transfer');
  };
  ipc.invoke.mockImplementation((_channel, value) => windowReviewStart(event, doc, () => owner, value, call, () => peer.id));
  const click = () => api.captureReviewAction('source', owner.dataOwnerId, owner.ownerGeneration);
  const request = (reviewActionId: string) => ({ reviewActionId, sourceSessionId: 'source',
    attachments: [{ id:'file', name:'finding.txt', ext:'.txt', size:25, mimeType:'text/plain', category:'text' as const, path:file }] });
  const send = (id: string) => api.startReview(request(id));
  return { api, click, send, request, actions, owner, peer, abort, parent, doc, event };
}

export async function checkWindowDelivery(click: (f: Awaited<ReturnType<typeof windowFixture>>, submit: (id:string) => Promise<void>) => Promise<void>, onCard: (card: { content: string; agentMeta: { reviewRun: Record<string, unknown> } }) => void, loseFirstObservation = false, focus?: 'only' | 'attachment') {
  const f = await windowFixture();
  ipc.decision.mockReset().mockResolvedValue(true);
  const cwd = path.resolve('../host');
  const child = fork(path.join(cwd, 'src/test-support/private-review-process.ts'), [root, 'window', 'source', 'op', 'none'], {
    cwd, execArgv: ['--import','./src/loaders/test-region.mjs','--import','tsx','--import','./src/loaders/register-raw.mjs'],
  });
  let closeStream: (() => void) | undefined;
  try {
    const [ready] = await once(child, 'message');
    expect(ready, JSON.stringify(ready)).toHaveProperty('ready', true);
    Object.assign(f.owner, ready.owner);
    child.on('message', async ({request, nonce}: {request: Record<string,string>; nonce: string}) => {
      if (!request) return;
      try {
        const {method, ticket, operation, child: id, payload} = request;
        const value = method === 'review.consume' ? consumeWindowReview(ticket,operation,id) :
          method === 'review.release' ? releaseWindowReview(ticket,operation,id) :
          await requestWindowReview(ticket,operation,id,method,payload);
        if (method === 'review.consume' && value === 'consumed') expect(consumeWindowReview(ticket,operation,id)).toBe('unknown');
        child.send({ nonce, value });
      } catch (error) { child.send({ nonce, error:String(error) }); }
    });
    const api = ipc.expose.mock.calls.find(([name]) => name === 'electronAPI')![1];
    let latestDelivery: unknown;
    const unsubscribe = api.localDb.messages.onCreated(({message}: {message: Parameters<typeof onCard>[0]}) => {
      if (message.agentMeta?.reviewRun) { latestDelivery = message.agentMeta.reviewRun.delivery; onCard(message); }
    });
    const channel = vi.mocked((await import('electron')).ipcRenderer.on).mock.calls.find(([name]) => name === 'local-db:messages:created')![1];
    const stop = startHostEventBridge({...ready,baseUrl:'http://127.0.0.1:'+ready.port,owner:()=>f.owner,broadcast() {},
      onMessageCreated(event) { channel({} as Electron.IpcRendererEvent,event,f.owner); }});
    closeStream = () => { stop(); unsubscribe(); };
    let negotiations = 0, drop = true;
    const proxy = createHostIpcProxy({ ...ready, baseUrl:'http://127.0.0.1:' + ready.port, readOwner: () => ({...f.owner,canEnterApp:true}), applyAuthState() {},
      async fetch(url, init) {
        if (String(url).endsWith(HOST_IPC_MANIFEST_PATH)) negotiations++;
        const headers = new Headers(init?.headers);
        headers.set('connection', 'close');
        const response = await fetch(url, { ...init, headers });
        if (drop && JSON.parse(String(init?.body ?? 'null'))?.args?.[0]?.step === 'start') {
          expect((await response.json()).ok).toBe(true); drop = false; throw new TypeError('accepted reply lost');
        }
        return response;
      } });
    ipc.invoke.mockImplementation((_channel,value) => windowReviewStart(f.event,f.doc,() => f.owner,value,async r => {
      f.actions.push(r);
      const result = await proxy.invoke(findHostIpcEntry('maker:review:start')!,[{...r,peer:'peer'}],f.doc);
      if (loseFirstObservation && r.step === 'observe' && f.actions.filter(x => x.step === 'observe').length === 1) throw Object.assign(new Error('observe disconnected'), {code:'CONNECTION_FAILED'});
      return result;
    }, () => 'peer'));
    await click(f, async id => {
      const send = (key: string) => loseFirstObservation ? f.send(key) : startReviewOnDevice({ ...f.request(key),
        ...(focus ? { focus: path.join(root, 'finding.txt') } : {}),
        ...(focus === 'only' ? { attachments: [] } : {}) }, null);
      try { await send(id); expect(loseFirstObservation).toBe(false); }
      catch (error) { await send(f.click()); if (!loseFirstObservation) throw error; }
    });
    expect(negotiations).toBe(loseFirstObservation ? 3 : 2);

    const db = new Database(ready.file,{readonly:true});
    try {
      const cards = db.prepare("select agent_meta from messages where session_id='source' and json_type(agent_meta,'$.reviewRun')='object'");
      await expect.poll(() => cards.all().map(r => JSON.parse((r as {agent_meta:string}).agent_meta).reviewRun), {timeout:15000})
        .toEqual([expect.objectContaining({status:'completed',delivery:'delivered'})]);
      expect(db.prepare("select count(*) from sessions where source='review'").pluck().get()).toBe(1);
      const wire = (await readFile(path.join(root,'work','wire.jsonl'),'utf8')).trim().split('\n').map(line => JSON.parse(line));
      expect(wire.map(r => r.threadId)).toEqual(['reviewer-thread','48e00000-0000-4000-8000-000000000001']);
      expect(JSON.stringify(wire[1].input)).toContain('Synthetic finding');
      const history = (await readFile(path.join(root,'work','source-history'),'utf8')).trim().split('\n').map(line => JSON.parse(line));
      expect(history.filter(item => item.threadId === wire[1].threadId).map(item => item.input)).toEqual([wire[1].input]);
      await expect.poll(() => latestDelivery, {timeout:15000}).toBe('delivered');
      expect(f.actions.filter(r => r.step === 'observe')).toHaveLength(loseFirstObservation ? 2 : 1);
      for (const step of ['start', 'manifest']) expect(f.actions.filter(r => r.step === step)).toHaveLength(1);
      expect(f.actions.filter(r => r.step === 'chunk')).toHaveLength(focus === 'only' ? 0 : 1);
      expect(ipc.decision).toHaveBeenCalledOnce();
      expect(ipc.decision.mock.calls[0][0]).toBe(f.parent);
    } finally { db.close(); }
  } finally { closeStream?.(); if (child.connected) child.disconnect(); if (child.exitCode === null) await once(child,'exit'); }
}
