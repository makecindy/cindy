import {
  useEffect,
  useLayoutEffect,
  useRef,
  useState,
  type KeyboardEvent as ReactKeyboardEvent,
} from 'react';
import { createPortal } from 'react-dom';
import { useTranslation } from 'react-i18next';

import { WINDOW_DRAG_STYLE, WINDOW_NO_DRAG_STYLE } from '@/components/layout/windowDrag';
import { parseLegalSegments } from '@/components/login/LoginControls';
import { Button } from '@/components/ui/button';
import { useAuth } from '@/contexts/AuthContext';
import { useAnalyticsSettings } from '@/hooks/useAnalyticsSettings';
import { runAccountLeave } from '@/lib/accountLeaveNotice';
import { createLogger } from '@/lib/logger';
import { Z_INDEX_LAYERS } from '@/styles/generated/token-mappings';

import { LEGAL_LINKS } from '../../../shared/legalLinks';

import { useExclusiveLayer } from './exclusiveLayer';
import { setLegalTermsGateBlocking } from './legalTermsGateState';
import { PendingInputBlocker } from './PendingInputBlocker';

const log = createLogger('LegalTermsUpdateGate');

const PENDING_TIMEOUT_MS = 5_000;

const ACTION_CLASS = 'h-auto min-h-9 min-w-[96px] max-w-full whitespace-normal [overflow-wrap:anywhere] py-1.5';

export function LegalTermsUpdateGate() {
  const { mode, user } = useAuth();
  const { state, acceptLegalTermsUpdate } = useAnalyticsSettings();
  const personal = mode === 'cloud' && user?.membershipKind === 'personal';
  const [timedOut, setTimedOut] = useState(false);
  useEffect(() => {
    if (!state.loading) return undefined;
    const timer = window.setTimeout(() => setTimedOut(true), PENDING_TIMEOUT_MS);
    return () => window.clearTimeout(timer);
  }, [state.loading]);
  const pending = personal && state.loading && !timedOut;
  const open = personal && !state.loading && state.legalTermsUpdateRequired;

  useLayoutEffect(() => {
    if (!pending && !open) return undefined;
    setLegalTermsGateBlocking(true);
    return () => setLegalTermsGateBlocking(false);
  }, [pending, open]);

  if (pending) return <PendingInputBlocker testId="legal-terms-update-pending" />;
  if (!open) return null;
  return <LegalTermsUpdateDialog onAccept={acceptLegalTermsUpdate} />;
}

function LegalTermsUpdateDialog({ onAccept }: { onAccept: () => Promise<void> }) {
  const { t } = useTranslation();
  const { logout } = useAuth();
  const [busy, setBusy] = useState(false);
  const containerRef = useRef<HTMLDivElement | null>(null);
  const [warning, setWarning] = useState<string>();
  const pendingDecision = useRef<((accepted: boolean) => void) | null>(null);
  const mounted = useRef(false);
  useEffect(() => {
    mounted.current = true;
    return () => {
      mounted.current = false;
      pendingDecision.current?.(false);
      pendingDecision.current = null;
    };
  }, []);
  const decide = (accepted: boolean) => {
    pendingDecision.current?.(accepted);
    pendingDecision.current = null;
    setWarning(undefined);
  };

  useExclusiveLayer(containerRef);

  const openLink = (url: string) => {
    void window.electronAPI?.openExternal?.(url).catch(() => undefined);
  };
  const agree = () => {
    if (busy) return;
    setBusy(true);
    onAccept()
      .catch((err) => log.warn('record legal terms update consent failed', err))
      .finally(() => setBusy(false));
  };
  const disagree = () => {
    if (busy) return;
    setBusy(true);
    void runAccountLeave({
      action: { leaveAction: 'logout' }, t, onlyIfShared: true, commit: logout,
      current: () => mounted.current,
      confirm: options => new Promise(resolve => {
        pendingDecision.current = resolve;
        setWarning(options.description);
      }),
    })
      .catch((err) => log.warn('logout after declining legal terms update failed', err))
      .finally(() => setBusy(false));
  };

  const handleKeyDown = (event: ReactKeyboardEvent<HTMLDivElement>) => {
    if (event.key === 'Escape') {
      event.preventDefault();
      if (warning) decide(false);
      else disagree();
      return;
    }
    if (event.key !== 'Tab') return;
    const root = containerRef.current;
    if (!root) return;
    const focusables = Array.from(root.querySelectorAll<HTMLElement>('button:not([disabled])'));
    if (focusables.length === 0) return;
    const first = focusables[0];
    const last = focusables[focusables.length - 1];
    const active = document.activeElement;
    if (event.shiftKey ? active === root || active === first || !root.contains(active) : active === last || !root.contains(active)) {
      event.preventDefault();
      (event.shiftKey ? last : first).focus();
    }
  };

  const zIndex = Z_INDEX_LAYERS['blocking-gate'];
  const linkClass =
    'font-medium text-[var(--confirm-title)] underline underline-offset-2 hover:text-[var(--confirm-desc)] focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-[var(--focus-ring)]';

  return createPortal(
    <div
      ref={containerRef}
      data-testid="legal-terms-update-dialog"
      role="alertdialog"
      aria-modal="true"
      aria-labelledby="legal-terms-update-title"
      aria-describedby="legal-terms-update-body"
      tabIndex={-1}
      onKeyDown={handleKeyDown}
      className="modal-scrim fixed inset-0 outline-none"
      style={{ ...WINDOW_DRAG_STYLE, zIndex, pointerEvents: 'auto' }}
    >
      <div
        className="modal-panel fixed inset-0 m-auto flex h-fit w-full select-none flex-col p-4"
        style={{ ...WINDOW_NO_DRAG_STYLE, maxWidth: 'min(400px, calc(100vw - 32px))', zIndex }}
      >
        <h2 id="legal-terms-update-title" className="text-lg font-medium text-[var(--confirm-title)]">
          {warning ? t('logic.confirm.logoutTitle') : t('legalTermsUpdate.title')}
        </h2>
        <p id="legal-terms-update-body" className="mt-2 text-base text-[var(--confirm-desc)]">
          {warning ?? parseLegalSegments(t('legalTermsUpdate.body')).map((segment, index) =>
            segment.kind === 'text' ? (
              <span key={index}>{segment.text}</span>
            ) : (
              <button
                key={index}
                type="button"
                className={linkClass}
                onClick={() =>
                  openLink(segment.kind === 'terms' ? LEGAL_LINKS.termsOfService : LEGAL_LINKS.privacyPolicy)
                }
              >
                {segment.text}
              </button>
            ),
          )}
        </p>
        <div className="mt-6 flex flex-wrap justify-end gap-2.5">
          <Button
            data-testid="legal-terms-update-disagree"
            size="lg"
            variant="secondary"
            palette="confirmation"
            disabled={busy && !warning}
            onClick={warning ? () => decide(false) : disagree}
            className={ACTION_CLASS}
          >
            {warning ? t('logic.confirm.cancel') : t('legalTermsUpdate.disagree')}
          </Button>
          <Button
            data-testid="legal-terms-update-agree"
            size="lg"
            variant="primary"
            palette="confirmation"
            loading={busy && !warning}
            onClick={warning ? () => decide(true) : agree}
            className={ACTION_CLASS}
          >
            {warning ? t('logic.confirm.logoutConfirm') : t('legalTermsUpdate.agree')}
          </Button>
        </div>
      </div>
    </div>,
    document.body,
  );
}
