import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { useTranslation } from 'react-i18next';
import { View } from 'react-native';
import { ComposerActivityPill, makeComposerActivityPillStyles } from '@/session/ComposerActivityPill';
import { useThemedStyles } from '@/theme';

export type SlowSendPhase = 'preparing' | 'uploading' | 'connecting' | 'checkingModel' | 'creating' | 'sending';
export const SLOW_SEND_NOTICE_DELAY_MS = 8_000;

type LocalSendPhase = Extract<SlowSendPhase, 'preparing' | 'uploading' | 'sending'>;
type LocalSendAttempt = { scope: string; startedAt: number; phase: LocalSendPhase };

/** Presentation only: each caller can finish its own attempt, never a newer send. */
export function useLocalSlowSend(scope: string) {
  const scopeToken = useMemo(() => ({ scope }), [scope]);
  const currentScope = useRef<typeof scopeToken | null>(scopeToken);
  const active = useRef<LocalSendAttempt | null>(null);
  const [attempt, setAttempt] = useState<LocalSendAttempt | null>(null);
  useEffect(() => {
    currentScope.current = scopeToken;
    active.current = null;
    setAttempt(null);
    return () => { currentScope.current = null; active.current = null; };
  }, [scopeToken]);
  const begin = useCallback(() => {
    const token: LocalSendAttempt = { scope, startedAt: Date.now(), phase: 'preparing' };
    if (currentScope.current === scopeToken) {
      active.current = token;
      setAttempt(token);
    }
    return {
      setPhase(phase: LocalSendPhase) {
        if (active.current === token) setAttempt({ ...token, phase });
      },
      finish() {
        if (active.current !== token) return;
        active.current = null;
        setAttempt(null);
      },
    };
  }, [scope, scopeToken]);
  const current = attempt?.scope === scope ? attempt : null;
  const visible = useSlowSendVisible(current?.startedAt ?? null);
  return { begin, phase: visible ? current?.phase ?? null : null };
}

/** True once a send has waited past the delay; one elapsed clock survives phase changes and page handoff. */
export function useSlowSendVisible(startedAt: number | null): boolean {
  const [visibleFor, setVisibleFor] = useState<number | null>(null);
  useEffect(() => {
    setVisibleFor(null);
    if (startedAt === null) return;
    const timer = setTimeout(() => setVisibleFor(startedAt), Math.max(0, startedAt + SLOW_SEND_NOTICE_DELAY_MS - Date.now()));
    return () => clearTimeout(timer);
  }, [startedAt]);
  return startedAt !== null && visibleFor === startedAt;
}

/**
 * Keep the status row in place before handoff too. A slow send only changes its contents,
 * so the form stays still; fast sends show no status text.
 */
export function SlowSendNotice({ startedAt, phase }: { startedAt: number | null; phase: SlowSendPhase }) {
  const { t } = useTranslation();
  const styles = useThemedStyles(makeComposerActivityPillStyles);
  const visible = useSlowSendVisible(startedAt);
  return (
    <View pointerEvents="none" style={styles.composerActivityStatus} testID="session.slowSendNotice">
      {visible ? <ComposerActivityPill label={t(`session.new.slowSend.${phase}`)} live /> : null}
    </View>
  );
}
