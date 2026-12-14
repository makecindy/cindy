import { useCallback, useEffect, useRef, useState } from 'react';

import type {
  DesktopQrHandoffDecisionResult,
  DesktopQrHandoffResult,
  DesktopQrHandoffStateResult,
} from '../../../shared/authIpc';

export type QrHandoffPhase = 'idle' | 'creating' | 'ready' | 'claimed' | 'deciding' | 'expired' | 'unavailable';

export interface QrHandoffRequester {
  clientType: 'desktop' | 'mobile' | 'web';
  deviceName?: string;
  platform?: string;
}

export interface QrLoginHandoffApi {
  authQrHandoffCreate: () => Promise<DesktopQrHandoffResult>;
  authQrHandoffState: (handoffId: string) => Promise<DesktopQrHandoffStateResult>;
  authQrHandoffDecide: (handoffId: string, approve: boolean) => Promise<DesktopQrHandoffDecisionResult>;
}

export interface QrLoginHandoffState {
  phase: QrHandoffPhase;
  payload: string | null;
  requester: QrHandoffRequester | null;
  lastDecision: 'approved' | 'denied' | null;
  refresh: () => void;
  decide: (approve: boolean) => void;
}

export const QR_HANDOFF_POLL_INTERVAL_MS = 2_000;

interface Snapshot {
  phase: QrHandoffPhase;
  handoffId: string | null;
  payload: string | null;
  expiresAt: number | null;
  requester: QrHandoffRequester | null;
}

const IDLE: Snapshot = { phase: 'idle', handoffId: null, payload: null, expiresAt: null, requester: null };

export function useQrLoginHandoff(
  active: boolean,
  api: QrLoginHandoffApi | undefined = window.electronAPI,
  now: () => number = Date.now,
): QrLoginHandoffState {
  const [snapshot, setSnapshot] = useState<Snapshot>(IDLE);
  const [lastDecision, setLastDecision] = useState<'approved' | 'denied' | null>(null);
  const generation = useRef(0);
  useEffect(
    () => () => {
      generation.current += 1;
    },
    [],
  );

  const create = useCallback(async () => {
    const current = ++generation.current;
    if (!api?.authQrHandoffCreate) {
      setSnapshot({ ...IDLE, phase: 'unavailable' });
      return;
    }
    setSnapshot({ ...IDLE, phase: 'creating' });
    let result: DesktopQrHandoffResult;
    try {
      result = await api.authQrHandoffCreate();
    } catch {
      result = { success: false, code: 'AUTH_REQUEST_FAILED' };
    }
    if (current !== generation.current) return;
    if (!result.success) {
      setSnapshot({ ...IDLE, phase: 'unavailable' });
      return;
    }
    const expiresAt = Date.parse(result.expiresAt);
    setSnapshot({
      phase: 'ready',
      handoffId: result.handoffId,
      payload: result.payload,
      expiresAt: Number.isFinite(expiresAt) ? expiresAt : now() + 2 * 60_000,
      requester: null,
    });
  }, [api, now]);

  useEffect(() => {
    if (!active) {
      generation.current += 1;
      setSnapshot(IDLE);
      setLastDecision(null);
      return;
    }
    void create();
  }, [active, create]);

  useEffect(() => {
    if (snapshot.phase !== 'ready' || !snapshot.handoffId || !api) return;
    const handoffId = snapshot.handoffId;
    const expiresAt = snapshot.expiresAt ?? 0;
    const current = generation.current;
    let cancelled = false;
    let timer: ReturnType<typeof setTimeout> | null = null;
    const tick = async () => {
      if (cancelled || current !== generation.current) return;
      if (now() >= expiresAt) {
        setSnapshot((previous) => ({ ...previous, phase: 'expired' }));
        return;
      }
      let result: DesktopQrHandoffStateResult | null = null;
      try {
        result = await api.authQrHandoffState(handoffId);
      } catch {
        result = null;
      }
      if (cancelled || current !== generation.current) return;
      if (result?.success) {
        if (result.status === 'expired') {
          setSnapshot((previous) => ({ ...previous, phase: 'expired' }));
          return;
        }
        if (result.status === 'claimed') {
          setSnapshot((previous) => ({ ...previous, phase: 'claimed', requester: result.requester ?? null }));
          return;
        }
        if (result.status === 'approved' || result.status === 'denied') {
          void create();
          return;
        }
      }
      const retryAt = result && !result.success ? result.retryAt : undefined;
      if (retryAt !== undefined && retryAt >= expiresAt) {
        setSnapshot((previous) => ({ ...previous, phase: 'expired' }));
        return;
      }
      const delay = Math.max(QR_HANDOFF_POLL_INTERVAL_MS, (retryAt ?? 0) - now());
      timer = setTimeout(() => void tick(), delay);
    };
    timer = setTimeout(() => void tick(), QR_HANDOFF_POLL_INTERVAL_MS);
    return () => {
      cancelled = true;
      if (timer) clearTimeout(timer);
    };
  }, [snapshot.phase, snapshot.handoffId, snapshot.expiresAt, api, create, now]);

  useEffect(() => {
    if (snapshot.phase !== 'claimed' || snapshot.expiresAt == null) return;
    const current = generation.current;
    const timer = setTimeout(() => {
      if (current !== generation.current) return;
      setSnapshot((previous) =>
        previous.phase === 'claimed' ? { ...previous, phase: 'expired', requester: null } : previous,
      );
    }, Math.max(0, snapshot.expiresAt - now()));
    return () => clearTimeout(timer);
  }, [snapshot.phase, snapshot.expiresAt, now]);

  const decide = useCallback(
    (approve: boolean) => {
      const handoffId = snapshot.handoffId;
      if (!api || !handoffId || snapshot.phase !== 'claimed') return;
      const current = generation.current;
      setSnapshot((previous) => ({ ...previous, phase: 'deciding' }));
      void (async () => {
        let result: DesktopQrHandoffDecisionResult;
        try {
          result = await api.authQrHandoffDecide(handoffId, approve);
        } catch {
          result = { success: false, code: 'AUTH_REQUEST_FAILED' };
        }
        if (current !== generation.current) return;
        setLastDecision(result.success ? (approve ? 'approved' : 'denied') : null);
        if (!result.success) {
          setSnapshot((previous) => ({ ...previous, phase: 'expired', requester: null }));
          return;
        }
        void create();
      })();
    },
    [api, create, snapshot.handoffId, snapshot.phase],
  );

  return {
    phase: snapshot.phase,
    payload: snapshot.payload,
    requester: snapshot.requester,
    lastDecision,
    refresh: () => void create(),
    decide,
  };
}
