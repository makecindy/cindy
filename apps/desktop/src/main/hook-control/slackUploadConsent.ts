import type { SlackUploadConsent, SlackUploadConsentResult } from '@cindy/mcps';
import type { BindUpdatePayload } from '@cindy/slack-hook-protocol';
import type { DeviceAuthorizationHandle, DeviceAuthorizationInput } from '../plugin-oauth/deviceCard.js';
import type { HookControlManager } from './manager.js';

function authorizeAddress(value: string | null | undefined, team: string) {
  if (!value || !URL.canParse(value)) return null;
  const url = new URL(value);
  return url.origin === 'https://slack.com' &&
    !url.username &&
    !url.password &&
    url.pathname === '/oauth/v2/authorize' &&
    url.searchParams.get('team') === team &&
    url.searchParams.has('state') &&
    url.searchParams.get('user_scope')?.split(',').includes('files:write')
    ? url.href
    : null;
}

export class SlackUploadAuthorizer {
  private active?: { update(payload: BindUpdatePayload): void; cancel(): void };
  onUpdate(payload: BindUpdatePayload) {
    this.active?.update(payload);
  }
  cancel() {
    this.active?.cancel();
  }

  async request(
    input: SlackUploadConsent,
    manager: Pick<HookControlManager, 'snapshot' | 'callSlackTool' | 'cancelPendingBind'>,
    open: (card: DeviceAuthorizationInput, team: string) => DeviceAuthorizationHandle,
  ): Promise<SlackUploadConsentResult> {
    const { teamId, slackUserId, sessionId, signal } = input;
    if (this.active || signal.aborted || !input.current()) return 'unavailable';
    // A reconnect can replay the existing link before the retried tool call.
    // The scoped server request below still has to acknowledge this subject.
    const pending = manager.snapshot().pendingBind;
    let url: string | null = null;
    if (pending?.state === 'pending') {
      if (pending.purpose !== 'communications' || pending.teamId !== teamId) return 'unavailable';
      url = authorizeAddress(pending.authorizeUrl, teamId);
      if (!url) return 'unavailable';
    }
    const subject = () =>
      manager
        .snapshot()
        .bindings.find(
          (b) => b.teamId === teamId && b.slackUserId === slackUserId && b.communicationsEnabled,
        );
    if (!subject()) return 'unavailable';
    let card: DeviceAuthorizationHandle | undefined;
    let resolve!: (result: boolean) => void;
    const completed = new Promise<boolean>((done) => {
      resolve = done;
    });
    const lifetime = new AbortController();
    let accepted = false;
    let confirmed = false;
    let opened = false;
    let begun = false;
    let reason: SlackUploadConsentResult = 'cancelled';
    const cancel = () => {
      if (lifetime.signal.aborted) return;
      lifetime.abort();
      if (accepted && url && manager.snapshot().pendingBind?.authorizeUrl === url)
        manager.cancelPendingBind();
      resolve(false);
    };
    const assertCurrent = () => {
      signal.throwIfAborted();
      lifetime.signal.throwIfAborted();
      if (
        !input.current() ||
        !subject() ||
        (!confirmed && manager.snapshot().pendingBind?.authorizeUrl !== url)
      )
        throw new Error('AUTH_CHANGED');
    };
    const show = () => {
      if (!accepted || !url || card || lifetime.signal.aborted) return;
      try {
        assertCurrent();
        card = open(
          {
            ghost: { id: 'cindy_slack', name: 'Slack' },
            sessionId,
            url,
            signal: lifetime.signal,
            assertCurrent,
            onBegin: () => {
              begun = true;
            },
            cancel,
          },
          subject()!.teamName ?? teamId,
        );
        void card.opened.then(() => {
          opened = true;
          if (confirmed) resolve(true);
        }, cancel);
      } catch {
        cancel();
      }
    };
    this.active = {
      cancel,
      update: (payload) => {
        if (payload.state === 'none' || (payload.state === 'revoked' && payload.teamId === teamId)) {
          cancel();
          return;
        }
        if (payload.purpose !== 'communications' || payload.teamId !== teamId) return;
        if (payload.state === 'pending') {
          const next = authorizeAddress(payload.authorizeUrl, teamId);
          if (!next || (url && url !== next)) {
            reason = 'unavailable';
            cancel();
            return;
          }
          url = next;
          show();
        } else if (payload.state === 'confirmed' && begun && card && payload.slackUserId === slackUserId) {
          confirmed = true;
          if (opened) resolve(true);
        } else {
          reason =
            payload.state === 'confirmed'
              ? 'account_changed'
              : payload.state === 'denied' || payload.state === 'expired'
                ? payload.state
                : 'unavailable';
          cancel();
        }
      },
    };
    const timer = setTimeout(() => {
      reason = 'expired';
      cancel();
    }, 10 * 60_000);
    timer.unref?.();
    signal.addEventListener('abort', cancel, { once: true });
    let ok = false;
    try {
      const r = await manager.callSlackTool('callTool', { name: 'cindy_request_file_upload_access' }, teamId);
      if (!r.ok) return 'unavailable';
      if (lifetime.signal.aborted) return reason;
      const result = r.result as { status?: string; teamId?: string; scope?: string } | null;
      if (result?.status === 'already_authorized') return 'authorized'; // Caller rechecks the live subject and scopes.
      if (
        result?.status !== 'authorization_required' ||
        result.teamId !== teamId ||
        result.scope !== 'files:write'
      )
        return 'unavailable';
      accepted = true;
      show();
      if (!(await completed)) return reason;
      const check = await manager.callSlackTool('status', undefined, teamId);
      const live = check.ok
        ? (check.result as {
            teamId?: string;
            slackUserId?: string;
            scopes?: unknown;
            communicationsEnabled?: boolean;
          } | null)
        : null;
      if (lifetime.signal.aborted) return reason;
      ok =
        !signal.aborted &&
        input.current() &&
        !!subject() &&
        live?.teamId === teamId &&
        live.slackUserId === slackUserId &&
        live.communicationsEnabled === true &&
        Array.isArray(live.scopes) &&
        live.scopes.includes('files:write');
      return ok ? 'authorized' : 'account_changed';
    } finally {
      clearTimeout(timer);
      signal.removeEventListener('abort', cancel);
      this.active = undefined;
      card?.finish(ok);
      if (!ok) cancel();
    }
  }
}
