import {
  PLUGIN_COLLECTION,
  PLUGIN_PAGE_PRIMITIVE,
  REMOTE_RESOURCE_INVOKE_CHANNEL,
  REMOTE_RESOURCE_PROTOCOL_VERSION,
  type PluginModelPickerRequest,
  type PluginPageConfirm,
  type PluginPagePoll,
} from '@cindy/device-link';
import { readGhostCardFormChange } from '@cindy/maker-shared/ghost-card-form';
import { getDataOwnerGeneration, isDataOwnerGenerationCurrent } from '@/contexts/dataOwnerGeneration';
import { isWindowHidden } from '@/lib/hiddenAnimationGate';
import { toast } from '@/lib/toast';
import type { GhostCardModelSelection } from '../../shared/ghost';
import { parsePluginInstanceId } from '../../shared/pluginIdentity';
import { getGhostCardEntry, isRemoteCardSessionRetained, isUnloadedRemoteCard, refreshRemoteCard, type GhostRemoteCardSource } from './ghostCardStore';
import {
  __resetRemoteCardIdentityForTest,
  getCachedRemoteCardIdentity,
  readRemoteCardIdentity,
  type RemoteCardIdentity,
} from './useRemoteCardIdentity';

export interface GhostCardActionInput {
  prompt?: string;
  formValues?: Record<string, string>;
  formChange?: boolean;
  modelSelection?: GhostCardModelSelection;
  mailAttachment?: { url: string; name: string };
}

export async function dispatchGhostCardAction(
  callId: string,
  actionId: string,
  input: GhostCardActionInput = {},
): Promise<{ ok: boolean }> {
  const entry = getGhostCardEntry(callId);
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
    return await (api.dispatchCardAction as (...values: unknown[]) => Promise<{ ok: boolean }>)(callId, actionId, ...args);
  } catch {
    return { ok: false };
  }
}

const LEASE_IDLE_MS = 90_000;
const PROMPT_WINDOW_MS = 20_000;
const POLL_INTERVAL_MS = 1_000;
const NOTICE_POLL_INTERVAL_MS = 5_000;

interface Lease {
  deviceId: string;
  pluginId: string;
  pageId: string;
  usedAt: number;
  owner: ReturnType<typeof getDataOwnerGeneration>;
}

const leases = new Map<string, Promise<Lease>>();
const leaseKey = (deviceId: string, pluginId: string) => `${deviceId}\n${pluginId}`;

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
  if (lease && isDataOwnerGenerationCurrent(lease.owner))
    void invokePlugin(lease.deviceId, lease.pluginId, 'close', { pageId: lease.pageId }).catch(() => {});
}

async function acquireLease(deviceId: string, pluginId: string): Promise<Lease> {
  const key = leaseKey(deviceId, pluginId);
  const existing = leases.get(key);
  if (existing) {
    const lease = await existing.catch(() => null);
    if (lease && leases.get(key) === existing && isDataOwnerGenerationCurrent(lease.owner) && Date.now() - lease.usedAt < LEASE_IDLE_MS) return lease;
    if (leases.get(key) === existing) dropLease(key, lease ?? undefined);
  }
  const owner = getDataOwnerGeneration();
  const opening = invokePlugin<{ pageId?: unknown }>(deviceId, pluginId, 'open-interaction').then((result) => {
    if (typeof result?.pageId !== 'string') throw new Error('PLUGIN_PAGE_UNAVAILABLE');
    return { deviceId, pluginId, pageId: result.pageId, usedAt: Date.now(), owner };
  });
  leases.set(key, opening);
  opening.catch(() => { if (leases.get(key) === opening) leases.delete(key); });
  return opening;
}

async function dispatchRemote(
  callId: string,
  pluginId: string,
  html: string,
  remote: GhostRemoteCardSource,
  actionId: string,
  input: GhostCardActionInput,
): Promise<{ ok: boolean }> {
  const modelSelection = input.modelSelection;
  const key = leaseKey(remote.deviceId, pluginId);
  const lease = await acquireLease(remote.deviceId, pluginId);
  const formKey = input.formValues && !input.formChange ? readGhostCardFormChange(html) : null;
  try {
    lease.usedAt = Date.now();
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
    if ((await leases.get(key)?.catch(() => null)) === lease) dropLease(key, lease);
    refreshRemoteCard(callId);
    return { ok: false };
  }
  lease.usedAt = Date.now();
  startPolling(key, lease, callId, remote.sessionId);
  return { ok: true };
}

export type RemoteCardPrompt =
  | { kind: 'confirm'; callId: string; confirm: PluginPageConfirm }
  | { kind: 'model'; callId: string; request: PluginModelPickerRequest; remote: Pick<GhostRemoteCardSource, 'deviceId'> };

interface Poller {
  lease: Lease;
  callId: string;
  sessionId: string;
  promptUntil: number;
  wake?: () => void;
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

function canReadCardInteraction(lease: Lease, sessionId: string): boolean {
  return isDataOwnerGenerationCurrent(lease.owner)
    && document.visibilityState !== 'hidden' && !isWindowHidden()
    && isRemoteCardSessionRetained(lease.deviceId, sessionId);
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
  sessionId: string,
  notices: ReadonlyArray<{ text: string; tone?: unknown }>,
): void {
  const locale = currentDocumentLocale();
  const cached = getCachedRemoteCardIdentity(lease.deviceId, sessionId, lease.pluginId, locale);
  if (cached) {
    showRemoteCardNoticeToasts(lease.pluginId, cached, notices);
    return;
  }
  void readRemoteCardIdentity(lease.deviceId, sessionId, lease.pluginId, locale).then((identity) => {
    if (!canReadCardInteraction(lease, sessionId)) return;
    showRemoteCardNoticeToasts(lease.pluginId, identity, notices);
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
  if (poller.prompt) notifyPrompts();
}

function startPolling(key: string, lease: Lease, callId: string, sessionId: string): void {
  const existing = pollers.get(key);
  if (existing && existing.lease === lease) {
    const wasIdle = Date.now() >= existing.promptUntil;
    existing.callId = callId;
    existing.sessionId = sessionId;
    existing.promptUntil = Date.now() + PROMPT_WINDOW_MS;
    if (wasIdle) existing.wake?.();
    return;
  }
  stopPolling(key);
  const poller: Poller = {
    lease,
    callId,
    sessionId,
    promptUntil: Date.now() + PROMPT_WINDOW_MS,
    answered: new Set(),
    seenNotices: new Set(),
  };
  pollers.set(key, poller);
  const canPoll = () => canReadCardInteraction(lease, poller.sessionId);
  const deadline = () => Math.max(poller.promptUntil, lease.usedAt + LEASE_IDLE_MS);
  const tick = async () => {
    poller.timer = undefined;
    if (pollers.get(key) !== poller) return;
    if (!canPoll() || Date.now() > deadline()) return stopPolling(key);
    let result: PluginPagePoll | undefined;
    try {
      result = await invokePlugin<PluginPagePoll>(lease.deviceId, lease.pluginId, 'poll', { pageId: lease.pageId, after: 0 });
    } catch {
      if (pollers.get(key) === poller) dropLease(key, lease);
      return;
    }
    if (pollers.get(key) !== poller) return;
    if (!canPoll()) return stopPolling(key);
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
    if (notices.length) deliverRemoteCardNotices(lease, poller.sessionId, notices);
    const confirm = result?.confirms?.find((item) => !poller.answered.has(item.id));
    const request = result?.modelPickers?.find((item) => !poller.answered.has(item.requestId));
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
    const now = Date.now();
    const remaining = deadline() - now;
    if (remaining <= 0) return stopPolling(key);
    const interval = now < poller.promptUntil ? POLL_INTERVAL_MS : NOTICE_POLL_INTERVAL_MS;
    poller.timer = setTimeout(() => void tick(), Math.min(interval, remaining));
  };
  poller.wake = () => {
    if (!poller.timer) return;
    clearTimeout(poller.timer);
    poller.timer = setTimeout(() => void tick(), POLL_INTERVAL_MS / 2);
  };
  poller.timer = setTimeout(() => void tick(), POLL_INTERVAL_MS / 2);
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
  for (const entry of pollers) if (entry[1].prompt === prompt) return entry;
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
