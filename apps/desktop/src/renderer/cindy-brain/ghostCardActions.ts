import {
  PLUGIN_COLLECTION,
  PLUGIN_PAGE_PRIMITIVE,
  REMOTE_RESOURCE_INVOKE_CHANNEL,
  REMOTE_RESOURCE_PROTOCOL_VERSION,
  type PluginModelPickerRequest,
  type PluginNativeIntent,
  type PluginPageConfirm,
  type PluginPagePoll,
  parsePluginComputerPreviewIntent,
} from '@cindy/device-link';
import { ghostCardPendingNotice, type GhostCardPendingView } from '@cindy/maker-shared/ghost-card-action';
import { readGhostCardFormChange } from '@cindy/maker-shared/ghost-card-form';
import { getDataOwnerGeneration, isDataOwnerGenerationCurrent, subscribeDataOwnerGeneration } from '@/contexts/dataOwnerGeneration';
import { openPluginPreviewInSidebar } from '@/features/right-sidebar/lib/openInSidebarBrowser';
import { i18n } from '@/i18n';
import { isWindowHidden } from '@/lib/hiddenAnimationGate';
import { toast } from '@/lib/toast';
import { openRemoteComputerPreview } from './remoteComputerPreview';
import { classifyRemotePluginPreviewUrl } from '../../shared/remotePluginPreview';
import type { GhostCardModelSelection } from '../../shared/ghost';
import { extractIpcError } from '../../shared/ipcError';
import { parsePluginInstanceId } from '../../shared/pluginIdentity';
import {
  getGhostCardEntry,
  getGhostCardPending,
  isRemoteCardSessionRetained,
  isUnloadedRemoteCard,
  refreshGhostCardPending,
  refreshRemoteCard,
  subscribeGhostCards,
  type GhostRemoteCardSource,
} from './ghostCardStore';
import {
  __resetRemoteCardIdentityForTest,
  readRemoteCardIdentity,
  type RemoteCardIdentity,
} from './useRemoteCardIdentity';

export interface GhostCardActionInput {
  recoverPending?: boolean;
  prompt?: string;
  formValues?: Record<string, string>;
  formChange?: boolean;
  modelSelection?: GhostCardModelSelection;
  mailAttachment?: { url: string; name: string };
}

const CLICK_REPORT_WAIT_MS = 1_000;

function watchLocalClick(callId: string, actionId: string) {
  const previousClickId = getGhostCardPending(callId)?.clickId;
  const report = Promise.withResolvers<void>();
  let clickId: string | undefined;
  let settled = false;
  const stop = subscribeGhostCards(push => {
    const pending = push?.callId === callId ? push.pending : null;
    if (!pending || pending.clickId === previousClickId || pending.actionId !== actionId) return;
    clickId = pending.clickId;
    if (!ghostCardPendingNotice(pending)) return;
    settled = true;
    report.resolve();
  });
  const isSettled = async (view: GhostCardPendingView | undefined): Promise<boolean> => {
    if (settled) return true;
    if (!view || !ghostCardPendingNotice(view) || view.clickId === previousClickId || view.actionId !== actionId) return false;
    const timer = setTimeout(report.resolve, CLICK_REPORT_WAIT_MS);
    await report.promise;
    clearTimeout(timer);
    return settled || clickId === view.clickId;
  };
  return { isSettled, stop };
}

export async function dispatchGhostCardAction(
  callId: string,
  actionId: string,
  input: GhostCardActionInput = {},
): Promise<{ ok: boolean; pending?: true; settled?: true; retryAfter?: Promise<boolean> }> {
  const entry = getGhostCardEntry(callId);
  const owner = getDataOwnerGeneration();
  let click: ReturnType<typeof watchLocalClick> | undefined;
  try {
    if (entry?.status === 'ready' && entry.remote) {
      return await dispatchRemote(callId, entry.ghostId, entry.html, entry.remote, actionId, input);
    }
    if (isUnloadedRemoteCard(callId)) return { ok: false };
    if (input.mailAttachment) return { ok: false };
    const api = window.electronAPI?.ghosts;
    if (!api?.dispatchCardAction) return { ok: false };
    const args: unknown[] = [input.prompt, input.formValues, input.formChange, input.modelSelection];
    while (args.length && args[args.length - 1] === undefined) args.pop();
    if (input.recoverPending) click = watchLocalClick(callId, actionId);
    const result = await (api.dispatchCardAction as (...values: unknown[]) => Promise<{ ok: boolean }>)(callId, actionId, ...args);
    if (result.ok === false && input.recoverPending && isDataOwnerGenerationCurrent(owner)) {
      let view: GhostCardPendingView | undefined;
      const retryAfter = refreshGhostCardPending(callId, target => { view = target; });
      if (await retryAfter) return { ok: false, pending: true };
      const settled = await click?.isSettled(view) ? { settled: true as const } : {};
      if (input.prompt !== undefined) return { ok: false, ...settled, retryAfter };
      return { ...result, ...settled };
    }
    return result;
  } catch (error) {
    if (input.recoverPending && !(entry?.status === 'ready' && entry.remote)
        && isDataOwnerGenerationCurrent(owner) && extractIpcError(error)?.code === 'DELIVERY_FAILED') {
      return { ok: false, retryAfter: refreshGhostCardPending(callId) };
    }
    return { ok: false };
  } finally {
    click?.stop();
  }
}

const LEASE_IDLE_MS = 90_000;
const PROMPT_WINDOW_MS = 20_000;
const POLL_INTERVAL_MS = 1_000;
const NOTICE_POLL_INTERVAL_MS = 5_000;
const PREVIEW_KEEPALIVE_MS = 30 * 60_000;

interface Lease {
  deviceId: string;
  pluginId: string;
  sessionId: string;
  pageId: string;
  usedAt: number;
  lastRemoteTouchAt: number;
  previewUntil?: number;
  previewIntents: Map<string, 'relay' | 'handled'>;
  owner: ReturnType<typeof getDataOwnerGeneration>;
  isCurrent: () => boolean;
}

const leaseIdle = (lease: Lease) => Date.now() - lease.lastRemoteTouchAt >= LEASE_IDLE_MS;

const leases = new Map<string, Promise<Lease>>();
type RemoteCardTarget = Pick<GhostRemoteCardSource, 'deviceId' | 'sessionId' | 'revision'>;

const leaseKey = (remote: RemoteCardTarget, pluginId: string) =>
  JSON.stringify([remote.deviceId, pluginId, remote.sessionId]);

async function invokePlugin<T>(deviceId: string, pluginId: string, actionId: string, input: Record<string, unknown> = {}): Promise<T> {
  const reply = await window.electronAPI.deviceLink.invoke(deviceId, REMOTE_RESOURCE_INVOKE_CHANNEL, [{
    client: { protocolVersion: REMOTE_RESOURCE_PROTOCOL_VERSION, primitives: [PLUGIN_PAGE_PRIMITIVE] },
    collectionId: PLUGIN_COLLECTION,
    resourceRef: { collectionId: PLUGIN_COLLECTION, kind: 'plugin', id: pluginId },
    actionId,
    input,
  }]);
  return (reply as { result?: T } | null)?.result as T;
}

function dropLease(key: string, lease?: Lease): void {
  leases.delete(key);
  stopPolling(key);
  if (lease && isDataOwnerGenerationCurrent(lease.owner) && ![...lease.previewIntents.values()].includes('relay'))
    void invokePlugin(lease.deviceId, lease.pluginId, 'close', { pageId: lease.pageId }).catch(() => {});
}

async function acquireLease(key: string, remote: RemoteCardTarget, pluginId: string): Promise<Lease> {
  const { deviceId, sessionId } = remote;
  const owner = getDataOwnerGeneration();
  for (const [otherKey, pending] of leases) {
    if (otherKey === key) continue;
    void pending.then((lease) => {
      if (leases.get(otherKey) === pending && !pollers.has(otherKey) && (!lease.isCurrent() || leaseIdle(lease))) {
        dropLease(otherKey);
      }
    }, () => {});
  }
  for (let existing = leases.get(key); existing; existing = leases.get(key)) {
    const lease = await existing.catch(() => null);
    if (!isDataOwnerGenerationCurrent(owner)) throw new Error('PLUGIN_PAGE_UNAVAILABLE');
    if (leases.get(key) !== existing) continue;
    if (lease?.isCurrent() && !leaseIdle(lease)) return lease;
    dropLease(key, lease ?? undefined);
  }
  const requestedAt = Date.now();
  const opening: Promise<Lease> = invokePlugin<{ pageId?: unknown }>(deviceId, pluginId, 'open-interaction').then((result) => {
    if (typeof result?.pageId !== 'string') throw new Error('PLUGIN_PAGE_UNAVAILABLE');
    return {
      deviceId, pluginId, sessionId, pageId: result.pageId, usedAt: Date.now(), lastRemoteTouchAt: requestedAt,
      previewIntents: new Map<string, 'relay' | 'handled'>(), owner,
      isCurrent: () => leases.get(key) === opening && isDataOwnerGenerationCurrent(owner),
    };
  });
  leases.set(key, opening);
  opening.catch(() => { if (leases.get(key) === opening) leases.delete(key); });
  return opening;
}

export async function dispatchRemoteTaskShortcut(
  shortcut: RemoteCardTarget & { callId: string; pluginId: string; actionId: string },
  isCurrent: () => boolean,
): Promise<{ ok: boolean }> {
  if (!isCurrent()) return { ok: false };
  try {
    return await dispatchRemote(shortcut.callId, shortcut.pluginId, '', shortcut, shortcut.actionId, {}, isCurrent);
  } catch {
    return { ok: false };
  }
}

async function dispatchRemote(
  callId: string,
  pluginId: string,
  html: string,
  remote: RemoteCardTarget,
  actionId: string,
  input: GhostCardActionInput,
  isCurrent?: () => boolean,
): Promise<{ ok: boolean }> {
  const modelSelection = input.modelSelection;
  const key = leaseKey(remote, pluginId);
  const lease = await acquireLease(key, remote, pluginId);
  if (!lease.isCurrent() || (isCurrent && !isCurrent())) return { ok: false };
  const formKey = input.formValues && !input.formChange ? readGhostCardFormChange(html) : null;
  const requestedAt = Date.now();
  try {
    lease.usedAt = requestedAt;
    await window.electronAPI.deviceLink.invoke(remote.deviceId, REMOTE_RESOURCE_INVOKE_CHANNEL, [{
      client: { protocolVersion: REMOTE_RESOURCE_PROTOCOL_VERSION, primitives: ['plugin-card-actions', 'plugin-card-forms'] },
      collectionId: 'plugin-results',
      resourceRef: { collectionId: 'plugin-results', kind: 'card', id: JSON.stringify([remote.sessionId, callId]) },
      actionId,
      input: {
        revision: remote.revision,
        pageId: lease.pageId,
        ...(input.prompt !== undefined ? { prompt: input.prompt } : {}),
        ...(input.formValues ? { formValues: input.formValues } : {}),
        ...(input.formChange ? { formChange: true } : {}),
        ...(formKey ? { formKey } : {}),
        ...(modelSelection ? { modelSelection } : {}),
        ...(input.mailAttachment ? { mailAttachment: input.mailAttachment } : {}),
      },
    }]);
  } catch {
    if (lease.isCurrent()) dropLease(key, lease);
    refreshRemoteCard(callId);
    return { ok: false };
  }
  lease.lastRemoteTouchAt = Math.max(lease.lastRemoteTouchAt, requestedAt);
  lease.usedAt = Date.now();
  if (lease.isCurrent()) startPolling(key, lease, callId);
  return { ok: true };
}

export type RemoteCardPrompt =
  | { kind: 'confirm'; callId: string; confirm: PluginPageConfirm }
  | { kind: 'model'; callId: string; request: PluginModelPickerRequest; remote: Pick<GhostRemoteCardSource, 'deviceId'> };

interface Poller {
  lease: Lease;
  callId: string;
  promptUntil: number;
  schedule?: (delay?: number) => void;
  dispose?: () => void;
  timer?: ReturnType<typeof setTimeout>;
  prompt?: RemoteCardPrompt;
  answered: Set<string>;
  seenNotices: Set<string>;
}

const pollers = new Map<string, Poller>();
const promptListeners = new Set<() => void>();

function currentDocumentLocale(): string {
  return (typeof document !== 'undefined' && document.documentElement?.lang)
    || (typeof navigator !== 'undefined' && navigator.language)
    || 'en';
}

function isCardInteractionCurrent(lease: Lease): boolean {
  return lease.isCurrent() && isRemoteCardSessionRetained(lease.deviceId, lease.sessionId);
}

function showRemoteCardNoticeToasts(
  pluginId: string,
  identity: RemoteCardIdentity | null,
  notices: ReadonlyArray<{ text: string; tone?: unknown }>,
): void {
  const source = identity
    ? { name: identity.name, ...(identity.icon ? { iconDataUrl: identity.icon } : {}) }
    : { name: parsePluginInstanceId(pluginId)?.ghostId ?? pluginId };
  for (const notice of notices) {
    const text = notice.text.trim();
    if (!text) continue;
    const tone =
      notice.tone === 'success' || notice.tone === 'warning' || notice.tone === 'error'
        ? notice.tone
        : 'info';
    toast[tone](text, {
      ...(tone === 'error' ? {} : { duration: text.length <= 24 ? 3000 : 6000 }),
      source,
    });
  }
}

function deliverRemoteCardNotices(
  lease: Lease,
  notices: ReadonlyArray<{ text: string; tone?: unknown }>,
  display: (deliver: () => void) => void,
): void {
  void readRemoteCardIdentity(lease.deviceId, lease.sessionId, lease.pluginId, currentDocumentLocale()).then((identity) => {
    display(() => showRemoteCardNoticeToasts(lease.pluginId, identity, notices));
  });
}

function notifyPrompts(): void {
  for (const listener of [...promptListeners]) listener();
}

function stopPolling(key: string): void {
  const poller = pollers.get(key);
  if (!poller) return;
  if (poller.timer) clearTimeout(poller.timer);
  pollers.delete(key);
  poller.dispose?.();
  if (poller.prompt) notifyPrompts();
}

function startPolling(key: string, lease: Lease, callId: string): void {
  const existing = pollers.get(key);
  if (existing && existing.lease === lease) {
    const wasIdle = Date.now() >= existing.promptUntil;
    existing.callId = callId;
    existing.promptUntil = Math.max(existing.promptUntil, Date.now() + PROMPT_WINDOW_MS);
    if (wasIdle) existing.schedule?.(POLL_INTERVAL_MS / 2);
    return;
  }
  stopPolling(key);
  const poller: Poller = {
    lease,
    callId,
    promptUntil: Date.now() + PROMPT_WINDOW_MS,
    answered: new Set(),
    seenNotices: new Set(),
  };
  pollers.set(key, poller);
  let windowHidden = isWindowHidden();
  let inFlight = false;
  const deferredNotices: Array<() => void> = [];
  const visible = () => !windowHidden && document.visibilityState !== 'hidden';
  const active = () => pollers.get(key) === poller;
  const deadline = () => Math.max(poller.promptUntil, lease.usedAt + LEASE_IDLE_MS, lease.previewUntil ?? 0);
  const current = () => isCardInteractionCurrent(lease);
  const whenVisible = (deliver: () => void): void => {
    if (!current()) return;
    if (visible()) deliver();
    else if (active()) {
      if (deferredNotices.length >= 16) deferredNotices.shift();
      deferredNotices.push(() => { if (current()) deliver(); });
    }
  };
  const schedule = (delay?: number) => {
    if (!active()) return;
    if (poller.timer) clearTimeout(poller.timer);
    poller.timer = undefined;
    const now = Date.now();
    const remaining = deadline() - now;
    if (!current() || remaining <= 0) return stopPolling(key);
    if (!visible()) {
      poller.timer = setTimeout(schedule, remaining);
      return;
    }
    for (const deliver of deferredNotices.splice(0)) deliver();
    if (inFlight) return;
    const interval = now < poller.promptUntil ? POLL_INTERVAL_MS : NOTICE_POLL_INTERVAL_MS;
    poller.timer = setTimeout(() => void tick(), Math.min(delay ?? interval, remaining));
  };
  const tick = async () => {
    poller.timer = undefined;
    if (!active()) return;
    if (!current() || Date.now() > deadline()) return stopPolling(key);
    if (!visible()) return schedule();
    const requestedAt = Date.now();
    inFlight = true;
    let result: PluginPagePoll | undefined;
    try {
      result = await invokePlugin<PluginPagePoll>(lease.deviceId, lease.pluginId, 'poll', { pageId: lease.pageId, after: 0 });
      if (result) lease.lastRemoteTouchAt = Math.max(lease.lastRemoteTouchAt, requestedAt);
    } catch {
      if (active()) dropLease(key, lease);
      return;
    } finally {
      inFlight = false;
    }
    if (!active()) return;
    if (!current()) return stopPolling(key);
    const notices = (result?.notifications ?? []).filter((item) => {
      if (!item || typeof item.id !== 'string' || typeof item.text !== 'string') return false;
      if (!item.text.trim() || poller.seenNotices.has(item.id)) return false;
      if (poller.seenNotices.size >= 64) {
        const oldest = poller.seenNotices.values().next().value;
        if (oldest !== undefined) poller.seenNotices.delete(oldest);
      }
      poller.seenNotices.add(item.id);
      return true;
    });
    if (notices.length) whenVisible(() => deliverRemoteCardNotices(lease, notices, whenVisible));
    if (Date.now() > deadline()) return stopPolling(key);
    const intents = result?.intents;
    if (intents) {
      const pendingIds = new Set(intents.map((intent) => intent?.id));
      for (const id of lease.previewIntents.keys()) {
        if (!pendingIds.has(id)) lease.previewIntents.delete(id);
      }
    }
    const preview = intents?.find((intent): intent is PreviewIntent =>
      intent?.kind === 'preview' && typeof intent.id === 'string' && typeof intent.url === 'string'
      && !lease.previewIntents.has(intent.id));
    if (preview) void openRemoteCardPreview(lease, preview);
    const now = Date.now();
    const confirm = result?.confirms?.find((item) => item.expiresAt > now && !poller.answered.has(item.id));
    const request = result?.modelPickers?.find((item) => item.expiresAt > now && !poller.answered.has(item.requestId));
    const next: RemoteCardPrompt | undefined = confirm
      ? { kind: 'confirm', callId: poller.callId, confirm }
      : request
        ? { kind: 'model', callId: poller.callId, request, remote: { deviceId: lease.deviceId } }
        : undefined;
    const id = (prompt?: RemoteCardPrompt) => prompt?.kind === 'confirm' ? prompt.confirm.id : prompt?.request.requestId;
    if (id(next) !== id(poller.prompt)) {
      poller.prompt = next;
      notifyPrompts();
    }
    const expiresAt = next?.kind === 'confirm' ? next.confirm.expiresAt : next?.request.expiresAt;
    if (expiresAt) poller.promptUntil = Math.max(poller.promptUntil, expiresAt);
    schedule();
  };
  const onVisibilityChange = () => schedule(0);
  const unsubscribeOwner = subscribeDataOwnerGeneration(onVisibilityChange);
  const unsubscribeHidden = window.electronAPI.onWindowHiddenChange?.((hidden) => {
    windowHidden = hidden;
    onVisibilityChange();
  });
  document.addEventListener('visibilitychange', onVisibilityChange);
  poller.dispose = () => {
    unsubscribeOwner();
    unsubscribeHidden?.();
    document.removeEventListener('visibilitychange', onVisibilityChange);
    deferredNotices.length = 0;
  };
  poller.schedule = schedule;
  schedule(POLL_INTERVAL_MS / 2);
}

type PreviewIntent = Extract<PluginNativeIntent, { kind: 'preview' }>;

async function openRemoteCardPreview(lease: Lease, intent: PreviewIntent): Promise<void> {
  const { sessionId } = lease;
  const ack = () => {
    if (!isDataOwnerGenerationCurrent(lease.owner)) return;
    void invokePlugin(lease.deviceId, lease.pluginId, 'intent:ack', { pageId: lease.pageId, intentId: intent.id }).catch(() => undefined);
  };
  if (!isCardInteractionCurrent(lease)) return;
  const computer = parsePluginComputerPreviewIntent(intent.computer);
  if (computer) {
    lease.previewIntents.set(intent.id, 'handled');
    const result = await openRemoteComputerPreview({
      deviceId: lease.deviceId, sessionId, pluginId: lease.pluginId, name: intent.ghostName, preview: computer,
      fromCard: { isCurrent: () => isCardInteractionCurrent(lease), tunnelSessionId: computer.sessionId },
    });
    if (result.status !== 'failed' || intent.url === computer.url) {
      ack();
      if (result.status === 'failed' && isCardInteractionCurrent(lease)) toast.error(result.message);
      return;
    }
    if (!isCardInteractionCurrent(lease)) return;
  }
  const destination = classifyRemotePluginPreviewUrl(intent.url);
  lease.previewIntents.set(intent.id, destination === 'loopback' ? 'relay' : 'handled');
  let url: string;
  if (destination === 'loopback') {
    try {
      url = (await window.electronAPI.ghosts.openRemotePreview({
        deviceId: lease.deviceId, pluginId: lease.pluginId, pageId: lease.pageId, intentId: intent.id, url: intent.url,
      })).url;
    } catch {
      ack();
      if (isCardInteractionCurrent(lease)) toast.error(i18n.t('chat.remoteFile.previewFailed'));
      return;
    }
  } else {
    ack();
    if (destination !== 'external') return;
    url = intent.url;
  }
  const outcome = await openPluginPreviewInSidebar(sessionId, url, {
    instanceId: lease.pluginId,
    ownerStamp: { dataOwnerId: lease.owner.dataOwnerId, ownerGeneration: lease.owner.generation },
    remoteCard: destination === 'loopback' ? 'relay' : 'external',
  }, { isCurrent: () => isCardInteractionCurrent(lease) });
  if (destination === 'loopback' && (outcome === 'opened' || outcome === 'routed'))
    lease.previewUntil = Date.now() + PREVIEW_KEEPALIVE_MS;
  if (outcome !== 'opened' || !isCardInteractionCurrent(lease)) return;
  const identity = await readRemoteCardIdentity(lease.deviceId, sessionId, lease.pluginId, currentDocumentLocale()).catch(() => null);
  if (!isCardInteractionCurrent(lease)) return;
  toast.info(i18n.t('chat.ghostPreview.opened'), {
    duration: 3000,
    source: identity
      ? { name: identity.name, ...(identity.icon ? { iconDataUrl: identity.icon } : {}) }
      : { name: intent.ghostName },
  });
}

export function getRemoteCardPrompt(callId: string): RemoteCardPrompt | undefined {
  for (const poller of pollers.values()) if (poller.prompt?.callId === callId) return poller.prompt;
  return undefined;
}

const claimedPrompts = new WeakSet<RemoteCardPrompt>();
export function claimRemoteCardPrompt(prompt: RemoteCardPrompt): boolean {
  if (claimedPrompts.has(prompt)) return false;
  claimedPrompts.add(prompt);
  return true;
}

export function subscribeRemoteCardPrompts(listener: () => void): () => void {
  promptListeners.add(listener);
  return () => { promptListeners.delete(listener); };
}

function pollerFor(prompt: RemoteCardPrompt): [string, Poller] | undefined {
  const expiresAt = prompt.kind === 'confirm' ? prompt.confirm.expiresAt : prompt.request.expiresAt;
  if (expiresAt <= Date.now()) return;
  for (const entry of pollers) {
    const poller = entry[1];
    if (poller.prompt === prompt && isCardInteractionCurrent(poller.lease)) return entry;
  }
  return undefined;
}

function settle(key: string, poller: Poller, answeredId: string): void {
  poller.answered.add(answeredId);
  if (poller.prompt && (poller.prompt.kind === 'confirm' ? poller.prompt.confirm.id : poller.prompt.request.requestId) === answeredId) {
    poller.prompt = undefined;
    notifyPrompts();
  }
  if (pollers.get(key) === poller) {
    const now = Date.now();
    poller.lease.usedAt = now;
    poller.promptUntil = Math.max(poller.promptUntil, now + PROMPT_WINDOW_MS);
    poller.schedule?.();
  }
}

export async function answerRemoteCardConfirm(prompt: Extract<RemoteCardPrompt, { kind: 'confirm' }>, confirmed: boolean): Promise<boolean> {
  const found = pollerFor(prompt);
  if (!found) return false;
  const [key, poller] = found;
  try {
    await invokePlugin(poller.lease.deviceId, poller.lease.pluginId, 'answer', { pageId: poller.lease.pageId, confirmId: prompt.confirm.id, confirmed });
    settle(key, poller, prompt.confirm.id);
    return true;
  } catch {
    settle(key, poller, prompt.confirm.id);
    return false;
  }
}

export async function answerRemoteCardModel(
  prompt: Extract<RemoteCardPrompt, { kind: 'model' }>,
  route: GhostCardModelSelection | null,
): Promise<{ handled: boolean; accepted: boolean }> {
  const found = pollerFor(prompt);
  if (!found) return { handled: false, accepted: false };
  const [key, poller] = found;
  try {
    const result = await invokePlugin<{ handled?: boolean; accepted?: boolean }>(poller.lease.deviceId, poller.lease.pluginId, 'answer-model-picker',
      { pageId: poller.lease.pageId, requestId: prompt.request.requestId, route });
    const answer = { handled: result?.handled === true, accepted: result?.accepted === true };
    if (answer.accepted || !answer.handled) settle(key, poller, prompt.request.requestId);
    return answer;
  } catch {
    settle(key, poller, prompt.request.requestId);
    return { handled: false, accepted: false };
  }
}

export function __resetGhostCardActionsForTest(): void {
  for (const key of [...pollers.keys()]) stopPolling(key);
  leases.clear();
  promptListeners.clear();
  __resetRemoteCardIdentityForTest();
}
