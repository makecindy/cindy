import { Platform } from 'react-native';
import type { DiscoveryOptions, SocketDiscovery } from '@cindy/agent-net/portable';
import { DiscoverySchedule, fromBase64Url, toBase64Url, utf8, decodeUtf8 } from '@cindy/agent-net/portable';
import { agentNetNative } from '../../modules/cindy-agent-net/src';
import { getEffectiveAppState, subscribeAppForegroundState } from '@/platform/appForegroundState';
import type { MobileAgentNetEngine } from './agentNetNative';
import { BACKGROUND_STOP_GRACE_MS } from './backgroundConnection';
import { mobileRelayAuthCrypto } from './relayAuthCrypto';

interface LanRun {
  port: number;
  id?: string;
  delay?: ReturnType<typeof setTimeout>;
  generation: number;
  busy?: boolean;
}

interface Beacon { v: 2; network: string; device: string; key: string; port: number; at: number; nonce: string; signature: string; }
const payload = (b: Omit<Beacon, 'signature'>) => JSON.stringify(['cindy-agent-net-lan/2', b.network, b.device, b.key, b.port, b.at, b.nonce]);
export function mobileAgentNetDiscovery(options: DiscoveryOptions, signer: MobileAgentNetEngine, guard: () => void,
  currentSigner: () => MobileAgentNetEngine = () => signer): SocketDiscovery {
  let port = options.port, closed = false, nextStartAt = 0;
  let current: LanRun | undefined;
  let subscription: { remove(): void } | undefined;
  let appStateSubscription: { remove(): void } | undefined;
  const seen = new Map<string, number>();
  const stop = (id: string) => { void agentNetNative?.stopLan?.(id).catch(() => undefined); };
  const schedule = new DiscoverySchedule(options.peers, () => current ? publish(current) : false, () => {
    if (!current) return;
    current.generation++;
    if (current.id) void agentNetNative?.withdrawLan?.(current.id).catch(() => undefined);
  }, () => {
    const run = current;
    if (!run) return;
    current = undefined;
    clearTimeout(run.delay);
    if (run.id) stop(run.id);
  });
  function pause() {
    schedule.pause();
  }
  function close() {
    if (closed) return;
    closed = true;
    pause();
    appStateSubscription?.remove();
    subscription?.remove();
    seen.clear();
  }
  function ensureActive(run: LanRun) {
    if (current !== run) return false;
    if (getEffectiveAppState() === 'active') return true;
    pause();
    return false;
  }
  async function txt(run: LanRun): Promise<string | undefined> {
    guard();
    const active = currentSigner();
    if (active.identity.signingKey !== signer.identity.signingKey || active.identity.transportKey !== signer.identity.transportKey) throw new Error('AGENT_NET_IDENTITY_CHANGED');
    const nonce = (await active.random()).slice(0, 16);
    if (!ensureActive(run)) return;
    const body = { v: 2 as const, network: options.networkId, device: signer.identity.deviceId,
      key: signer.identity.transportKey, port: run.port, at: Date.now(), nonce };
    const record = { ...body, signature: await active.sign(payload(body)) }; guard();
    const encoded = toBase64Url(utf8(JSON.stringify(record))), result: Record<string, string> = {};
    if (encoded.length > 1600) throw new Error('AGENT_NET_DISCOVERY_RECORD_TOO_LARGE');
    for (let i = 0; i * 200 < encoded.length; i++) result['b' + i] = encoded.slice(i * 200, (i + 1) * 200);
    return JSON.stringify(result);
  }
  async function publish(run: LanRun): Promise<boolean> {
    if (!ensureActive(run) || !agentNetNative?.startLan) return false;
    const generation = ++run.generation;
    if (run.busy) return false;
    run.busy = true;
    try {
      const record = await txt(run);
      if (!record || !ensureActive(run) || run.generation !== generation) return false;
      if (run.id) {
        if (!agentNetNative.updateLan) return false;
        await agentNetNative.updateLan(run.id, record);
        return current === run && run.generation === generation;
      }
      if (Platform.OS === 'android') nextStartAt = performance.now() + BACKGROUND_STOP_GRACE_MS;
      const id = await agentNetNative.startLan(run.port, record);
      if (!ensureActive(run)) { stop(id); return false; }
      run.id = id;
      guard();
      if (!schedule.advertising) await agentNetNative.withdrawLan?.(id);
      return current === run && run.generation === generation;
    } catch {
      if (current === run) pause();
      return false;
    } finally {
      run.busy = false;
      if (current === run && run.generation !== generation && schedule.advertising) void publish(run);
    }
  }
  function syncPeers(refresh = false) {
    if (!current) { resume(); return; }
    if (current.delay !== undefined || !ensureActive(current)) return;
    schedule.sync(refresh);
  }
  function resume() {
    if (!subscription || closed || current || getEffectiveAppState() !== 'active') return;
    const run: LanRun = { port, generation: 0 };
    current = run;
    const delay = nextStartAt - performance.now();
    if (delay > 0) run.delay = setTimeout(() => {
      run.delay = undefined;
      if (current === run) syncPeers(true);
    }, delay);
    else syncPeers(true);
  }
  function updatePort(next: number) {
    if (closed || !Number.isInteger(next) || next < 1 || next > 65535) return;
    if (next === port) {
      if (schedule.waitingForPort) syncPeers(true);
      return;
    }
    port = next;
    pause();
    resume();
  }
  const start = () => {
    if (subscription || closed || !agentNetNative?.startLan) return;
    subscription = agentNetNative.addListener('onLanService', event => {
      if (!current?.id || event.id !== current.id || !ensureActive(current)) return;
      try {
        guard();
        if (!event.txt || Object.keys(event.txt).length > 8 || !Array.isArray(event.addresses)) return;
        const parts: string[] = [];
        for (let i = 0; i < 8 && event.txt['b' + i] !== undefined; i++) {
          const value = event.txt['b' + i]; if (typeof value !== 'string' || !/^[A-Za-z0-9_-]{1,200}$/.test(value)) return;
          parts.push(value);
        }
        const bytes = fromBase64Url(parts.join('')); if (bytes.length > 1024) return;
        const b = JSON.parse(decodeUtf8(bytes)) as Beacon;
        if (Object.keys(b).length !== 8 || b.v !== 2 || b.network !== options.networkId || b.device === signer.identity.deviceId
          || typeof b.device !== 'string' || typeof b.key !== 'string' || typeof b.signature !== 'string'
          || typeof b.nonce !== 'string' || !/^[A-Za-z0-9_-]{16}$/.test(b.nonce) || !Number.isSafeInteger(b.at) || Math.abs(Date.now() - b.at) > 15_000
          || b.port !== event.port || !Number.isInteger(b.port) || b.port < 1 || b.port > 65535) return;
        const certificate = options.certificateFor(b.device);
        if (!certificate || certificate.transportKey !== b.key || certificate.networkId !== b.network
          || !mobileRelayAuthCrypto.ed25519Verify(fromBase64Url(certificate.signingKey), utf8(payload(b)), fromBase64Url(b.signature))) return;
        const source = event.addresses.slice(0, 16).find(address => typeof address === 'string' && /^(10\.|127\.|192\.168\.|172\.(1[6-9]|2\d|3[01])\.|169\.254\.)/.test(address));
        if (!source) return;
        const replay = b.device + ':' + b.nonce;
        for (const [key, at] of seen) if (Date.now() - at > 15_000) seen.delete(key);
        if (seen.has(replay) || seen.size >= 512) return;
        seen.set(replay, Date.now()); options.onCandidate(b.device, { address: source, port: b.port });
        if (current && ensureActive(current)) schedule.answer(b.device);
      } catch { }
    });
    appStateSubscription = subscribeAppForegroundState(state => {
      if (closed) return;
      if (state === 'active') resume();
      else pause();
    });
    resume();
  };
  function networkChanged() {
    if (!current) { resume(); return; }
    if (current.delay === undefined && ensureActive(current)) schedule.networkChanged();
  }
  return { start, syncPeers, networkChanged, updatePort, close };
}
