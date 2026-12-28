import { useEffect, useRef, useState } from 'react';
import { useTranslation } from 'react-i18next';

import { Spinner } from '@/components/ui/spinner';

type LegacyMigrationPhase = 'confirm' | 'running' | 'done' | 'failed' | 'kept' | null;
type LegacyMigrationStage = 'db' | 'media' | 'dialogues' | 'browser' | null;

export function LegacyMigrationDialog() {
  const { t } = useTranslation();
  const [phase, setPhase] = useState<LegacyMigrationPhase>(null);
  const [stage, setStage] = useState<LegacyMigrationStage>(null);
  const [startsEmpty, setStartsEmpty] = useState(true);

  useEffect(() => {
    let mounted = true;
    let receivedPush = false;
    const unsubscribe = window.electronAPI.legacyMigration.onState((payload) => {
      receivedPush = true;
      if (payload && typeof payload.phase === 'string') {
        setPhase(payload.phase);
        setStage(payload.phase === 'running' ? (payload.stage ?? null) : null);
        setStartsEmpty(payload.startsEmpty ?? true);
      }
    });
    window.electronAPI.legacyMigration
      .getState()
      .then((state) => {
        if (!mounted || receivedPush) return;
        if (state?.phase) {
          setPhase(state.phase);
          setStage(state.phase === 'running' ? (state.stage ?? null) : null);
          setStartsEmpty(state.startsEmpty ?? true);
        }
      })
      .catch(() => {});
    return () => {
      mounted = false;
      unsubscribe();
    };
  }, []);

  const open = phase === 'confirm' || phase === 'running' || phase === 'failed' || phase === 'kept';
  const failed = phase === 'failed';
  const kept = phase === 'kept';
  const running = phase === 'running';
  const buttonRef = useRef<HTMLButtonElement | null>(null);
  const continueRef = useRef<HTMLButtonElement | null>(null);
  const containerRef = useRef<HTMLDivElement | null>(null);

  useEffect(() => {
    if (running) containerRef.current?.focus();
    else if (failed || kept) (buttonRef.current ?? containerRef.current)?.focus();
  }, [failed, kept, running]);

  if (!open) return null;

  const answerFailure = (choice: 'retry' | 'continue') => {
    setPhase(choice === 'retry' ? 'running' : null);
    setStage(null);
    void window.electronAPI.legacyMigration.confirm(choice);
  };

  const onKeyDown = (event: React.KeyboardEvent) => {
    if (event.key !== 'Tab') return;
    event.preventDefault();
    const next = failed && document.activeElement === buttonRef.current ? continueRef : buttonRef;
    ((!running && next.current) || containerRef.current)?.focus();
  };

  const onConfirm = () => {
    if (phase !== 'confirm' && phase !== 'kept') return;
    setPhase(phase === 'kept' ? null : 'running');
    void window.electronAPI.legacyMigration.confirm();
  };

  return (
    <div
      ref={containerRef}
      role="dialog"
      aria-modal="true"
      aria-labelledby="legacy-migration-title"
      aria-describedby="legacy-migration-desc"
      tabIndex={-1}
      className="fixed inset-0 z-modal flex items-center justify-center outline-none"
      style={{ background: 'var(--login-bg-base)' }}
      onKeyDown={onKeyDown}
    >
      <div
        style={{
          display: 'flex',
          flexDirection: 'column',
          width: 490,
          maxWidth: 'calc(100% - 48px)',
          minHeight: 360,
          maxHeight: 'calc(100% - 48px)',
          overflowY: 'auto',
          borderRadius: 26,
          background: 'var(--login-callback-card-bg)',
          border: '1px solid var(--login-callback-card-border)',
          padding: '22px 29px 28px',
        }}
      >
        <h2
          id="legacy-migration-title"
          style={{
            margin: 0,
            fontSize: 24,
            lineHeight: 1.25,
            fontWeight: 700,
            color: 'var(--login-callback-title)',
            textAlign: 'center',
          }}
        >
          {t(
            kept
              ? 'legacyMigration.keptTitle'
              : failed
                ? 'legacyMigration.failedTitle'
                : 'legacyMigration.title',
          )}
        </h2>
        <p
          id="legacy-migration-desc"
          style={{
            margin: '22px 0 0',
            fontSize: 18,
            lineHeight: '29px',
            color: 'var(--login-callback-body)',
          }}
        >
          {t(
            kept
              ? 'legacyMigration.keptDescription'
              : !failed
                ? 'legacyMigration.description'
                : startsEmpty
                  ? 'legacyMigration.failedDescription'
                  : 'legacyMigration.failedFilesDescription',
          )}
        </p>
        <div style={{ flexGrow: 1, minHeight: 24 }} />
        <button
          ref={buttonRef}
          type="button"
          className="focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-[var(--focus-ring)] focus-visible:ring-offset-2 focus-visible:ring-offset-[var(--login-callback-card-bg)]"
          autoFocus
          disabled={running}
          onClick={() => (failed ? answerFailure('retry') : onConfirm())}
          style={{
            position: 'relative',
            alignSelf: 'center',
            width: 389,
            maxWidth: '100%',
            minHeight: 58,
            borderRadius: 'var(--radius-full)',
            background: 'var(--login-callback-cta-bg)',
            border: '1px solid var(--login-callback-cta-border)',
            color: 'var(--login-callback-cta-text)',
            fontSize: 16,
            fontWeight: 700,
            padding: '0 46px',
            cursor: running ? 'default' : 'pointer',
          }}
        >
          {running ? (
            <>
              {stage ? t(`legacyMigration.stage.${stage}`, { defaultValue: t('legacyMigration.migrating') }) : t('legacyMigration.migrating')}
              <span
                style={{
                  position: 'absolute',
                  right: 21,
                  top: '50%',
                  marginTop: -9,
                  display: 'inline-flex',
                }}
              >
                <Spinner size={17} />
              </span>
            </>
          ) : failed ? (
            t('legacyMigration.retry')
          ) : (
            t('legacyMigration.confirm')
          )}
        </button>
        {failed && (
          <button
            ref={continueRef}
            type="button"
            className="focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-[var(--focus-ring)] focus-visible:ring-offset-2 focus-visible:ring-offset-[var(--login-callback-card-bg)]"
            onClick={() => answerFailure('continue')}
            style={{
              alignSelf: 'center',
              width: 389,
              maxWidth: '100%',
              minHeight: 58,
              flexShrink: 0,
              marginTop: 12,
              borderRadius: 'var(--radius-full)',
              background: 'transparent',
              border: '1px solid var(--login-callback-card-border)',
              color: 'var(--login-callback-title)',
              fontSize: 'var(--text-16)',
              fontWeight: 'var(--font-weight-semibold)',
              padding: '0 46px',
              cursor: 'pointer',
            }}
          >
            {t('legacyMigration.continueUsing')}
          </button>
        )}
      </div>
    </div>
  );
}
