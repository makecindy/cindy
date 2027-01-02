import type { SlackUploadConsent, SlackUploadConsentResult } from '@cindy/mcps';
import type { BindUpdatePayload } from '@cindy/slack-hook-protocol';
import type {
  RetryableAuthorizationHandle,
  RetryableAuthorizationInput,
} from '../plugin-oauth/deviceCard.js';
import type { HookControlManager } from './manager.js';

const CARD_IDLE_MS = 10 * 60_000;
const LINK_WAIT_MS = 15_000;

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

type CancelCause = 'card' | 'task' | 'connection' | 'idle' | 'update';
export type SlackUploadConsentEvent =
  | 'link_expired'
  | 'link_requested'
  | 'attempt_ended'
  | `cancelled_by_${CancelCause}`
  | `result_${SlackUploadConsentResult}`;

export class SlackUploadAuthorizer {
  private active?: { update(payload: BindUpdatePayload): void; cancel(): void };
  private bindOwnerSeq = 0;
  constructor(private readonly trace: (event: SlackUploadConsentEvent) => void = () => {}) {}
  onUpdate(payload: BindUpdatePayload) {
    this.active?.update(payload);
  }
  cancel() {
    this.active?.cancel();
  }

  async request(
    input: SlackUploadConsent,
    manager: Pick<
      HookControlManager,
      'snapshot' | 'callSlackTool' | 'cancelPendingBind' | 'renewPendingBind'
    >,
    open: (card: RetryableAuthorizationInput, team: string) => RetryableAuthorizationHandle,
  ): Promise<SlackUploadConsentResult> {
    const { teamId, slackUserId, sessionId, signal } = input;
    if (this.active || signal.aborted || !input.current()) return 'unavailable';
    const pendingAddress = () => {
      const pending = manager.snapshot().pendingBind;
      if (pending?.state !== 'pending') return null;
      const address =
        pending.purpose === 'communications' && pending.teamId === teamId
          ? authorizeAddress(pending.authorizeUrl, teamId)
          : null;
      if (!address) throw new Error('SLACK_AUTHORIZATION_BUSY');
      return address;
    };
    let url: string | null;
    try {
      url = pendingAddress();
    } catch {
      return 'unavailable';
    }
    const subject = () =>
      manager
        .snapshot()
        .bindings.find(
          (b) => b.teamId === teamId && b.slackUserId === slackUserId && b.communicationsEnabled,
        );
    if (!subject()) return 'unavailable';
    let card: RetryableAuthorizationHandle | undefined;
    let resolve!: (result: boolean) => void;
    const completed = new Promise<boolean>((done) => {
      resolve = done;
    });
    const lifetime = new AbortController();
    let deliverLink: ((address: string | null) => void) | undefined;
    let accepted = false;
    let myBindSeq = 0;
    const claimBindOwnership = () => {
      if (myBindSeq === 0) myBindSeq = ++this.bindOwnerSeq;
    };
    let confirmed = false;
    let opening = false;
    let begun = false;
    let refreshing: Promise<string | null> | undefined;
    let reason: SlackUploadConsentResult = 'cancelled';
    const release = () => {
      if (lifetime.signal.aborted) return;
      lifetime.abort();
      if (accepted && url && manager.snapshot().pendingBind?.authorizeUrl === url)
        manager.cancelPendingBind();
      if (accepted && refreshing) {
        const pendingRefresh = refreshing;
        deliverLink?.(null);
        void pendingRefresh
          .catch(() => {})
          .then(() => {
            if (this.bindOwnerSeq !== myBindSeq || confirmed) return;
            const bind = manager.snapshot().pendingBind;
            if (
              bind?.state === 'pending' &&
              bind.purpose === 'communications' &&
              bind.teamId === teamId &&
              bind.intent !== 'rebind' &&
              authorizeAddress(bind.authorizeUrl, teamId)
            ) {
              manager.cancelPendingBind();
            }
          });
      }
      resolve(false);
    };
    const cancel = (cause: CancelCause) => {
      if (!lifetime.signal.aborted) this.trace(`cancelled_by_${cause}`);
      release();
    };
    const fail = (result: SlackUploadConsentResult, cause: CancelCause) => {
      if (!lifetime.signal.aborted) reason = result;
      cancel(cause);
    };
    let idle: ReturnType<typeof setTimeout> | undefined;
    const waitForUser = () => {
      clearTimeout(idle);
      idle = setTimeout(() => fail('expired', 'idle'), CARD_IDLE_MS);
      idle.unref?.();
    };
    const assertCurrent = () => {
      signal.throwIfAborted();
      lifetime.signal.throwIfAborted();
      if (!input.current() || !subject()) throw new Error('AUTH_CHANGED');
    };
    const requestAccess = async () => {
      const r = await manager.callSlackTool(
        'callTool',
        { name: 'cindy_request_file_upload_access' },
        teamId,
      );
      if (!r.ok) return null;
      const result = r.result as { status?: string; teamId?: string; scope?: string } | null;
      if (result?.status === 'already_authorized') return result.status;
      return result?.status === 'authorization_required' &&
        result.teamId === teamId &&
        result.scope === 'files:write'
        ? result.status
        : null;
    };
    const freshAddress = async () => {
      this.trace('link_requested');
      let timer: ReturnType<typeof setTimeout> | undefined;
      const link = new Promise<string | null>((done) => {
        deliverLink = done;
        timer = setTimeout(() => done(null), LINK_WAIT_MS);
      });
      try {
        const status = await requestAccess();
        if (status === 'already_authorized') {
          confirmed = true;
          return null;
        }
        const address = status && (await link);
        if (!address) throw new Error('SLACK_AUTHORIZATION_LINK_UNAVAILABLE');
        return address;
      } finally {
        clearTimeout(timer);
        deliverLink = undefined;
      }
    };
    const address = async () => {
      url = pendingAddress();
      if (url && manager.renewPendingBind(url)) return url;
      refreshing ??= freshAddress().finally(() => {
        refreshing = undefined;
      });
      return refreshing;
    };
    const settleAttempt = () => {
      opening = false;
      if (confirmed) resolve(true);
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
              opening = true;
              waitForUser();
            },
            cancel: () => cancel('card'),
            attempts: {
              address,
              opened: settleAttempt,
              ended: () => {
                this.trace('attempt_ended');
                settleAttempt();
              },
            },
          },
          subject()!.teamName ?? teamId,
        );
      } catch {
        cancel('card');
      }
    };
    this.active = {
      cancel: () => fail('unavailable', 'connection'),
      update: (payload) => {
        if (payload.state === 'none' || (payload.state === 'revoked' && payload.teamId === teamId)) {
          cancel('update');
          return;
        }
        if (payload.purpose !== 'communications' || payload.teamId !== teamId) return;
        if (payload.state === 'pending') {
          const next = authorizeAddress(payload.authorizeUrl, teamId);
          if (!next || (url && url !== next)) {
            fail('unavailable', 'update');
            return;
          }
          url = next;
          if (accepted) claimBindOwnership();
          deliverLink?.(next);
          show();
        } else if (payload.state === 'confirmed' && begun && card && payload.slackUserId === slackUserId) {
          confirmed = true;
          if (!opening) resolve(true);
        } else if (payload.state === 'expired' && card) {
          if (confirmed) return;
          this.trace('link_expired');
          url = null;
          card.endAttempt('TIMEOUT');
        } else {
          fail(
            payload.state === 'confirmed'
              ? 'account_changed'
              : payload.state === 'denied' || payload.state === 'expired'
                ? payload.state
                : 'unavailable',
            'update',
          );
        }
      },
    };
    waitForUser();
    const abandon = () => cancel('task');
    signal.addEventListener('abort', abandon, { once: true });
    let ok = false;
    const authorize = async (): Promise<SlackUploadConsentResult> => {
      const status = await requestAccess();
      if (lifetime.signal.aborted) return reason;
      if (!status) return 'unavailable';
      if (status === 'already_authorized') return 'authorized';
      accepted = true;
      claimBindOwnership();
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
    };
    try {
      const result = await authorize();
      this.trace(`result_${result}`);
      return result;
    } finally {
      clearTimeout(idle);
      signal.removeEventListener('abort', abandon);
      this.active = undefined;
      card?.finish(ok);
      if (!ok) release();
    }
  }
}
