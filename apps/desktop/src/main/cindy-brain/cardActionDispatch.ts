import { parseGhostCardFormValues, readMailCard } from '@cindy/maker-shared/ghost-card-form';
import { ghostCardActionRestoresWorkspace, readGhostCardPendingLabel } from '@cindy/maker-shared/ghost-card-action';
import type { MailAttachmentUpload, PreparedMailAttachment, prepareMailAttachmentUpload } from './mailAttachmentUpload.js';
import {
  GHOST_CARD_ACTION_ID_RE,
  GHOST_CARD_ACTION_PROMPT_MAX_LEN,
  GHOST_CARD_SPAWN_SEP,
  ghostCardDeclaresModelSelect,
  isGhostCardModelSelection,
  type GhostCardModelSelection,
  ghostCardRootCallId,
  ghostInstallApprovalToken,
  type GhostPipeEventPush,
  type InstalledGhost,
} from '../../shared/ghost.js';
import type { CardClick } from './ghostSessionActivity.js';
import { isGhostOwnerScopeUsable, type GhostOwnerScope } from './ghostOwnerScope.js';

export interface CardActionDispatchDeps {
  resolveLiveInfo(callId: string): { ghostId: string; sessionId: string | null } | null;
  resolvePersistedCard(callId: string): Promise<{ ghostId: string; sessionId: string | null; html?: string } | null>;
  reopenForAction(callId: string, info: { ghostId: string; sessionId: string | null }): void;
  getGhost(id: string): InstalledGhost | null;
  isRunning(ghostId: string): boolean;
  wake(ghost: InstalledGhost): Promise<void>;
  sendToGhost(ghostId: string, payload: GhostPipeEventPush): void;
  onDelivered?(ghostId: string, sessionId: string | null): void;
  issueUserActionToken?(ghostId: string, sessionId: string | null): string | null;
  onActivityStart?(key: string, sessionId: string, ghostId: string, click: CardClick): void;
  ownerScope?: GhostOwnerScope;
  now?(): number;
  isModelRouteAvailable?(route: GhostCardModelSelection): Promise<boolean>;
  pickMailAttachment?(inline: boolean, sessionId: string): Promise<PreparedMailAttachment | null>;
  prepareMailUpload?: typeof prepareMailAttachmentUpload;
  pending?: {
    isLocked(callId: string): boolean;
    begin(input: { callId: string; spawnCallId: string; ghostId: string; sessionId: string | null; actionId: string; label?: string }): string;
    markDelivered(callId: string, clickId: string): void;
    cancel(callId: string, clickId: string): void;
    acknowledge?(ghostId: string, reply: { clickId: string; status: 'accepted' | 'rejected' }): unknown;
    holdForRestore?(ghostId: string, clickId: string): unknown;
    releaseRestoreHold?(callId: string, clickId: string, label?: string): void;
  };
  prepareWorkspaceRestore?(sessionId: string): Promise<(() => Promise<boolean>) | null>;
  restoringWorkspaceLabel?(): string;
  log?: {
    info: (msg: string, meta?: Record<string, unknown>) => void;
    warn: (msg: string, meta?: Record<string, unknown>) => void;
  };
}

const MAX_CALL_ID_LEN = 128;

export type CardActionResult =
  | { ok: true }
  | { ok: false; reason: string };

type DispatchArgs = [
  callId: unknown, actionId: unknown, prompt?: unknown, mobilePageId?: string, formValues?: unknown,
  change?: boolean, upload?: MailAttachmentUpload, modelSelection?: unknown,
];

export class GhostCardActionDispatcher {
  constructor(private readonly deps: CardActionDispatchDeps) {}

  private now(): number {
    return this.deps.now?.() ?? Date.now();
  }

  dispatch(...args: DispatchArgs): Promise<CardActionResult> {
    return new Promise((resolve, reject) => {
      this.run(() => resolve({ ok: true }), ...args).then(resolve, reject);
    });
  }

  private async run(answerBeforeRestore: () => void, callId: unknown, actionId: unknown, prompt?: unknown, mobilePageId?: string, formValues?: unknown, change = false, upload?: MailAttachmentUpload, modelSelection?: unknown): Promise<CardActionResult> {
    if (modelSelection !== undefined && (change || upload || !isGhostCardModelSelection(modelSelection))) {
      return { ok: false, reason: 'bad-model-selection' };
    }
    const fields = formValues === undefined ? undefined : parseGhostCardFormValues(formValues);
    if (fields === null || (change && !fields)) return { ok: false, reason: 'bad-form-values' };
    if (typeof callId !== 'string' || callId.length === 0 || callId.length > MAX_CALL_ID_LEN) {
      return { ok: false, reason: 'bad-call-id' };
    }
    if (typeof actionId !== 'string' || !GHOST_CARD_ACTION_ID_RE.test(actionId)) {
      return { ok: false, reason: 'bad-action-id' };
    }
    let promptText: string | undefined;
    if (prompt !== undefined && prompt !== null && prompt !== '') {
      if (typeof prompt !== 'string' || prompt.length > GHOST_CARD_ACTION_PROMPT_MAX_LEN) {
        return { ok: false, reason: 'bad-prompt' };
      }
      const trimmed = prompt.trim();
      if (trimmed.length > 0) promptText = trimmed;
    }

    let capturedOwner: unknown;
    if (this.deps.ownerScope) {
      try {
        capturedOwner = this.deps.ownerScope.capture();
      } catch {
        return { ok: false, reason: 'owner-boundary' };
      }
      if (!isGhostOwnerScopeUsable(this.deps.ownerScope, capturedOwner)) {
        return { ok: false, reason: 'owner-boundary' };
      }
    }

    const ownerUsable = (): boolean =>
      isGhostOwnerScopeUsable(this.deps.ownerScope, capturedOwner);
    const rejectStaleOwner = (ghostId?: string): CardActionResult => {
      if (ghostId) this.deps.ownerScope?.onInvalidated?.(ghostId);
      return { ok: false, reason: 'owner-boundary' };
    };

    let info = this.deps.resolveLiveInfo(callId);
    if (!info) info = await this.deps.resolvePersistedCard(callId);
    if (!ownerUsable()) return rejectStaleOwner(info?.ghostId);
    if (!info) {
      this.deps.log?.warn('card-action rejected: unknown card', { callId });
      return { ok: false, reason: 'unknown-card' };
    }
    const { ghostId, sessionId } = info;

    const ghost = this.deps.getGhost(ghostId);
    if (!ghost || !ghost.enabled) {
      this.deps.log?.warn('card-action rejected: ghost unavailable', { ghostId, callId });
      return { ok: false, reason: 'ghost-unavailable' };
    }
    let mailAction = false;
    let mailAttachment: PreparedMailAttachment['attachment'] | null = null;
    let staged: PreparedMailAttachment | undefined;
    let deliveryFields = fields;
    let attachmentView: ReturnType<typeof readMailCard> = null;
    if (upload && (!mobilePageId || change || !actionId.startsWith('mail:attach:'))) return { ok: false, reason: 'bad-mail-upload' };
    if (actionId.startsWith('mail:')) {
      const stored = await this.deps.resolvePersistedCard(callId);
      if (!ownerUsable()) return rejectStaleOwner(ghostId);
      const mail = stored?.html ? readMailCard(stored.html) : null;
      if (ghost.manifest.mail !== true) return { ok: false, reason: 'no-mail-slot' };
      if (!mail || mail.supersededBy || stored?.ghostId !== ghostId) return { ok: false, reason: 'mail-view-expired' };
      const countdownAction = !change && !!mail.pendingSend &&
        (actionId === `mail:cancel:${mail.key}` || actionId === `mail:now:${mail.key}`);
      const cancelPreparingAction = !change && !mail.pendingSend && mail.state === 'sending' && !!mail.cancelLabel &&
        actionId === `mail:cancel:${mail.key}`;
      const expected = change ? 'change' : mail.state === 'sent' && mail.continueLabel ? 'continue' : 'send';
      const attachmentAction = !change && mail.fields.some(f => f.kind === 'mail-attachments') &&
        (actionId === `mail:attach:${mail.key}` || actionId === `mail:image:${mail.key}`);
      const quoteAction = !change && !!mail.addQuoteLabel && ['draft', 'syncing', 'error'].includes(mail.state) && actionId === `mail:quote:${mail.key}`;
      const deleteAction = !change && !!mail.deleteLabel && actionId === `mail:delete:${mail.key}`;
      if (deleteAction && !['draft', 'syncing', 'error'].includes(mail.state)) return { ok: false, reason: 'mail-view-readonly' };
      if (attachmentAction && !['draft', 'syncing', 'error'].includes(mail.state)) return { ok: false, reason: 'mail-view-readonly' };
      if (!countdownAction && !cancelPreparingAction && ((!attachmentAction && !deleteAction && !quoteAction && actionId !== `mail:${expected}:${mail.key}`) || ['sending', 'unconfirmed', 'deleting', 'deleted'].includes(mail.state) ||
          (mail.state === 'sent' && expected !== 'continue'))) return { ok: false, reason: 'mail-view-readonly' };
      if (!countdownAction && !cancelPreparingAction && !deleteAction && expected !== 'continue' && (!fields || Object.keys(fields).length !== mail.fields.length || mail.fields.some(f => !(f.name in fields)))) return { ok: false, reason: 'bad-mail-fields' };
      if (attachmentAction) {
        attachmentView = mail;
        if (!sessionId || (mobilePageId ? (!upload || !this.deps.prepareMailUpload) : !this.deps.pickMailAttachment)) return { ok: false, reason: 'mail-attachment-picker-unavailable' };
        try {
          if (mobilePageId) {
            staged = await this.deps.prepareMailUpload!(upload!, sessionId!);
          } else staged = await this.deps.pickMailAttachment!(actionId.startsWith('mail:image:'), sessionId) ?? undefined;
          mailAttachment = staged?.attachment ?? null;
        }
        catch { return { ok: false, reason: 'mail-attachment-read-failed' }; }
        if (!ownerUsable()) { await staged?.discard(); return rejectStaleOwner(ghostId); }
        if (!mailAttachment) return { ok: true };
      }
      mailAction = ghost.manifest.mail === true;
    }
    if (!ghost.manifest.card && !mailAction) {
      this.deps.log?.warn('card-action rejected: no card capability', { ghostId, callId });
      return { ok: false, reason: 'no-card-slot' };
    }
    let selectedModel: GhostCardModelSelection | undefined;
    if (modelSelection !== undefined) {
      const stored = await this.deps.resolvePersistedCard(callId);
      if (!ownerUsable()) return rejectStaleOwner(ghostId);
      if (stored?.ghostId !== ghostId || !stored.html || !ghostCardDeclaresModelSelect(stored.html, actionId)) {
        return { ok: false, reason: 'no-model-select' };
      }
      const route = { ...(modelSelection as GhostCardModelSelection) };
      let available = false;
      try { available = await this.deps.isModelRouteAvailable?.(route) ?? false; } catch { }
      if (!ownerUsable()) return rejectStaleOwner(ghostId);
      if (!available) return { ok: false, reason: 'model-unavailable' };
      selectedModel = route;
    }

    const pending = change ? undefined : this.deps.pending;
    let pendingLabel: string | undefined;
    let declaredPendingLabel: string | undefined;
    let restoreWorkspace: (() => Promise<boolean>) | null = null;
    if (pending) {
      if (pending.isLocked(callId)) { await staged?.discard(); return { ok: false, reason: 'action-pending' }; }
      const stored = await this.deps.resolvePersistedCard(callId);
      if (!ownerUsable()) { await staged?.discard(); return rejectStaleOwner(ghostId); }
      pendingLabel = stored?.html ? readGhostCardPendingLabel(stored.html, actionId) : undefined;
      declaredPendingLabel = pendingLabel;
      if (sessionId && !mailAction && this.deps.prepareWorkspaceRestore && stored?.html && stored.ghostId === ghostId &&
          stored.sessionId === sessionId && ghostCardActionRestoresWorkspace(stored.html, actionId)) {
        restoreWorkspace = await this.deps.prepareWorkspaceRestore(sessionId).catch(() => null);
        if (!ownerUsable()) return rejectStaleOwner(ghostId);
        if (restoreWorkspace) pendingLabel = this.deps.restoringWorkspaceLabel?.() ?? pendingLabel;
      }
      if (pending.isLocked(callId)) { await staged?.discard(); return { ok: false, reason: 'action-pending' }; }
    }

    this.deps.reopenForAction(callId, { ghostId, sessionId });
    const root = ghostCardRootCallId(callId);
    let spawnCallId = `${root}${GHOST_CARD_SPAWN_SEP}${this.now().toString(36)}`;
    if (spawnCallId.length > MAX_CALL_ID_LEN) spawnCallId = callId;
    if (change || mailAction) spawnCallId = callId;
    if (spawnCallId !== callId) {
      this.deps.reopenForAction(spawnCallId, { ghostId, sessionId });
    }

    const clickId = pending?.begin({ callId, spawnCallId, ghostId, sessionId, actionId, ...(pendingLabel ? { label: pendingLabel } : {}) });
    let delivered = false;
    try {
      try {
        if (restoreWorkspace) {
          if (clickId) pending?.holdForRestore?.(ghostId, clickId);
          answerBeforeRestore();
          const startedAt = this.now();
          const restored = await restoreWorkspace().catch(() => false);
          this.deps.log?.info('card-action workspace restore finished', { ghostId, callId, restored, ms: this.now() - startedAt });
          const live = this.deps.getGhost(ghostId);
          if (!live?.enabled || ghostInstallApprovalToken(live.approval) !== ghostInstallApprovalToken(ghost.approval)) {
            return { ok: false, reason: 'ghost-unavailable' };
          }
        }
        if (!ownerUsable()) { await staged?.discard(); return rejectStaleOwner(ghostId); }
        if (!this.deps.isRunning(ghostId)) {
          await this.deps.wake(ghost);
          if (!ownerUsable()) { await staged?.discard(); return rejectStaleOwner(ghostId); }
        }
        if (attachmentView && mailAttachment) {
          const latest = await this.deps.resolvePersistedCard(callId);
          if (!ownerUsable()) { await staged?.discard(); return rejectStaleOwner(ghostId); }
          const current = latest?.html ? readMailCard(latest.html) : null;
          if (!current || latest?.ghostId !== ghostId || latest.sessionId !== sessionId ||
              current.key !== attachmentView.key || current.supersededBy || !['draft', 'syncing', 'error'].includes(current.state) ||
              current.fields.length !== attachmentView.fields.length || current.fields.some(f => !attachmentView!.fields.some(base => base.name === f.name))) {
            await staged?.discard(); return { ok: false, reason: 'mail-view-expired' };
          }
          const rebased: Record<string, string> = {};
          for (const field of current.fields) {
            const base = attachmentView.fields.find(f => f.name === field.name)!.value;
            const local = fields![field.name];
            if (local !== base && field.value !== base && local !== field.value) {
              await staged?.discard(); return { ok: false, reason: 'mail-view-expired' };
            }
            rebased[field.name] = local !== base ? local : field.value;
          }
          deliveryFields = rebased;
        }
        const userActionToken = change ? null : this.deps.issueUserActionToken?.(ghostId, sessionId) ?? null;
        if (!ownerUsable()) { await staged?.discard(); return rejectStaleOwner(ghostId); }
        this.deps.sendToGhost(ghostId, {
          type: 'event',
          name: 'card-action',
          ...(change ? { formChange: true } : {}),
          ...(mobilePageId ? { mobilePageId } : {}),
          callId,
          actionId,
          ...(sessionId ? { sessionId } : {}),
          ...(userActionToken ? { userActionToken } : {}),
          ...(promptText !== undefined ? { prompt: promptText } : {}),
          ...(deliveryFields ? { formValues: deliveryFields } : {}),
          ...(mailAttachment ? { mailAttachment } : {}),
          ...(selectedModel ? { modelSelection: selectedModel } : {}),
          spawnCallId,
          ...(clickId ? { clickId } : {}),
          ts: this.now(),
        });
        delivered = true;
        if (clickId) pending?.markDelivered(callId, clickId);
        try { staged?.accepted(); } catch { }
      } catch (err) {
        await staged?.discard();
        this.deps.log?.warn('card-action deliver failed', {
          ghostId,
          callId,
          error: err instanceof Error ? err.message : String(err),
        });
        return { ok: false, reason: 'deliver-failed' };
      }

      if (!change && ownerUsable()) this.deps.onDelivered?.(ghostId, sessionId);

      if (sessionId && !change && ownerUsable()) {
        this.deps.onActivityStart?.(clickId ?? (fields ? callId : spawnCallId), sessionId, ghostId, { callId, spawnCallId, form: !!fields });
      }

      if (!change) this.deps.log?.info('card-action delivered', { ghostId, callId, actionId, spawnCallId });
      return { ok: true };
    } finally {
      if (clickId && restoreWorkspace) pending?.releaseRestoreHold?.(callId, clickId, declaredPendingLabel);
      if (clickId && !delivered) {
        if (restoreWorkspace && pending?.acknowledge) pending.acknowledge(ghostId, { clickId, status: 'rejected' });
        else pending?.cancel(callId, clickId);
      }
    }
  }
}
