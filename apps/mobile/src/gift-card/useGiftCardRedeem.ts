import { useEffect, useRef, useState } from 'react';
import {
  formatGiftCardCode,
  giftCardCodeFromInput,
  type GiftCard,
  type GiftCardCredit,
  type GiftCardFailure,
} from '@cindy/maker-shared/gift-card';
import { useGiftCardClient } from './useGiftCardClient';

export type GiftCardStep =
  | { kind: 'input' }
  | { kind: 'reading' }
  | { kind: 'confirm'; code: string; card: GiftCard }
  | { kind: 'redeeming'; code: string; card: GiftCard }
  | { kind: 'done'; card: GiftCard; credit: GiftCardCredit | null };

export type GiftCardProblem = { reason: GiftCardFailure | 'INVALID' | 'FAILED'; code: string | null; purchased?: boolean };

type State = { owner: string; step: GiftCardStep; problem: GiftCardProblem | null };

function unavailable(card: GiftCard): GiftCardFailure | null {
  if (card.status === 'CLAIMED') return 'ALREADY_CLAIMED';
  if (card.status === 'EXPIRED') return 'EXPIRED';
  if (card.status === 'VOIDED') return 'VOIDED';
  return null;
}

export interface GiftCardRedeemOptions {
  visible: boolean;
  code?: string;
  invalidLink?: boolean;
  onBusyChange?(busy: boolean): void;
}

export function useGiftCardRedeem({ visible, code, invalidLink, onBusyChange }: GiftCardRedeemOptions) {
  const api = useGiftCardClient();
  const personal = api.personal !== false;
  const [input, setInput] = useState('');
  const [state, setState] = useState<State>({ owner: api.owner, step: { kind: 'input' }, problem: null });
  const epoch = useRef(0);
  const request = useRef<AbortController | null>(null);
  const busyCallback = useRef(onBusyChange); busyCallback.current = onBusyChange;
  const cancel = () => { epoch.current += 1; request.current?.abort(); request.current = null; };
  const begin = () => {
    cancel();
    const controller = new AbortController();
    request.current = controller;
    const id = epoch.current;
    return { signal: controller.signal, current: () => epoch.current === id && api.current() };
  };

  const preview = async (raw: string) => {
    const parsed = giftCardCodeFromInput(raw);
    if (!parsed) {
      cancel();
      setState({ owner: api.owner, step: { kind: 'input' }, problem: { reason: 'INVALID', code: null } });
      return;
    }
    if (!personal) {
      cancel();
      setState({ owner: api.owner, step: { kind: 'input' }, problem: { reason: 'PERSONAL_REQUIRED', code: parsed } });
      return;
    }
    const { signal, current } = begin();
    setState({ owner: api.owner, step: { kind: 'reading' }, problem: null });
    const fail = (reason: GiftCardProblem['reason'], purchased?: boolean) =>
      setState({ owner: api.owner, step: { kind: 'input' }, problem: { reason, code: parsed, purchased } });
    try {
      const result = await api.preview(parsed, signal);
      if (!current()) return;
      if (!result.ok) { fail(result.reason); return; }
      if (result.card.status === 'CLAIMED_BY_YOU') {
        setState({ owner: api.owner, step: { kind: 'done', card: result.card, credit: null }, problem: null });
        return;
      }
      const reason = unavailable(result.card);
      if (reason) fail(reason, result.card.destination === 'PURCHASED');
      else setState({ owner: api.owner, step: { kind: 'confirm', code: parsed, card: result.card }, problem: null });
    } catch {
      if (current()) fail('FAILED');
    }
  };

  const redeem = async () => {
    const step = state.step;
    if (step.kind !== 'confirm' || state.owner !== api.owner) return;
    const { signal, current } = begin();
    setState({ owner: api.owner, step: { kind: 'redeeming', code: step.code, card: step.card }, problem: null });
    busyCallback.current?.(true);
    try {
      const result = await api.redeem(step.code, signal);
      if (!current()) return;
      if (!result.ok) {
        const purchased = step.card.destination === 'PURCHASED';
        setState({ owner: api.owner, step: { kind: 'input' }, problem: { reason: result.reason, code: step.code, purchased } });
      } else setState({ owner: api.owner, step: { kind: 'done', card: result.card, credit: result.credit }, problem: null });
    } catch {
      if (current()) setState({ owner: api.owner, step: { kind: 'confirm', code: step.code, card: step.card }, problem: { reason: 'FAILED', code: step.code } });
    } finally {
      busyCallback.current?.(false);
    }
  };

  useEffect(() => {
    cancel();
    if (!visible) return;
    setInput(code ? formatGiftCardCode(code) : '');
    if (code) void preview(code);
    else {
      const problem: GiftCardProblem | null = !personal ? { reason: 'PERSONAL_REQUIRED', code: null }
        : invalidLink ? { reason: 'INVALID', code: null } : null;
      setState({ owner: api.owner, step: { kind: 'input' }, problem });
    }
    return cancel;
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [api.owner, visible, code, invalidLink, personal]);

  const shown = state.owner === api.owner ? state : { owner: api.owner, step: { kind: 'reading' } as GiftCardStep, problem: null };
  return {
    step: shown.step,
    problem: shown.problem,
    input,
    realm: api.realm,
    setInput: (value: string) => {
      if (shown.step.kind !== 'input') return;
      setInput(value);
      if (shown.problem) setState({ owner: api.owner, step: { kind: 'input' }, problem: null });
    },
    submit: () => { if (shown.step.kind === 'input' && input.trim()) void preview(input); },
    redeem: () => { void redeem(); },
  };
}

export type GiftCardRedeemModel = ReturnType<typeof useGiftCardRedeem>;
