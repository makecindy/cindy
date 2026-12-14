import { useRef } from "react";

interface GateState {
  requestId: string | null;
  allowBlocked: boolean;
  generation: number;
  reviewedFor: string | null;
}

export function useConsentAnswerGate(now: { requestId: string | null; allowBlocked: boolean }) {
  const ref = useRef<GateState>({ requestId: null, allowBlocked: false, generation: 0, reviewedFor: null });
  const state = ref.current;
  if (state.requestId !== now.requestId) {
    state.generation += 1;
    state.requestId = now.requestId;
  }
  state.allowBlocked = now.allowBlocked;
  const issued = state.generation;
  const live = () => ref.current.requestId !== null && ref.current.generation === issued;
  return {
    review(): boolean {
      const current = ref.current;
      if (!live() || current.reviewedFor === current.requestId) return false;
      current.reviewedFor = current.requestId;
      return true;
    },
    allow(): boolean {
      const current = ref.current;
      return live() && !current.allowBlocked && current.reviewedFor === current.requestId;
    },
  };
}
