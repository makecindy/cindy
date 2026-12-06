/**
 * 生产入口：AgentNetWorkerSocket.open + worker 请求 Main 建立网络 ws（ws-open）。
 * Bug：#10270 —— 系统唤醒重连丢弃这条加密连接时，异步工厂才返回的 ws 仍处于 CONNECTING，
 * 未挂 error 监听就被 terminate()，ws 下一 tick 派发的 error 变成 Main 的 uncaughtException。
 * 现有覆盖缺口：socket.integration.test.ts 的工厂是同步的，从不在建连途中关闭。
 * 最小失败输入：worker 发出 ws-open → 工厂未返回时 terminate() → 工厂返回 CONNECTING ws。
 * tier：unit，内联最小 worker 与本机回环 TCP（只接受连接不回握手，保证停在 CONNECTING）。
 *
 * 中继连接保活（同一生产入口，ws 由 Main 建立后开始 ping）：
 * Bug：2026-11-13 一台 Mac 到 Agent-Net 中继的连接「能收不能发」，device-link 心跳在 worker 内
 * 就地应答、从不经过中继，察觉不到；对端互判离线 9 / 15 分钟，重连后 1 秒内恢复。
 * 可观察结果：中继不回 pong 时 Main 断开这条 ws（中继侧看到关闭，交由 worker 既有重连）并记一条
 * 警告；中继正常回 pong 时，超过超时时长也不断开。
 * 现有覆盖缺口：此前 Main 侧没有任何中继连接活性判断，相邻用例只覆盖建连途中关闭。
 * 最小失败输入：本机中继 autoPong=false，连接打开后保持沉默超过 timeoutMs。
 * tier：unit，本机回环真实 WebSocket，间隔压到毫秒级（整文件约 1 秒内）。
 *
 * 中继发送排队上限（同一生产入口，worker 经 ws-send 让 Main 写数据报）：
 * Bug：2026-11-13 17:23–17:35 一台对端的中继路径变慢，TCP 连接只排队不丢包，确认等到 156 秒，
 * 传输核心的重发又排在原数据后面，结果和请求迟到几分钟才送达、执行。
 * 可观察结果：中继停止读取、最早一笔写入等待超过上限后，之后的数据报不再写进连接（中继恢复读取后
 * 收不到），并记一条警告；队列重新流动后恢复写入；停顿前正常写入的数据报一个不少。
 * 现有覆盖缺口：此前只有 1 MiB 字节上限，慢连接上在到达它之前已经排了几分钟。
 * 最小失败输入：传输挂起一笔写入及其完成回调（仍远低于 1 MiB），推进单调钟超过上限后再发几个数据报。
 * CI 回归：#14361 的 macOS native CI 中，暂停接收端后 bufferedAmount 短暂大于零，并不保证
 * 80ms 后最老写仍未完成；系统缓冲可能已经接走它。这里控制传输写完成边界，不依赖 TCP 缓冲大小。
 * tier：unit，真实 WorkerSocket 与内联 worker，内存传输仅控制写入/完成，不替换生产队列。
 *
 * 中转连接状态（同一生产入口，Desktop 据此在设置页说明「连不上中转」）：中转连接打开时报连着并马上测一次往返（远程连接页显示），
 * 中转断开后报断开并发一次事件。
 * Bug：2026-11-17 审查，中转断了连接本身还开着，设置页一直显示已连接。最小失败输入：连上后中转关掉这条连接。
 *
 * 换网后的探测（同一生产入口，Desktop 的网络监听调 networkChanged）：
 * Bug：2026-11-17 审查，换网的通知到不了 Agent-Net（Device Link 的探测在那条连接里由本机回答），中转连接要等 45 秒的保活才换。
 * 可观察结果：换网后中转在探测时限内不回 pong，Main 断开这条 ws 并记一条警告；常规保活此时还远没到。
 * 最小失败输入：中转 autoPong=false、常规保活设成很长，连接打开后换网一次。
 *
 * 经中转的数据报走 UDP 还是 WebSocket（同一生产入口，worker 的状态快照带上它，Desktop 远程连接页写在中转点上）：
 * Bug：2026-11-18 用户反馈，拓扑看不出中转走的是 Agent-Net 的 UDP、WS 还是 Device Link，延迟一直是 WebSocket 心跳的。
 * 可观察结果：`relayRoute()` 给出走法和那条路的往返（UDP 用 worker 报的、WebSocket 用心跳的），切换时发 `relay-route`
 * 并记一行日志，往返刷新不算切换，中转断开后为 null。现有覆盖缺口：此前 Main 只有心跳往返。
 * 最小失败输入：worker 先后报 UDP（两次不同往返）、WebSocket，再关掉中转。
 *
 * 对端走直连还是中转（同一生产入口，worker 的 `path` 消息与状态快照，日志是排查线上连接的唯一记录）：
 * Bug：2026-11-21 一份对比报告据日志写「电脑之间都经中转」，实际 8 台里 6 台直连：连接都是先经中转建立再换到直连，
 * 而日志只在建立和断开时记路径。可观察结果：快照里已连上的对端换了路径时记一行「moved from … to …」，来回跳动时
 * 在间隔内只记一次、间隔过后记下最后停在哪条路，并写明快照看到了几次切换（2026-12-03：现场日志里相邻两行相隔 30 秒，
 * 仅凭时间戳无法判断其中有几次往返）；建立与断开各记一行，没连上过的对端不记。
 * 现有覆盖缺口：路径日志此前没有测试。最小失败输入：对端经中转连上，快照先后报直连、中转、直连，再断开。
 */
import { afterEach, expect, it, vi } from 'vitest';
import { EventEmitter, once } from 'node:events';
import net from 'node:net';
import WebSocket, { WebSocketServer } from 'ws';
import type { AgentNetClient } from '@cindy/agent-net-relay/client';
import type { Delegation } from '@cindy/agent-net-protocol';
import { AgentNetWorkerSocket } from '../workerSocket.js';

const fakeWorker = new URL('data:text/javascript,' + encodeURIComponent(`
import { parentPort } from 'node:worker_threads';
parentPort.on('message', (m) => {
  if (m.type !== 'init') return;
  parentPort.postMessage({ type: 'ready' });
  parentPort.postMessage({ type: 'ws-open', id: 1, url: m.client.base.replace(/^http/, 'ws') + '/ws', headers: {} });
});
`));

const cleanup: Array<() => void> = [];
afterEach(() => { for (const dispose of cleanup.splice(0).reverse()) dispose(); });

it('discards a still-CONNECTING network socket without an uncaught error when closed mid-open (#10270)', async () => {
  const held: net.Socket[] = [];
  const server = net.createServer((socket) => { held.push(socket); });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  cleanup.push(() => { for (const socket of held) socket.destroy(); server.close(); });
  const base = `http://127.0.0.1:${(server.address() as net.AddressInfo).port}`;

  let release!: (ws: WebSocket) => void;
  let opened!: Promise<AgentNetWorkerSocket>;
  const requested = new Promise<void>((resolve) => {
    const client = {
      base, path: (value: string) => value, delegation: undefined, rootPublicKey: 'root',
      identity: { deviceId: 'unit-device' }, certificate: { subject: 'unit-user' },
      transport: {
        ownerPinnedHttp: false,
        createWebSocket: () => { resolve(); return new Promise<WebSocket>((done) => { release = done; }); },
      },
    } as unknown as AgentNetClient;
    opened = AgentNetWorkerSocket.open({ workerFile: fakeWorker, client } as Parameters<typeof AgentNetWorkerSocket.open>[0]);
  });
  const socket = await opened;
  await requested;

  socket.terminate();
  const ws = new WebSocket(base.replace(/^http/, 'ws') + '/ws');
  cleanup.push(() => ws.terminate());
  release(ws);

  // Only a 'close' listener: events.once() would add an 'error' listener and mask the bug.
  await new Promise<void>((resolve) => { ws.on('close', () => resolve()); });
  expect(ws.readyState).toBe(WebSocket.CLOSED);
});

async function openAgainstRelay(options: { autoPong: boolean; keepalive?: { intervalMs: number; timeoutMs: number }; networkChangeProbeMs?: number; relayStuckMs?: number; workerFile?: URL;
  grant?: Pick<Delegation, 'id' | 'expiresAt'>; onRelayClosed?: Parameters<typeof AgentNetWorkerSocket.open>[0]['onRelayClosed'] }) {
  const relay = new WebSocketServer({ host: '127.0.0.1', port: 0, autoPong: options.autoPong });
  await once(relay, 'listening');
  const accepted = once(relay, 'connection') as Promise<[WebSocket]>;
  const base = `http://127.0.0.1:${(relay.address() as net.AddressInfo).port}`;
  const client = {
    base, path: (value: string) => value, delegation: options.grant, rootPublicKey: 'root',
    identity: { deviceId: 'unit-device' }, certificate: { subject: 'unit-user' },
    transport: { ownerPinnedHttp: false, createWebSocket: (url: string, opts: WebSocket.ClientOptions) => new WebSocket(url, opts) },
  } as unknown as AgentNetClient;
  const warnings: string[] = [];
  const infos: string[] = [];
  const socket = await AgentNetWorkerSocket.open({
    workerFile: options.workerFile ?? fakeWorker, client, userId: 'unit-user', onRelayClosed: options.onRelayClosed,
    log: { info: (line: string) => { infos.push(line); }, warn: (line: string) => { warnings.push(line); } },
    uplinkKeepalive: options.keepalive ?? { intervalMs: 10, timeoutMs: 50 },
    ...(options.networkChangeProbeMs ? { networkChangeProbeMs: options.networkChangeProbeMs } : {}),
    ...(options.relayStuckMs ? { relayStuckMs: options.relayStuckMs } : {}),
  } as Parameters<typeof AgentNetWorkerSocket.open>[0]);
  cleanup.push(() => { socket.terminate(); for (const peer of relay.clients) peer.terminate(); relay.close(); });
  const [server] = await accepted;
  return { server, warnings, infos, socket, relay, client };
}

// Unit, real Main websocket close: a 4410 previously lost its server reason before
// sharing diagnostics saw it. One known reason and one private input cover that gap.
it.each(['access unavailable', 'PRIVATE_TOKEN user@example.test'])('reports only a fixed relay close category (%s)', async reason => {
  const { server, infos, socket } = await openAgainstRelay({ autoPong: true, keepalive: { intervalMs: 10_000, timeoutMs: 10_000 } });
  const closed = once(socket, 'relay-closed');
  server.close(4410, reason);
  const category = reason === 'access unavailable' ? reason : 'other';
  expect(await closed).toEqual([4410, category]);
  expect(infos).toContain(`agent-net relay connection closed code=4410 reason=${category}`);
  expect(JSON.stringify(infos)).not.toContain('PRIVATE_TOKEN');
});

// Unit, real network close while open() is pending: late listeners miss this
// initial rejection. The construction-time callback must precede the rejection.
it('reports an initial relay refusal through the callback before the worker becomes ready', async () => {
  const relay = new WebSocketServer({ host: '127.0.0.1', port: 0 });
  cleanup.push(() => { for (const peer of relay.clients) peer.terminate(); relay.close(); });
  await once(relay, 'listening');
  relay.once('connection', server => server.close(4410, 'access unavailable'));
  const base = `http://127.0.0.1:${(relay.address() as net.AddressInfo).port}`;
  const client = { base, path: (value: string) => value, identity: { deviceId: 'unit-device' }, transport: {
    createWebSocket: (url: string, options: WebSocket.ClientOptions) => new WebSocket(url, options),
  } } as unknown as AgentNetClient;
  const workerFile = new URL('data:text/javascript,' + encodeURIComponent(`
import { parentPort } from 'node:worker_threads';
parentPort.on('message', message => {
  if (message.type === 'init') parentPort.postMessage({ type: 'ws-open', id: 1, url: message.client.base.replace(/^http/, 'ws') + '/ws', headers: {} });
  if (message.type === 'ws-event' && message.event === 'close') parentPort.postMessage({ type: 'failed', code: 'AGENT_NET_CLOSED_' + message.value });
});
`));
  const onRelayClosed = vi.fn();
  const opened = AgentNetWorkerSocket.open({ workerFile, client, userId: 'unit-user', onRelayClosed });
  await expect(opened).rejects.toThrow('AGENT_NET_CLOSED_4410');
  expect(onRelayClosed).toHaveBeenCalledExactlyOnceWith(4410, 'access unavailable', undefined, undefined);
});

// Worker/Main protocol, unit: a hello timeout reaches open() through `failed`,
// without a relay close. Previous tests only covered server-initiated rejection.
it.each(['AGENT_NET_HANDSHAKE_TIMEOUT', 'AGENT_NET_UPGRADE_401', 'AGENT_NET_UPGRADE_503'])(
  'preserves the worker open failure without a relay close (%s)', async code => {
  const workerFile = new URL('data:text/javascript,' + encodeURIComponent(`
import { parentPort } from 'node:worker_threads';
parentPort.once('message', () => parentPort.postMessage({ type: 'failed', code: ${JSON.stringify(code)} }));
`));
  const client = { identity: { deviceId: 'unit-device' }, transport: {} } as unknown as AgentNetClient;
  const onRelayClosed = vi.fn();
  await expect(AgentNetWorkerSocket.open({ workerFile, client, userId: 'unit-user', onRelayClosed })).rejects.toThrow(code);
  expect(onRelayClosed).not.toHaveBeenCalled();
});

// Unit, real Main replaceClient + WebSockets: worker-requested old closes must
// be silent. A candidate refusal uses its creation snapshot even after Main's
// renewal deadline, when neither this.client nor the pending Map can identify it.
it.each([false, true])('keeps local renewal closes out and correlates candidate refusals (after timeout=%s)', async late => {
  const old = { id: 'same-grant', expiresAt: 1000 }, next = { ...old, expiresAt: 2000 };
  const onRelayClosed = vi.fn();
  const workerFile = new URL('data:text/javascript,' + encodeURIComponent(`
import { parentPort } from 'node:worker_threads';
let initial, renewal;
const open = (id, value) => parentPort.postMessage({ type: 'ws-open', id, url: value.base.replace(/^http/, 'ws') + '/ws', headers: {}, grant: value.delegation });
parentPort.on('message', message => {
  if (message.type === 'init') { initial = message.client; parentPort.postMessage({ type: 'ready' }); open(1, initial); }
  if (message.type === 'renew') { renewal = message; parentPort.postMessage({ type: 'ws-close', id: 1 }); if (!${late}) open(2, renewal.client); }
  if (message.type === 'network-changed' && ${late} && renewal) open(2, renewal.client);
  if (message.type === 'ws-event' && message.id === 2 && message.event === 'close') parentPort.postMessage({ type: 'renewed', id: renewal.id, code: 'AGENT_NET_CLOSED_' + message.value });
});
`));
  const f = await openAgainstRelay({ autoPong: true, workerFile, grant: old, onRelayClosed,
    keepalive: { intervalMs: 60_000, timeoutMs: 60_000 } });
  try {
    if (late) vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    const oldClosed = once(f.server, 'close'), connected = once(f.relay, 'connection');
    const renewal = f.socket.replaceClient({ ...f.client, delegation: next } as unknown as AgentNetClient);
    const rejected = expect(renewal).rejects.toThrow(late ? 'AGENT_NET_RENEW_TIMEOUT' : 'AGENT_NET_CLOSED_4410');
    await oldClosed;
    expect(onRelayClosed).not.toHaveBeenCalled();
    if (late) { await vi.advanceTimersByTimeAsync(15_000); await rejected; f.socket.networkChanged(); }
    const [candidate] = await connected as [WebSocket];
    const closed = once(f.socket, 'relay-closed');
    candidate.close(4410, 'access unavailable');
    await closed;
    if (!late) await rejected;
    expect(onRelayClosed).toHaveBeenCalledExactlyOnceWith(4410, 'access unavailable', undefined, next);
    expect(f.infos.filter(line => line.includes('connection closed'))).toEqual(['agent-net relay connection closed code=4410 reason=access unavailable']);
  } finally { vi.useRealTimers(); }
});

it('drops a relay connection whose pings are never answered, so the worker reconnects it (2026-11-13)', async () => {
  const { server, warnings } = await openAgainstRelay({ autoPong: false });
  await new Promise<void>((resolve) => { server.on('close', () => resolve()); });
  expect(warnings).toEqual([expect.stringMatching(/^agent-net relay connection is not answering \(no pong for \d+ms, \d+ bytes waiting to be sent\); reconnecting$/)]);
});

/**
 * 测试价值
 * - 生产入口与可观察结果：`AgentNetWorkerSocket.open` 接收 worker 的 relay-closed 消息，只有本端拒绝原因才写入桌面诊断日志。
 * - Bug／规则依据：关闭原因拆分后，workerSocket 必须使用 `localReason`，不能把 relay 的说明误报成本端主动结束。
 * - 现有覆盖缺口：已有中转保活用例只验证连接断开和重连，没有覆盖两个关闭原因跨 worker 边界同时存在的情况。
 * - 最小失败输入：先发送仅含 `serverReason` 的 1008 关闭，再发送带 `localReason` 的 1008 关闭。
 * - tier：unit，内联最小 worker，不启网络。
 */
it('logs only a local relay close reason received from the worker', async () => {
  const workerFile = new URL('data:text/javascript,' + encodeURIComponent(`
import { parentPort } from 'node:worker_threads';
parentPort.on('message', (message) => {
  if (message.type !== 'init') return;
  parentPort.postMessage({ type: 'ready' });
  setImmediate(() => {
    parentPort.postMessage({ type: 'relay-closed', code: 1008, serverReason: 'LOCAL_REFUSED_FRAME' });
    parentPort.postMessage({ type: 'relay-closed', code: 1008, serverReason: 'invalid control', localReason: 'LOCAL_REFUSED_FRAME' });
  });
});
`));
  const warnings: string[] = [];
  const client = { identity: { deviceId: 'unit-device' }, transport: {} } as unknown as AgentNetClient;
  const socket = await AgentNetWorkerSocket.open({ workerFile, client, userId: 'unit-user',
    log: { info: () => undefined, warn: (line) => { warnings.push(line); } } });
  cleanup.push(() => socket.terminate());
  await vi.waitFor(() => expect(warnings).toEqual([
    'agent-net relay connection was ended by this device (LOCAL_REFUSED_FRAME); reconnecting',
  ]));
});

/**
 * 测试价值
 * - 生产入口与可观察结果：`AgentNetWorkerSocket.open` 之后中转连接断了，worker 却一直不再请求连接（它的重连卡住了）：
 *   Main 在 `relayStuckMs` 后让 worker 从头重连（`relay-restart`），中转看到新连接，日志记一条警告。
 * - Bug 依据：2026-11-25 一台 Mac 的中转连接 04:26 断开后 worker 再没请求过连接，只经中转能到的设备离线 4.5 小时，
 *   重启 App 才恢复。那条原因已在 worker 里修掉（socket.integration.test.ts「reconnects its relay after ending …」），这里是
 *   Main 侧的兜底：以后再有让 worker 停止重连的原因，也不必重启。
 * - 现有覆盖缺口：此前 Main 只管已打开的中转连接是否活着（保活、换网探测），连接断开以后完全交给 worker。
 * - 最小失败输入：中转关掉唯一的连接，worker 不再发 `ws-open`。
 * - tier：unit，内联最小 worker 与本机回环真实 WebSocket，时限压到 100 毫秒。
 */
it('tells a worker whose relay reconnect is stuck to start over (2026-11-25)', async () => {
  const stuckWorker = new URL('data:text/javascript,' + encodeURIComponent(`
import { parentPort } from 'node:worker_threads';
let url, id = 0;
parentPort.on('message', (m) => {
  if (m.type === 'init') { url = m.client.base.replace(/^http/, 'ws') + '/ws'; parentPort.postMessage({ type: 'ready' }); }
  if (m.type === 'init' || m.type === 'relay-restart') parentPort.postMessage({ type: 'ws-open', id: ++id, url, headers: {} });
});
`));
  const { server, socket, warnings, relay } = await openAgainstRelay({ autoPong: true, keepalive: { intervalMs: 60_000, timeoutMs: 120_000 },
    relayStuckMs: 100, workerFile: stuckWorker });
  await vi.waitFor(() => expect(socket.relayConnected()).toBe(true));
  // An open relay connection is never restarted, however long it stays open.
  // real-wait: only time past relayStuckMs (100 ms) on a real open connection shows the watchdog stays quiet; Main's timers run in real time here.
  await new Promise(resolve => setTimeout(resolve, 250));
  expect(warnings).toEqual([]);
  const reconnected = once(relay, 'connection');
  const droppedAt = performance.now();
  server.close();
  await reconnected;
  // The worker gets the whole period from the drop, however long ago it last connected (here 250 ms, more than the period).
  expect(performance.now() - droppedAt).toBeGreaterThanOrEqual(100);
  await vi.waitFor(() => expect(socket.relayConnected()).toBe(true));
  expect(warnings).toEqual([expect.stringMatching(/^agent-net relay connection is down and no reconnect was attempted for \d+s; restarting it$/)]);
});

it('reports whether its relay connection is open, and when that changes', async () => {
  const { server, socket } = await openAgainstRelay({ autoPong: true, networkChangeProbeMs: 50, keepalive: { intervalMs: 60_000, timeoutMs: 120_000 } });
  await vi.waitFor(() => expect(socket.relayConnected()).toBe(true));
  // 中转的往返时间（远程连接页显示）：连上就先测一次，不等第一次保活。
  await vi.waitFor(() => expect(socket.relayRttMs()).toEqual(expect.any(Number)));
  // A single stalled peer must not disconnect an answering relay.
  const ping = once(server, 'ping');
  socket.relayStalled();
  await ping;
  await new Promise(resolve => setTimeout(resolve, 75));
  expect(socket.relayConnected()).toBe(true);
  const changes: boolean[] = [];
  socket.on('relay', (up: boolean) => { changes.push(up); });
  server.close();
  await vi.waitFor(() => expect(changes).toEqual([false]));
  expect(socket.relayConnected()).toBe(false);
  expect(socket.relayRttMs()).toBeNull();
});

/** Like fakeWorker, and reports how relayed datagrams travel (the real worker does it in each status snapshot) when told to. */
const relayRouteWorker = new URL('data:text/javascript,' + encodeURIComponent(`
import { parentPort } from 'node:worker_threads';
parentPort.on('message', (m) => {
  if (m.type === 'init') {
    parentPort.postMessage({ type: 'ready' });
    parentPort.postMessage({ type: 'ws-open', id: 1, url: m.client.base.replace(/^http/, 'ws') + '/ws', headers: {} });
  }
  if (m.type === 'frame') {
    parentPort.postMessage({ type: 'ack', bytes: m.bytes });
    parentPort.postMessage({ type: 'status', queued: 0, known: [], peers: [], relayRoute: JSON.parse(m.frame) });
  }
});
`));

it('reports whether relayed datagrams go over the relay UDP port or the WebSocket, with that path\'s round trip (2026-11-18)', async () => {
  const { server, socket, infos } = await openAgainstRelay({ autoPong: true, keepalive: { intervalMs: 60_000, timeoutMs: 120_000 }, workerFile: relayRouteWorker });
  // 还没走 UDP：WebSocket，往返是心跳的。
  await vi.waitFor(() => expect(socket.relayRoute()).toEqual({ via: 'websocket', rttMs: expect.any(Number) }));
  const changes: string[] = [];
  socket.on('relay-route', (via: string) => { changes.push(via); });
  socket.send(JSON.stringify({ via: 'udp', rttMs: 7 }));
  await vi.waitFor(() => expect(socket.relayRoute()).toEqual({ via: 'udp', rttMs: 7 }));
  // 往返刷新不算切换。
  socket.send(JSON.stringify({ via: 'udp', rttMs: 9 }));
  await vi.waitFor(() => expect(socket.relayRoute()).toEqual({ via: 'udp', rttMs: 9 }));
  // UDP 不通、退回 WebSocket：往返换回心跳的，不留 UDP 的旧值。
  socket.send(JSON.stringify({ via: 'websocket', rttMs: null }));
  await vi.waitFor(() => expect(socket.relayRoute()?.via).toBe('websocket'));
  expect(socket.relayRoute()!.rttMs).toBe(socket.relayRttMs());
  expect(changes).toEqual(['udp', 'websocket']);
  expect(infos.filter((line) => line.startsWith('agent-net relayed datagrams'))).toEqual([
    'agent-net relayed datagrams now go over the relay UDP port',
    'agent-net relayed datagrams now go over the relay WebSocket',
  ]);
  // 中转连接断了：没有经中转的路可说。
  server.close();
  await vi.waitFor(() => expect(socket.relayRoute()).toBeNull());
});

// PR #11236: the cached directory can show the peer offline during a LAN dial.
// Unit, real WorkerSocket: one cached same-account device, one pending dial,
// no routable path. Existing live-relay tests only exercise available peers.
// Keep the worker alive until cleanup: a once-only listener can let it exit
// after ready and clear the route before the Windows CI assertion runs.
it('reports a LAN handshake while the cached directory marks the peer offline', async () => {
  // The handshake is still in progress: keep this worker alive until cleanup.
  // A once listener let it exit just after ready, racing the route assertion.
  const workerFile = new URL('data:text/javascript,' + encodeURIComponent(`
import { parentPort } from 'node:worker_threads';
parentPort.on('message', (message) => {
  if (message.type !== 'init') return;
  const deviceId = 'lan-peer';
  parentPort.postMessage({ type: 'directory', directory: [{ certificate: { deviceId } }], cached: true });
  parentPort.postMessage({ type: 'status', queued: 0, known: [deviceId],
    peers: [[deviceId, { available: false, path: null, rttMs: null, dialing: true }]] });
  parentPort.postMessage({ type: 'ready' });
});
`));
  const client = { identity: { deviceId: 'unit-device' }, transport: {} } as unknown as AgentNetClient;
  const socket = await AgentNetWorkerSocket.open({ workerFile, client, userId: 'unit-user' });
  cleanup.push(() => socket.terminate());
  expect(socket.peerRoutes()).toEqual([{ deviceId: 'lan-peer', path: 'connecting', rttMs: null }]);
});

// 2026-11-27: the topology writes the peer's own relay leg on its relayed line (the peer says it on the control stream,
// pathRouter.ts `relayVia`). It reaches the Desktop only through the worker's status and `peerRoutes`, and the page refreshes
// on `peer-routes-changed`; the field is optional, so dropping it here would type-check and silently show nothing.
// Unit, real WorkerSocket with an inline worker. Minimal input: one relayed peer, first without, then with `peerRelayVia: 'udp'`.
it('passes the peer relay leg from the worker status to peerRoutes and announces the change', async () => {
  const workerFile = new URL('data:text/javascript,' + encodeURIComponent(`
import { parentPort } from 'node:worker_threads';
const deviceId = 'relayed-peer';
const status = (extra) => parentPort.postMessage({ type: 'status', queued: 0, known: [deviceId],
  peers: [[deviceId, { available: true, path: 'relay', rttMs: 220, dialing: false, ...extra }]] });
parentPort.on('message', (message) => {
  if (message.type === 'frame') { status(JSON.parse(message.frame)); return; }
  if (message.type !== 'init') return;
  parentPort.postMessage({ type: 'directory', directory: [{ certificate: { deviceId } }], cached: true });
  status({});
  parentPort.postMessage({ type: 'ready' });
});
`));
  const client = { identity: { deviceId: 'unit-device' }, transport: {} } as unknown as AgentNetClient;
  const socket = await AgentNetWorkerSocket.open({ workerFile, client, userId: 'unit-user' });
  cleanup.push(() => socket.terminate());
  let changed = 0;
  socket.on('peer-routes-changed', () => { changed++; });
  expect(socket.peerRoutes()).toEqual([{ deviceId: 'relayed-peer', path: 'relay', rttMs: 220 }]);
  socket.send(JSON.stringify({ peerRelayVia: 'udp' }));
  await vi.waitFor(() => expect(socket.peerRoutes()).toEqual([{ deviceId: 'relayed-peer', path: 'relay', rttMs: 220, peerRelayVia: 'udp' }]));
  expect(changed).toBe(1);
});

it.each(['networkChanged', 'relayStalled'] as const)('probes a silent relay after %s before the keepalive would', async trigger => {
  const { server, warnings, socket } = await openAgainstRelay({ autoPong: false, keepalive: { intervalMs: 60_000, timeoutMs: 120_000 }, networkChangeProbeMs: 30 });
  const closed = new Promise<void>((resolve) => { server.on('close', () => resolve()); });
  await new Promise<void>((resolve) => { setTimeout(resolve, 20); });
  socket[trigger]();
  socket[trigger]();
  await closed;
  expect(warnings).toEqual([expect.stringContaining('relay connection did not answer')]);
});

/** Turns each application frame `{ tag, count, size }` into that many relay datagrams; byte 0 is the tag. */
const datagramWorker = new URL('data:text/javascript,' + encodeURIComponent(`
import { parentPort } from 'node:worker_threads';
parentPort.on('message', (m) => {
  if (m.type === 'init') {
    parentPort.postMessage({ type: 'ready' });
    parentPort.postMessage({ type: 'ws-open', id: 1, url: m.client.base.replace(/^http/, 'ws') + '/ws', headers: {} });
  }
  if (m.type === 'frame') {
    const { tag, count, size } = JSON.parse(m.frame);
    for (let i = 0; i < count; i++) { const data = new Uint8Array(size); data[0] = tag; parentPort.postMessage({ type: 'ws-send', id: 1, data }); }
    parentPort.postMessage({ type: 'ack', bytes: m.bytes });
  }
});
`));

const tick = () => new Promise<void>((resolve) => { setImmediate(resolve); });

it('stops queueing datagrams behind a relay connection that no longer moves, and resumes once it does (2026-11-13)', async () => {
  const tags = new Map<number, number>();
  const pending: Array<() => void> = [];
  let paused = false;
  const uplink = Object.assign(new EventEmitter(), {
    readyState: WebSocket.OPEN as number,
    bufferedAmount: 0,
    send(data: Uint8Array, _options: unknown, done: () => void) {
      const packet = Buffer.from(data);
      this.bufferedAmount += packet.length;
      const flush = () => {
        this.bufferedAmount -= packet.length;
        tags.set(packet[0], (tags.get(packet[0]) ?? 0) + 1);
        done();
      };
      if (paused) pending.push(flush); else flush();
    },
    terminate() { this.readyState = WebSocket.CLOSED; uplink.emit('close', 1006); },
  });
  const connected = once(uplink, 'open');
  const client = {
    base: 'http://relay.invalid', path: (value: string) => value, delegation: undefined, rootPublicKey: 'root',
    identity: { deviceId: 'unit-device' }, certificate: { subject: 'unit-user' },
    transport: { ownerPinnedHttp: false, createWebSocket: () => { setImmediate(() => uplink.emit('open')); return uplink; } },
  } as unknown as AgentNetClient;
  const warnings: string[] = [];
  const infos: string[] = [];
  const socket = await AgentNetWorkerSocket.open({
    workerFile: datagramWorker, client, userId: 'unit-user', uplinkMaxQueueDelayMs: 30,
    uplinkKeepalive: { intervalMs: 60_000, timeoutMs: 120_000 },
    log: { info: (line: string) => { infos.push(line); }, warn: (line: string) => { warnings.push(line); } },
  } as Parameters<typeof AgentNetWorkerSocket.open>[0]);
  cleanup.push(() => socket.terminate());
  await connected;
  let now = 1_000;
  const clock = vi.spyOn(performance, 'now').mockImplementation(() => now);
  cleanup.push(() => clock.mockRestore());
  /** Resolves once Main has handled every datagram the worker produced for this frame. */
  const emit = async (tag: number, count: number, size: number) => {
    socket.send(JSON.stringify({ tag, count, size }));
    while (socket.bufferedAmount > 0) await tick();
  };

  // Healthy sending that lasts longer than the delay budget loses nothing.
  for (let i = 0; i < 3; i++) { await emit(0, 4, 1024); now += 25; }
  // Hold the oldest write AND its completion until after the drop assertion.
  paused = true;
  await emit(1, 1, 64 * 1024);
  expect(pending).toHaveLength(1);
  expect(uplink.bufferedAmount).toBe(64 * 1024);
  // Far below the old 1 MiB cap, which therefore cannot be what drops the next datagrams.
  expect(uplink.bufferedAmount).toBeLessThan(512 * 1024);
  now += 31;
  await emit(2, 8, 1024);
  expect(pending).toHaveLength(1);
  expect(uplink.bufferedAmount).toBe(64 * 1024);
  paused = false;
  for (const flush of pending.splice(0)) flush();
  await emit(3, 1, 1024);

  expect(tags.get(0)).toBe(12);
  expect(tags.get(1)).toBe(1);
  expect(tags.has(2)).toBe(false);
  expect(tags.get(3)).toBe(1);
  expect(warnings).toEqual(['agent-net relay send queue has not moved for 31ms (65536 bytes waiting); dropping new datagrams until it does, the transport resends them']);
  expect(infos.filter(line => line.includes('send queue moving again'))).toEqual([
    'agent-net relay send queue moving again; dropped 8 datagrams (8 KiB, 0 bytes still waiting)',
  ]);
});

it('keeps a relay connection that answers pings past the silence budget', async () => {
  const { server, warnings } = await openAgainstRelay({ autoPong: true });
  // Eight answered pings span ~80ms, longer than the 50ms budget.
  await new Promise<void>((resolve) => { let pings = 0; server.on('ping', () => { if (++pings === 8) resolve(); }); });
  expect(server.readyState).toBe(WebSocket.OPEN);
  expect(warnings).toEqual([]);
});

it('logs when a connected peer moves between the relay and a direct path (2026-11-21)', async () => {
  const workerFile = new URL('data:text/javascript,' + encodeURIComponent(`
import { parentPort } from 'node:worker_threads';
parentPort.on('message', (m) => {
  if (m.type === 'init') { parentPort.postMessage({ type: 'ready' }); return; }
  if (m.type !== 'frame') return;
  for (const message of JSON.parse(m.frame)) parentPort.postMessage(message);
  parentPort.postMessage({ type: 'ack', bytes: m.bytes });
});
`));
  const infos: string[] = [];
  const rebounds: string[] = [];
  const client = { identity: { deviceId: 'unit-device' }, transport: {} } as unknown as AgentNetClient;
  const socket = await AgentNetWorkerSocket.open({ workerFile, client, userId: 'unit-user', pathMoveLogIntervalMs: 40,
    onUdpRebound: (reason) => { rebounds.push(reason); },
    log: { info: (line: string) => { infos.push(line); }, warn: () => undefined } });
  cleanup.push(() => socket.terminate());
  const status = (path: 'direct' | 'relay' | null, other: 'relay' | null = null) => ({ type: 'status', queued: 0, known: ['peer-a', 'peer-b'], peers: [
    ['peer-a', { available: path !== null, path, rttMs: 1, dialing: false }], ['peer-b', { available: other !== null, path: other, rttMs: null, dialing: false }]] });
  const post = async (...messages: unknown[]) => { socket.send(JSON.stringify(messages)); while (socket.bufferedAmount > 0) await new Promise((resolve) => setImmediate(resolve)); };
  const lines = () => infos.filter((line) => line.startsWith('agent-net peer'));

  // Control the logging interval without depending on worker scheduling or CI load.
  let now = 1_000;
  const clock = vi.spyOn(performance, 'now').mockImplementation(() => now);
  cleanup.push(() => clock.mockRestore());

  // A device that is known but never connected is not reported, in snapshots either.
  await post(status(null));
  await post({ type: 'path', id: 'peer-a', path: 'relay' }, status('relay'));
  expect(lines()).toEqual(['agent-net peer peer-a connected via relay']);
  await post(status('direct'));
  expect(lines()).toEqual(['agent-net peer peer-a connected via relay', 'agent-net peer peer-a moved from relay to direct']);
  // Flipping inside the interval writes nothing more; after it, where the route ended up.
  now += 39;
  await post(status('relay'), status('direct'), status('relay'));
  expect(lines()).toHaveLength(2);
  now += 1;
  await post(status('relay'));
  // The line after the interval says how many moves it stands for (2026-12-03: read as 30 s on the relay, each time).
  expect(lines().slice(2)).toEqual(['agent-net peer peer-a moved from direct to relay (3 moves seen in the last 0s)']);
  now += 39;
  await post(status('direct'), status('relay'));
  expect(lines()).toHaveLength(3);
  now += 1;
  await post(status('relay'), status('relay'));
  expect(lines().slice(3)).toEqual(['agent-net peer peer-a back on relay (2 moves seen in the last 0s)']);
  now += 1;
  await post(status('direct'));
  await post({ type: 'path', id: 'peer-a', path: null }, status(null));
  expect(lines().slice(4)).toEqual(['agent-net peer peer-a disconnected (1 move seen since the last path log)']);
  await post({ type: 'udp-rebound', reason: 'udp-blackhole' }, { type: 'udp-rebound', reason: 'bogus' });
  expect(infos).toContain('agent-net rebound UDP socket (reason=udp-blackhole)');
  expect(infos).toContain('agent-net rebound UDP socket (reason=unknown)');
  expect(rebounds).toEqual(['udp-blackhole']);
});

/**
 * 测试价值
 * - 生产入口与可观察结果：`AgentNetWorkerSocket.open` 透传 `bindPort` 给 worker、`setStunServers` 推送动态 STUN 列表，
 *   并把 worker 发出的 `log` 消息转给宿主 `log.info` / `log.warn`。
 * - Bug／规则依据：双区 STUN 异步补齐与固定 UDP 端口冲突回退日志均跨 worker 线程边界传递。
 * - 现有覆盖缺口：已有 workerSocket 测试未覆盖 `bindPort` 初始化透传、`set-stun-servers` 消息与 worker 日志回传。
 * - 最小失败输入：携带 `bindPort: 41641` 打开 worker，调用 `setStunServers`，并由 worker 上报一条 info 与一条 warn 日志。
 * - tier：unit（内联最小 worker，不启网络）。
 */
it('forwards bindPort, setStunServers, and worker log lines across the worker boundary', async () => {
  const workerFile = new URL('data:text/javascript,' + encodeURIComponent(`
import { parentPort } from 'node:worker_threads';
parentPort.on('message', (m) => {
  if (m.type === 'init') {
    parentPort.postMessage({ type: 'log', level: 'info', message: 'init-port:' + m.options.bindPort });
    parentPort.postMessage({ type: 'ready' });
  }
  if (m.type === 'set-stun-servers') {
    parentPort.postMessage({ type: 'log', level: 'warn', message: 'stuns:' + m.servers.join(',') });
  }
});
`));
  const infos: string[] = [];
  const warnings: string[] = [];
  const client = { identity: { deviceId: 'unit-device' }, transport: {} } as unknown as AgentNetClient;
  const socket = await AgentNetWorkerSocket.open({
    workerFile, client, userId: 'unit-user', bindPort: 41641,
    log: { info: (line) => { infos.push(line); }, warn: (line) => { warnings.push(line); } },
  });
  cleanup.push(() => socket.terminate());
  socket.setStunServers(['agent-net-stun.cindy.com.cn:3479', 'agent-net-stun.cindy.app:3479']);
  await vi.waitFor(() => expect(warnings).toEqual(['stuns:agent-net-stun.cindy.com.cn:3479,agent-net-stun.cindy.app:3479']));
  expect(infos).toEqual(['init-port:41641']);
});

/**
 * 测试价值
 * - 生产入口与可观察结果：`AgentNetWorkerSocket` 收到 worker 的带码 `ws-close`（如 29m00s 访客续签）或宿主
 *   `terminate()` 时，对 OPEN 状态中继 WebSocket 发送 `close(1000, 'client_close')` 并在超时后兜底 `terminate()`；
 *   不带码的 `ws-close`（异常中止）仍直接 `terminate()`。
 * - Bug／规则依据：sh-prod 实测 15 小时 ~10,023 次 `closeCode=1006`，其中 74% 来自桌面端 worker 续签关闭。
 * - 现有覆盖缺口：已有 workerSocket 测试仅覆盖无 code 的 `ws-close` 与 CONNECTING 丢弃，未覆盖优雅 1000 关闭帧。
 * - 最小失败输入：内联 worker 对 OPEN stub WebSocket 发出 `{ type: 'ws-close', id, code: 1000, reason: 'client_close' }`
 *   与 `{ type: 'ws-close', id }`，以及宿主调用 `socket.terminate()`。
 * - tier：unit（内联最小 worker + stub WebSocket，无真实网络）。
 */
it('closes OPEN relay websockets gracefully on coded ws-close and host terminate, while preserving immediate terminate for uncoded ws-close', async () => {
  const workerFile = new URL('data:text/javascript,' + encodeURIComponent(`
import { parentPort } from 'node:worker_threads';
parentPort.on('message', (m) => {
  if (m.type === 'init') {
    parentPort.postMessage({ type: 'ws-open', id: 1, url: 'ws://relay.invalid/ws', headers: {} });
    parentPort.postMessage({ type: 'ws-open', id: 2, url: 'ws://relay.invalid/ws', headers: {} });
    parentPort.postMessage({ type: 'ws-open', id: 3, url: 'ws://relay.invalid/ws', headers: {} });
    parentPort.postMessage({ type: 'ready' });
  }
  if (m.type === 'frame') {
    const cmd = JSON.parse(m.frame);
    parentPort.postMessage(cmd);
  }
});
`));
  const sockets: Array<EventEmitter & { readyState: number; bufferedAmount: number; close: ReturnType<typeof vi.fn>; terminate: ReturnType<typeof vi.fn>; send: ReturnType<typeof vi.fn> }> = [];
  const makeStub = () => {
    const ws = Object.assign(new EventEmitter(), {
      readyState: WebSocket.OPEN as number,
      bufferedAmount: 0,
      close: vi.fn((code?: number) => {
        ws.readyState = WebSocket.CLOSING;
        setImmediate(() => { ws.readyState = WebSocket.CLOSED; ws.emit('close', code ?? 1000, Buffer.from('client_close')); });
      }),
      terminate: vi.fn(() => { ws.readyState = WebSocket.CLOSED; ws.emit('close', 1006, Buffer.alloc(0)); }),
      send: vi.fn(),
    });
    sockets.push(ws);
    setImmediate(() => ws.emit('open'));
    return ws;
  };
  const client = {
    base: 'http://relay.invalid', path: (value: string) => value, delegation: undefined, rootPublicKey: 'root',
    identity: { deviceId: 'unit-device' }, certificate: { subject: 'unit-user' },
    transport: { ownerPinnedHttp: false, createWebSocket: () => makeStub() as unknown as WebSocket },
  } as unknown as AgentNetClient;
  const socket = await AgentNetWorkerSocket.open({
    workerFile, client, userId: 'unit-user',
    uplinkKeepalive: { intervalMs: 60_000, timeoutMs: 120_000 },
  });
  cleanup.push(() => socket.terminate());
  await vi.waitFor(() => expect(sockets).toHaveLength(3));

  // Coded ws-close (graceful renewal / normal close) sends 1000 Close frame.
  socket.send(JSON.stringify({ type: 'ws-close', id: 1, code: 1000, reason: 'client_close' }));
  await vi.waitFor(() => expect(sockets[0].close).toHaveBeenCalledWith(1000, 'client_close'));
  expect(sockets[0].terminate).not.toHaveBeenCalled();

  // Uncoded ws-close (abnormal terminate) still calls terminate() directly.
  socket.send(JSON.stringify({ type: 'ws-close', id: 2 }));
  await vi.waitFor(() => expect(sockets[1].terminate).toHaveBeenCalledTimes(1));
  expect(sockets[1].close).not.toHaveBeenCalled();

  // Host terminate() gracefully closes remaining OPEN relay socket with 1000 instead of ripping TCP.
  socket.terminate();
  expect(sockets[2].close).toHaveBeenCalledWith(1000, 'client_close');
  expect(sockets[2].terminate).not.toHaveBeenCalled();
});

// Unit: AgentNetWorkerSocket.scopedPeerTarget caches verified delegation snapshots from the worker (both guest and host branches),
// freezes them against in-place tampering, immediately rejects expired or clock-rolled-back delegations/executors,
// and invalidates on revocation, generation update, or replaceClient.
// Entry: AgentNetWorkerSocket.open + scopedPeerTarget + replaceClient; minimal failing input: worker delivers signed delegation then expires/rolls back/revokes/replaces it; tier: unit.
it('caches and freezes verified delegations in scopedPeerTarget across guest and host branches while enforcing expiry, clock rollback, replaceClient, and revocation', async () => {
  const { createDelegation, generateIdentity, issueCertificate, signature } = await import('@cindy/agent-net-relay');
  const { delegationPayload } = await import('@cindy/agent-net-protocol');
  const { providerShareGuestPeer, providerShareHostPeer } = await import('@cindy/device-link');

  const now = Date.now();
  const root = generateIdentity('root-ws');
  const host = generateIdentity('host-ws');
  const exec = generateIdentity('exec-ws');
  const guest = generateIdentity('guest-ws');
  const hostCert = issueCertificate(root.signingPrivateKey, {
    networkId: 'account:ws-test', subject: 'ws-user', identity: host, role: 'owner', now, lifetimeMs: 600_000,
  });
  const execCert = issueCertificate(root.signingPrivateKey, {
    networkId: 'account:ws-test', subject: 'ws-user', identity: exec, role: 'member', now, lifetimeMs: 600_000,
  });
  const buildDelegation = (generation: string, execExpiresAt: number, delExpiresAt: number, id?: string) => {
    const base = createDelegation(host, hostCert, {
      ...(id ? { id } : {}),
      kind: 'provider-share', resourceId: 'share-ws', guest,
      scope: { memberId: 'member-ws', guestSubject: 'guest-sub', memberVersion: 1 },
      now, lifetimeMs: delExpiresAt - now,
    });
    const unsigned = { ...base, executors: [{ generation, certificate: execCert, expiresAt: execExpiresAt }] };
    return { ...unsigned, signature: signature(host.signingPrivateKey, delegationPayload(unsigned)) };
  };
  const initial = buildDelegation('gen-1', now + 60_000, now + 120_000);
  const rotated = buildDelegation('gen-2', now + 60_000, now + 120_000, initial.id);
  const renewed = buildDelegation('gen-3', now + 90_000, now + 180_000);
  const tampered = { ...initial, resourceId: 'share-tampered' };

  const workerFile = new URL('data:text/javascript,' + encodeURIComponent(`
    import { parentPort } from 'node:worker_threads';
    parentPort.on('message', (m) => {
      if (m.type === 'init') {
        parentPort.postMessage({ type: 'ready' });
        return;
      }
      if (m.type === 'renew') {
        parentPort.postMessage({ type: 'renewed', id: m.id });
        return;
      }
      if (m.type === 'frame') {
        const cmd = JSON.parse(m.frame);
        if (cmd.type === 'push-delegations') {
          parentPort.postMessage({ type: 'delegations', delegations: cmd.delegations });
        }
      }
    });
  `));
  const guestClient = {
    base: 'http://relay.invalid', path: (value: string) => value, delegation: initial, rootPublicKey: root.signingKey,
    identity: guest, certificate: hostCert,
    transport: { ownerPinnedHttp: false, createWebSocket: () => { throw new Error('unused'); } },
  } as unknown as AgentNetClient;
  const guestSocket = await AgentNetWorkerSocket.open({
    workerFile, client: guestClient, userId: 'ws-user',
    uplinkKeepalive: { intervalMs: 60_000, timeoutMs: 120_000 },
  });
  cleanup.push(() => guestSocket.terminate());

  const hostPeer = providerShareHostPeer('share-ws', host.deviceId);
  const execPeer = providerShareHostPeer('share-ws', exec.deviceId);
  const unrelatedPeer = providerShareHostPeer('share-other', host.deviceId);

  const pushDelegations = async (sock: AgentNetWorkerSocket, delegations: unknown[]) => {
    const arrived = once(sock, 'delegations');
    sock.send(JSON.stringify({ type: 'push-delegations', delegations }));
    await arrived;
  };

  // Guest branch: tampered delegation is rejected on arrival; valid delegation is accepted and frozen.
  await pushDelegations(guestSocket, [tampered, initial]);
  const hit1 = guestSocket.scopedPeerTarget(execPeer);
  const hit2 = guestSocket.scopedPeerTarget(execPeer);
  expect(hit1?.relayId).toBe(exec.deviceId);
  expect(hit1?.delegation).toBe(hit2?.delegation);
  expect(Object.isFrozen(hit1!.delegation)).toBe(true);
  expect(Object.isFrozen(hit1!.delegation.executors![0])).toBe(true);
  expect(() => { (hit1!.delegation as { resourceId: string }).resourceId = 'forged'; }).toThrow(TypeError);
  expect(guestSocket.scopedPeerTarget(unrelatedPeer)).toBeNull();

  // Clock rollback (< issuedAt - 30s), executor expiry, and delegation expiry all fail immediately.
  const dateNowSpy = vi.spyOn(Date, 'now');
  try {
    dateNowSpy.mockReturnValue(initial.issuedAt - 30_001);
    expect(guestSocket.scopedPeerTarget(hostPeer)).toBeNull();

    dateNowSpy.mockReturnValue(now + 60_000);
    expect(guestSocket.scopedPeerTarget(execPeer)).toBeNull();
    expect(guestSocket.scopedPeerTarget(hostPeer)?.relayId).toBe(host.deviceId);

    dateNowSpy.mockReturnValue(now + 120_000);
    expect(guestSocket.scopedPeerTarget(hostPeer)).toBeNull();
  } finally {
    dateNowSpy.mockRestore();
  }

  // Generation switch immediately replaces cached delegation; replaceClient clears stale grant binding.
  await pushDelegations(guestSocket, [rotated]);
  expect(guestSocket.scopedPeerTarget(execPeer)?.delegation.executors?.[0]?.generation).toBe('gen-2');

  await guestSocket.replaceClient({ ...guestClient, delegation: renewed } as unknown as AgentNetClient);
  // Old delegation (initial.id) no longer matches renewed.id after replaceClient.
  expect(guestSocket.scopedPeerTarget(execPeer)).toBeNull();
  await pushDelegations(guestSocket, [renewed]);
  expect(guestSocket.scopedPeerTarget(execPeer)?.delegation.executors?.[0]?.generation).toBe('gen-3');

  await pushDelegations(guestSocket, []);
  expect(guestSocket.scopedPeerTarget(execPeer)).toBeNull();
  expect(guestSocket.scopedPeerTarget(hostPeer)).toBeNull();

  // Host branch (`client.delegation` undefined): verifies loop lookup, freeze, clock rollback, expiry, and revocation.
  const hostClient = {
    base: 'http://relay.invalid', path: (value: string) => value, delegation: undefined, rootPublicKey: root.signingKey,
    identity: host, certificate: hostCert,
    transport: { ownerPinnedHttp: false, createWebSocket: () => { throw new Error('unused'); } },
  } as unknown as AgentNetClient;
  const hostSocket = await AgentNetWorkerSocket.open({
    workerFile, client: hostClient, userId: 'ws-user',
    uplinkKeepalive: { intervalMs: 60_000, timeoutMs: 120_000 },
  });
  cleanup.push(() => hostSocket.terminate());

  const guestPeer = providerShareGuestPeer('share-ws', 'member-ws', guest.deviceId);
  await pushDelegations(hostSocket, [initial]);
  const hostHit = hostSocket.scopedPeerTarget(guestPeer);
  expect(hostHit?.relayId).toBe('guest:' + initial.id);
  expect(Object.isFrozen(hostHit!.delegation)).toBe(true);

  const hostNowSpy = vi.spyOn(Date, 'now');
  try {
    hostNowSpy.mockReturnValue(initial.issuedAt - 30_001);
    expect(hostSocket.scopedPeerTarget(guestPeer)).toBeNull();
    hostNowSpy.mockReturnValue(initial.expiresAt);
    expect(hostSocket.scopedPeerTarget(guestPeer)).toBeNull();
  } finally {
    hostNowSpy.mockRestore();
  }
  await pushDelegations(hostSocket, []);
  expect(hostSocket.scopedPeerTarget(guestPeer)).toBeNull();
});

/**
 * 测试价值
 * - 生产入口与可观察结果：真实 `AgentNetWorkerSocket.open`（独立 worker 线程）挂载为生产 `RoutedDeviceLinkClient` 的主连接，
 *   验证瞬态缩略图像素回复在进入 `worker.postMessage` 队列之前就被拦截并改回无像素 `unavailable`，同时保持「仅使用 Agent-Net」
 *   策略（兼容连接从不建立）；对启用兼容直写 `ws` 的旧对端则按实时授权出图、撤权零像素。
 * - Bug／规则依据：PR #15383 评审指出，同账号 Agent-Net 主连接经 `AgentNetWorkerSocket.send` 异步投递给 Worker 后无法在不可延迟的
 *   提交边界复核防窥／锁屏授权，必须按底层发送能力 fail-closed。
 * - 现有覆盖缺口：已有单测仅覆盖普通 `ws` 或 `AgentNetSessionLinks`，未覆盖 `RoutedDeviceLinkClient` + 真实 `AgentNetWorkerSocket` 边界。
 * - 最小失败输入：worker 注入同账号 `remote-desktop:thumbnail` invoke，宿主经 `RoutedDeviceLinkClient.sendInvokeResult` 回传合成 JPEG 帧。
 * - tier：unit（真实内联 Worker 线程 + `RoutedDeviceLinkClient`，无真实外网）。
 */
it('blocks ephemeral thumbnail pixels before AgentNetWorkerSocket postMessage while preserving Agent-Net-only policy', async () => {
  const { PROTOCOL_VERSION, REMOTE_DESKTOP_THUMBNAIL_CHANNEL, RoutedDeviceLinkClient } = await import('@cindy/device-link');
  const SYNTHETIC_JPEG = 'SYNTHETIC_JPEG_WORKER_BOUNDARY_BASE64';
  const workerFile = new URL('data:text/javascript,' + encodeURIComponent(`
import { parentPort } from 'node:worker_threads';
parentPort.on('message', (m) => {
  if (m.type === 'init') {
    parentPort.postMessage({ type: 'ready' });
    return;
  }
  if (m.type === 'frame') {
    parentPort.postMessage({ type: 'log', level: 'info', message: 'worker-frame:' + m.frame });
    const env = JSON.parse(m.frame);
    if (env.kind === 'hello') {
      parentPort.postMessage({
        type: 'frame-in',
        frame: JSON.stringify({
          v: 1,
          kind: 'hello-ack',
          payload: { serverProtocolVersion: 1, deviceId: 'host-device', userId: 'unit-user', capabilities: [] },
        }),
      });
      parentPort.postMessage({
        type: 'frame-in',
        frame: JSON.stringify({
          v: 1,
          kind: 'invoke',
          id: 'req-worker-thumb-1',
          src: 'peer-same-account',
          dst: 'host-device',
          payload: { channel: ${JSON.stringify(REMOTE_DESKTOP_THUMBNAIL_CHANNEL)}, args: [{ version: 1, maxWidth: 640 }] },
        }),
      });
    }
    parentPort.postMessage({ type: 'ack', bytes: m.bytes });
  }
});
`));
  const workerFrames: string[] = [];
  const agentNetClient = {
    base: 'http://relay.invalid',
    path: (value: string) => value,
    delegation: undefined,
    rootPublicKey: 'root',
    identity: { deviceId: 'host-device' },
    certificate: { subject: 'unit-user' },
    transport: { ownerPinnedHttp: false, createWebSocket: () => { throw new Error('unused'); } },
  } as unknown as AgentNetClient;

  let workerSocket!: AgentNetWorkerSocket;
  let legacyOpened = 0;
  const routed = new RoutedDeviceLinkClient(
    {
      getWsUrl: () => 'ws://agent-net-worker.invalid',
      getToken: async () => 'agent-net-local-node',
      getHello: () => ({ deviceName: 'host', platform: 'test', appVersion: '1', remoteControlEnabled: true, busy: false }),
      createWebSocket: async () => {
        workerSocket = await AgentNetWorkerSocket.open({
          workerFile,
          client: agentNetClient,
          userId: 'unit-user',
          uplinkKeepalive: { intervalMs: 60_000, timeoutMs: 120_000 },
          log: {
            info: (line) => { if (line.startsWith('worker-frame:')) workerFrames.push(line.slice('worker-frame:'.length)); },
            warn: () => undefined,
          },
        });
        return workerSocket;
      },
    },
    undefined,
    {
      active: () => false,
      useForPeer: () => false,
      options: {
        getWsUrl: () => 'ws://legacy.invalid',
        getToken: async () => 'account-token',
        getHello: () => ({ deviceName: 'host', platform: 'test', appVersion: '1', remoteControlEnabled: true, busy: false }),
        createWebSocket: () => {
          legacyOpened += 1;
          throw new Error('LEGACY_MUST_NOT_OPEN_IN_AGENT_NET_ONLY_MODE');
        },
      },
    },
  );
  cleanup.push(() => { routed.stop(); workerSocket?.terminate(); });

  const pixelPayload = {
    ok: true as const,
    result: {
      version: 1,
      status: 'ok',
      mimeType: 'image/jpeg',
      dataBase64: SYNTHETIC_JPEG,
      width: 320,
      height: 180,
      capturedAt: '2026-12-03T00:00:00.000Z',
    },
  };
  const fallbackPayload = {
    ok: true as const,
    result: { version: 1, status: 'unavailable', capturedAt: '2026-12-03T00:00:00.000Z' },
  };

  let handledInvoke = false;
  routed.onFrame((frame) => {
    if (frame.kind === 'invoke' && frame.id === 'req-worker-thumb-1' && frame.src) {
      const payload = frame.payload as { channel?: string };
      expect(payload.channel).toBe(REMOTE_DESKTOP_THUMBNAIL_CHANNEL);
      handledInvoke = true;
      routed.sendInvokeResult(frame.src, frame.id, pixelPayload, {
        authorizeSend: () => true,
        ephemeral: true,
        fallbackPayload,
      });
    }
  });

  routed.start();
  await vi.waitFor(() => {
    expect(handledInvoke).toBe(true);
    expect(workerFrames.some((raw) => raw.includes('req-worker-thumb-1'))).toBe(true);
  });

  expect(workerSocket.asyncQueuedSend).toBe(true);
  expect(legacyOpened).toBe(0);
  // Zero pixel bytes ever crossed worker.postMessage.
  expect(workerFrames.some((raw) => raw.includes(SYNTHETIC_JPEG))).toBe(false);
  const replyRaw = workerFrames.find((raw) => raw.includes('req-worker-thumb-1'))!;
  const replyEnv = JSON.parse(replyRaw) as { v: number; kind: string; id: string; payload: unknown };
  expect(replyEnv.v).toBe(PROTOCOL_VERSION);
  expect(replyEnv.kind).toBe('invoke-result');
  expect(replyEnv.payload).toEqual(fallbackPayload);

});

/** 测试价值
 * - 生产入口与可观察结果：Desktop 侧真实 `AgentNetWorkerSocket.sendGuarded()` 经 `worker.postMessage` 将带 `SharedArrayBuffer`
 *   原子代次的 `wireGuard` 传入工作线程（剥离不可克隆的 `isAuthorized` 闭包）；主线程在帧刚入 worker 邮箱、尚未被 worker 消费前
 *   递增原子代次，worker 侧 `Atomics.load` 立即识别撤权并落到禁用替代帧或丢弃，同时 `bufferedAmount` 记账不漂移。
 * - Bug 依据：PR #15381 评审（#6183993461），`AgentNetWorkerSocket` 到 worker 线程的消息队列此前无法传递终端授权门禁。
 * - 现有覆盖缺口：nativeTransport.test.ts 覆盖同线程 AgentNetSocket + NativeTransport，不跨 `worker_threads` 结构化克隆与原子共享内存。
 * - 最小失败输入：向真实 worker 发出带 `SharedArrayBuffer` 的 `sendGuarded`（含不可克隆闭包）后立刻 `Atomics.add` 撤权。
 * - tier：unit，真实 `AgentNetWorkerSocket` 与内联 worker 线程。
 */
it('forwards SharedArrayBuffer wireGuard across AgentNetWorkerSocket worker boundary and observes main-thread atomic revocation', async () => {
  const workerFile = new URL('data:text/javascript,' + encodeURIComponent(`
    import { parentPort } from 'node:worker_threads';
    const isAuthorized = (guard) => {
      if (!guard?.epochs) return true;
      for (const check of guard.epochs) {
        if (Atomics.load(new Int32Array(check.buffer), 0) !== check.expected) return false;
      }
      return true;
    };
    parentPort.on('message', (message) => {
      if (message?.type === 'init') {
        parentPort.postMessage({ type: 'ready' });
        return;
      }
      if (message?.type === 'frame') {
        setTimeout(() => {
          let emitted = message.frame;
          if (message.wireGuard && !isAuthorized(message.wireGuard)) {
            emitted = message.wireGuard.replacement;
          }
          parentPort.postMessage({ type: 'ack', bytes: message.bytes });
          if (emitted !== null) {
            parentPort.postMessage({ type: 'frame-in', frame: emitted });
          }
        }, 15);
        return;
      }
      if (message?.type === 'close') {
        parentPort.postMessage({ type: 'closed', code: message.code ?? 1000 });
      }
    });
  `));

  const client = {
    base: 'http://relay.invalid',
    path: (value: string) => value,
    delegation: undefined,
    rootPublicKey: 'root',
    identity: { deviceId: 'host-ws' },
    certificate: { subject: 'u1' },
    transport: { ownerPinnedHttp: false, createWebSocket: () => { throw new Error('unused'); } },
  } as unknown as AgentNetClient;

  const socket = await AgentNetWorkerSocket.open({
    workerFile,
    client,
    userId: 'u1',
    uplinkKeepalive: { intervalMs: 60_000, timeoutMs: 120_000 },
  });
  cleanup.push(() => socket.terminate());

  const received: string[] = [];
  socket.on('message', (raw: { toString(): string }) => {
    received.push(raw.toString());
  });

  const wireEpoch = new Int32Array(new SharedArrayBuffer(4));
  const expected = Atomics.load(wireEpoch, 0);
  const replacementFrame = JSON.stringify({ v: 1, kind: 'invoke-result', id: 'r1', payload: { ok: false, error: { code: 'IPC_ERROR', message: '[REMOTE_TERMINAL_DISABLED]' } } });

  // Send guarded invoke-result and guarded data push (with non-cloneable isAuthorized closure),
  // plus an unguarded closed(disabled) push; then revoke atomically before worker processes mailbox.
  socket.sendGuarded(
    JSON.stringify({ v: 1, kind: 'invoke-result', id: 'r1', payload: { ok: true, result: { data: 'WORKER_SECRET' } } }),
    {
      isAuthorized: () => Atomics.load(wireEpoch, 0) === expected,
      epochs: [{ buffer: wireEpoch.buffer as SharedArrayBuffer, expected }],
      replacement: replacementFrame,
    },
  );
  socket.sendGuarded(
    JSON.stringify({ v: 1, kind: 'push', payload: { channel: 'device-link:remote-terminal:event:v1', payload: { data: 'WORKER_PUSH_SECRET' } } }),
    {
      isAuthorized: () => Atomics.load(wireEpoch, 0) === expected,
      epochs: [{ buffer: wireEpoch.buffer as SharedArrayBuffer, expected }],
      replacement: null,
    },
  );
  socket.send(
    JSON.stringify({ v: 1, kind: 'push', payload: { channel: 'device-link:remote-terminal:event:v1', payload: { event: { type: 'closed', reason: 'disabled' } } } }),
  );

  // Revoke on main thread immediately after postMessage (frames still waiting in worker).
  Atomics.add(wireEpoch, 0, 1);

  await vi.waitFor(() => {
    expect(received).toHaveLength(2);
    expect(socket.bufferedAmount).toBe(0);
  });
  const combined = received.join('\n');
  expect(combined).not.toContain('WORKER_SECRET');
  expect(combined).not.toContain('WORKER_PUSH_SECRET');
  expect(received[0]).toBe(replacementFrame);
  expect(received[1]).toContain('"reason":"disabled"');
});
