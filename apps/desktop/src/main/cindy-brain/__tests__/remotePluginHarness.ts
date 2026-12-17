import { vi } from 'vitest';
import type { GhostControlPointFailureAction, GhostPipeEventPush, GhostRemotePluginPoint, InstalledGhost } from '../../../shared/ghost.js';
import type { RuntimePluginSettings } from '../../../shared/pluginRuntime.js';
import { createRemotePluginPort } from '../remotePluginPort.js';
import { createRuntimePluginControl } from '../runtimeControl.js';
import { GhostSubscriptionGateway } from '../subscriptionGateway.js';

const REMOTE: GhostRemotePluginPoint[] = ['usage', 'tool-approval'];

export function plugin(id: string, approved: GhostRemotePluginPoint[] | null = REMOTE, remote: GhostRemotePluginPoint[] | null = REMOTE): InstalledGhost {
  return {
    instanceKey: id, dir: `/plugins/${id}`, enabled: true, approval: { state: 'approved', revision: 'r1' },
    ...(approved ? { approvedRemotePoints: approved } : {}),
    manifest: { schemaVersion: 3, id, name: id, version: '1.0.0', kind: 'chip', entry: 'main.js',
      subscribe: { topics: ['turn'], hooks: ['will-tool-call'], ...(remote ? { remote } : {}) } },
  };
}

type Envelope = Extract<GhostPipeEventPush, { type: 'event'; data: unknown }> & { hookId?: string };

export function setupRemotePlugin(options: {
  plugins?: InstalledGhost[];
  selected?: string[];
  onFailure?: GhostControlPointFailureAction;
  reply?: (envelope: Envelope, id: string) => Record<string, unknown> | undefined;
  eligible?: () => Promise<boolean>;
  asleep?: boolean;
} = {}) {
  const state = {
    plugins: options.plugins ?? [plugin('reviewer')],
    settings: { 'will-tool-call': (options.selected ?? ['reviewer']).map(pluginId => ({ pluginId, onFailure: options.onFailure ?? 'block' })) } as RuntimePluginSettings,
    owner: 1,
  };
  const sent: Array<{ id: string; envelope: Envelope }> = [];
  const wakes: Array<() => void> = [];
  const wake = vi.fn(() => new Promise<void>(resolve => { wakes.push(resolve); }));
  let running = !options.asleep;
  const applied = vi.fn();
  const gateway: GhostSubscriptionGateway = new GhostSubscriptionGateway({
    listGhosts: () => state.plugins,
    listGhostsAsync: async () => state.plugins,
    findGhostForDelivery: id => state.plugins.find(item => item.instanceKey === id) ?? null,
    isRunning: () => running,
    wake,
    sendToGhost: (id, payload) => {
      const envelope = payload as Envelope;
      sent.push({ id, envelope });
      const reply = envelope.hookId && options.reply?.(envelope, id);
      if (reply) gateway.handleVerdict(id, { type: 'event-verdict', hookId: envelope.hookId, ...reply });
    },
    now: () => Date.now(),
    ownerScope: { capture: () => state.owner, isCurrent: captured => captured === state.owner, isStable: () => true },
  });
  const control = createRuntimePluginControl({
    readSettings: () => state.settings,
    captureOwner: () => { const owner = state.owner; return () => owner === state.owner; },
    screen: (point, data, target, timeoutMs) => gateway.screenControlPoint(point, data, target, timeoutMs),
    onApplied: applied,
  });
  const eligible = vi.fn(options.eligible ?? (async () => true));
  const port = createRemotePluginPort({ readSettings: () => state.settings, control: () => control,
    gateway: () => gateway, isEligibleSession: eligible, log: { info: vi.fn(), warn: vi.fn() } });
  const abort = new AbortController();
  return { state, sent, wake, applied, eligible, port, abort,
    review: () => port.review('task', 'codex', 'shell', 'request-1', abort.signal),
    finishWake() { running = true; for (const resolve of wakes.splice(0)) resolve(); } };
}
