import { useEffect, useRef, useState } from 'react';
import { useTranslation } from 'react-i18next';

import { Spinner } from '@/components/ui/spinner';

type LegacyMigrationPhase = 'confirm' | 'running' | 'done' | 'failed' | null;
type LegacyMigrationStage = 'db' | 'media' | 'dialogues' | 'browser' | null;

export function LegacyMigrationDialog() {
  const { t } = useTranslation();
  const [phase, setPhase] = useState<LegacyMigrationPhase>(null);
  const [stage, setStage] = useState<LegacyMigrationStage>(null);

  useEffect(() => {
    let mounted = true;
    let receivedPush = false;
    const unsubscribe = window.electronAPI.legacyMigration.onState((payload) => {
      receivedPush = true;
      if (payload && typeof payload.phase === 'string') {
        setPhase(payload.phase);
        setStage(payload.phase === 'running' ? (payload.stage ?? null) : null);
      }
    });
    window.electronAPI.legacyMigration
      .getState()
      .then((state) => {
        if (!mounted || receivedPush) return;
        if (state?.phase) {
          setPhase(state.phase);
          setStage(state.phase === 'running' ? (state.stage ?? null) : null);
        }
      })
      .catch(() => {});
    return () => {
      mounted = false;
      unsubscribe();
    };
  }, []);

  const open = phase === 'confirm' || phase === 'running' || phase === 'failed';
  const failed = phase === 'failed';
  const running = phase === 'running';
  const buttonRef = useRef<HTMLButtonElement | null>(null);
  const containerRef = useRef<HTMLDivElement | null>(null);

  useEffect(() => {
    if (running) containerRef.current?.focus();
    else if (failed) (buttonRef.current ?? containerRef.current)?.focus();
  }, [failed, running]);

  if (!open) return null;

  const dismissFailed = () => {
    if (!failed) return;
    setPhase(null);
    setStage(null);
    void window.electronAPI.legacyMigration.confirm();
  };

  const onKeyDown = (event: React.KeyboardEvent) => {
    if (event.key === 'Tab') {
      event.preventDefault();
      ((!running && buttonRef.current) || containerRef.current)?.focus();
      return;
    }
    if (failed && (event.key === 'Escape' || event.key === 'Enter' || event.key === ' ')) {
      event.preventDefault();
      dismissFailed();
    }
  };

  const onConfirm = () => {
    if (phase !== 'confirm') return;
    setPhase('running');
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
      onClick={dismissFailed}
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
          {t(failed ? 'legacyMigration.failedTitle' : 'legacyMigration.title')}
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
          {t(failed ? 'legacyMigration.failedDescription' : 'legacyMigration.description')}
        </p>
        <div style={{ flexGrow: 1, minHeight: 24 }} />
        <button
          ref={buttonRef}
          type="button"
          autoFocus
          disabled={running}
          onClick={(event) => {
            event.stopPropagation();
            if (failed) dismissFailed();
            else onConfirm();
          }}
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
            t('legacyMigration.continueUsing')
          ) : (
            t('legacyMigration.confirm')
          )}
        </button>
      </div>
    </div>
  );
}
