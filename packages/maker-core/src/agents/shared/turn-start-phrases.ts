const RECURRING_PHRASES: Array<(name: string) => string> = [
  (n) => `Nice day, ${n}!`,
  (n) => `Hey ${n}, here we go`,
  (n) => `${n}, sit tight`,
  (n) => `Crafting for ${n}...`,
  (n) => `${n}, on it`,
  (n) => `Brewing magic for ${n}...`,
  (n) => `Take a breath, ${n}`,
  (n) => `Let's go, ${n}!`,
  (n) => `${n}, leave it to me`,
  (n) => `Working on it, ${n}`,
];

interface OneShotPhrase {
  id: string;
  guarantees: number[];
  build: (name: string) => string;
}

const ONE_SHOT_PHRASES: OneShotPhrase[] = [
  {
    id: 'tip:issue-panel',
    guarantees: [10, 20, 30],
    build: (n) => `${n},试试 /issue 给我们提反馈或建议`,
  },
];

export interface TurnStartPick {
  text: string;
  oneShotId?: string;
}

export interface OneShotState {
  displayed: Map<string, number>;
  pity: Map<string, number>;
}

export function pickTurnStartStatus(
  userName: string | undefined,
  oneShotState?: OneShotState,
): TurnStartPick {
  const name = userName?.trim();
  if (!name) return { text: 'Just Wait ...' };

  const available = oneShotState
    ? ONE_SHOT_PHRASES.filter(
        (p) => (oneShotState.displayed.get(p.id) ?? 0) < p.guarantees.length,
      )
    : [];

  if (oneShotState) {
    for (const p of available) {
      oneShotState.pity.set(p.id, (oneShotState.pity.get(p.id) ?? 0) + 1);
    }
  }

  if (oneShotState) {
    const thresholdOf = (p: OneShotPhrase): number =>
      p.guarantees[oneShotState.displayed.get(p.id) ?? 0];
    const guaranteed = available
      .filter((p) => (oneShotState.pity.get(p.id) ?? 0) >= thresholdOf(p))
      .sort((a, b) => {
        const overshootB = (oneShotState.pity.get(b.id) ?? 0) - thresholdOf(b);
        const overshootA = (oneShotState.pity.get(a.id) ?? 0) - thresholdOf(a);
        return overshootB - overshootA;
      });
    if (guaranteed.length > 0) {
      const picked = guaranteed[0];
      return { text: picked.build(name), oneShotId: picked.id };
    }
  }

  type Candidate = { build: (n: string) => string; oneShotId?: string };
  const pool: Candidate[] = [
    ...RECURRING_PHRASES.map<Candidate>((build) => ({ build })),
    ...available.map<Candidate>((p) => ({ build: p.build, oneShotId: p.id })),
  ];
  const picked = pool[Math.floor(Math.random() * pool.length)];
  return {
    text: picked.build(name),
    ...(picked.oneShotId ? { oneShotId: picked.oneShotId } : {}),
  };
}
