import { feishuReplyPolicy } from './feishuGroupPrivacy.js';
import type { AttachmentUpload } from './attachmentUpload.js';
import { randomUUID } from 'node:crypto';
import path from 'node:path';
import { makeTurnEnd, type HookMessage } from '@cindy/slack-hook-protocol';
import type { HookSessionRunner } from './dispatcher';
import type { HookBindingStore } from './bindings';
import { providerForExternalKey } from './providerRouting.js';
import { isSilencedTurnEvent } from '../maker-ipc/turnNotificationState.js';
import { isRelayedChannelTurnSource, type ChannelTurnSource } from '../maker-ipc/channelTurnSignal.js';

export interface OfficialFeishuBackgroundTarget {
  send(text: string, idempotencyKey: string): Promise<void>;
}

export type ResolveOfficialFeishuBackgroundTarget = (
  connectionId: string,
  externalKey: string,
  sessionId: string,
  workingDir: string,
) => Promise<OfficialFeishuBackgroundTarget | null>;

function isFeishuBackgroundSource(source: ChannelTurnSource | undefined): boolean {
  return source === 'other-task' || source === 'provider-wake';
}

export function createBackgroundResults(deps: {
  bindings: HookBindingStore;
  runner: HookSessionRunner;
  owned(sessionId: string): boolean;
  allowed(connectionId: string, workingDir: string): boolean;
  sender(connectionId: string): ((message: HookMessage) => boolean) | undefined;
  resolveFeishuTarget?: ResolveOfficialFeishuBackgroundTarget;
  generation(): number;
  upload?(connectionId: string): AttachmentUpload | undefined;
  log: { warn(message: string): void };
}) {
  const watches = new Map<string, { cancel(): void; active: boolean }>();
  return {
    start(sessionId: string, workingDir: string, source?: ChannelTurnSource) {
      if (deps.owned(sessionId) || watches.has(sessionId) || !deps.runner.watchContinuation) return;
      const bound = deps.bindings.findBySession?.(sessionId) ?? [];
      const targets = bound.filter(({ connectionId, externalKey }) => {
        const provider = providerForExternalKey(externalKey);
        return (provider === 'telegram' || provider === 'slack') && deps.allowed(connectionId, workingDir);
      });
      const senders = targets.map((target) => ({ ...target, send: deps.sender(target.connectionId) })).filter((t) => t.send);
      const feishuTargets = deps.resolveFeishuTarget && isFeishuBackgroundSource(source)
        ? bound.filter(({ externalKey }) => providerForExternalKey(externalKey) === 'feishu' && !feishuReplyPolicy(externalKey))
        : [];
      if (!senders.length && !feishuTargets.length) return;
      const generation = deps.generation();
      const state = { cancel: () => {}, active: true };
      watches.set(sessionId, state);
      const detach = () => { if (watches.get(sessionId) === state) watches.delete(sessionId); };
      let relay: 'all' | 'failure' | 'none' | null = null;
      let feishuRelay: 'all' | 'failure' | 'none' | null = null;
      const single = senders.length === 1 ? senders[0] : null;
      const upload = single && deps.upload?.(single.connectionId);
      const expectedDir = path.resolve(workingDir);
      state.cancel = deps.runner.watchContinuation({
        ...(single ? { source: { im: providerForExternalKey(single.externalKey) === 'slack' ? 'slack' : 'telegram' } } : {}),
        ...(upload && single ? {
          uploadAttachment: Object.defineProperty<AttachmentUpload>((file, progress, check, signal) => upload(file, progress, () => {
            check?.();
            if (relay !== 'all' || !state.active || generation !== deps.generation() ||
                deps.sender(single.connectionId) !== single.send || !deps.allowed(single.connectionId, workingDir) ||
                deps.bindings.get(single.connectionId, single.externalKey) !== sessionId) throw new Error('STALE_UPLOAD');
          }, signal), 'maxBytes', { get: () => upload.maxBytes }),
        } : {}),
        sessionId, workingDir,
        isDirAuthorized: (dir) => senders.some((t) => deps.allowed(t.connectionId, dir))
          || (feishuTargets.length > 0 && path.resolve(dir) === expectedDir),
        onClaim() {}, onProgress() {},
        onSettling(origin, completion) {
          const silenced = isSilencedTurnEvent(sessionId, completion ?? { turnOrigin: origin });
          relay ??= silenced
            ? 'failure'
            : origin?.kind === 'scheduler' || isRelayedChannelTurnSource(source) ? 'all' : 'none';
          feishuRelay ??= origin?.kind === 'scheduler'
            ? 'none'
            : silenced
              ? 'failure'
              : isFeishuBackgroundSource(source) ? 'all' : 'none';
          detach();
        },
        onAbandon: () => { state.active = false; detach(); },
        onEnd(outcome) {
          detach();
          if (!state.active || generation !== deps.generation()) return;
          const sendSessionResult = senders.length > 0
            && (relay === 'all' || (relay === 'failure' && outcome.status === 'error'))
            && Boolean(outcome.finalText.trim() || outcome.errorMessage || outcome.attachments?.length);
          const feishuText = outcome.finalText.trim()
            || (outcome.status === 'error' ? outcome.errorMessage?.trim() ?? '' : '');
          const sendFeishuResult = feishuTargets.length > 0
            && (feishuRelay === 'all' || (feishuRelay === 'failure' && outcome.status === 'error'))
            && feishuText.length > 0;
          if (!sendSessionResult && !sendFeishuResult) return;
          state.active = false;
          if (sendSessionResult) {
            for (const target of senders) {
              if (deps.sender(target.connectionId) !== target.send ||
                  !deps.allowed(target.connectionId, workingDir) ||
                  deps.bindings.get(target.connectionId, target.externalKey) !== sessionId) continue;
              try { target.send?.(makeTurnEnd({
                background: true, requestId: randomUUID(), externalKey: target.externalKey, sessionId,
                status: outcome.status, finalText: outcome.finalText, errorMessage: outcome.errorMessage,
                usage: { durationMs: outcome.durationMs },
                ...(outcome.attachments ? { attachments: outcome.attachments } : {}),
              })); } catch { deps.log.warn('background session result could not be sent'); }
            }
          }
          if (sendFeishuResult && deps.resolveFeishuTarget) {
            const resolveTarget = deps.resolveFeishuTarget;
            for (const target of feishuTargets) {
              if (deps.bindings.get(target.connectionId, target.externalKey) !== sessionId) continue;
              const idempotencyKey = randomUUID();
              void resolveTarget(target.connectionId, target.externalKey, sessionId, workingDir)
                .then(async (resolved) => {
                  if (!resolved || generation !== deps.generation() || feishuReplyPolicy(target.externalKey)
                    || deps.bindings.get(target.connectionId, target.externalKey) !== sessionId) return;
                  await resolved.send(feishuText, idempotencyKey);
                })
                .catch(() => { deps.log.warn('background feishu result could not be sent'); });
            }
          }
        },
      });
    },
    cancel(sessionId: string) {
      const state = watches.get(sessionId);
      if (!state) return;
      state.active = false;
      watches.delete(sessionId);
      state.cancel();
    },
    clear() {
      for (const state of watches.values()) { state.active = false; state.cancel(); }
      watches.clear();
    },
  };
}
