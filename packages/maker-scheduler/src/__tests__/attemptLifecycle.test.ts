import { describe, expect, it } from 'vitest';

import type { ScheduleRunPhase } from '../types.js';
import { LEGAL_PHASE_TRANSITIONS, isLegalPhaseTransition } from '../engine/attemptLifecycle.js';

const ALL_PHASES: readonly ScheduleRunPhase[] = [
  'loading',
  'claiming',
  'persisting',
  'precheck',
  'running',
  'queued',
  'cancelling',
  'finalizing',
];

describe('isLegalPhaseTransition', () => {
  it('穷举矩阵:合法边 = 表列 ∪ 幂等重入,其余全部非法', () => {
    for (const from of ALL_PHASES) {
      for (const to of ALL_PHASES) {
        const expected = from === to || LEGAL_PHASE_TRANSITIONS[from].includes(to);
        expect(isLegalPhaseTransition(from, to), `${from} -> ${to}`).toBe(expected);
      }
    }
  });

  it('关键语义边逐条钉死(防表被误改)', () => {
    expect(isLegalPhaseTransition('claiming', 'persisting')).toBe(true);
    expect(isLegalPhaseTransition('loading', 'persisting')).toBe(true);
    expect(isLegalPhaseTransition('claiming', 'running')).toBe(false);
    expect(isLegalPhaseTransition('loading', 'running')).toBe(false);
    expect(isLegalPhaseTransition('persisting', 'precheck')).toBe(true);
    expect(isLegalPhaseTransition('precheck', 'running')).toBe(true);
    expect(isLegalPhaseTransition('precheck', 'cancelling')).toBe(true);
    expect(isLegalPhaseTransition('precheck', 'finalizing')).toBe(true);
    expect(isLegalPhaseTransition('precheck', 'queued')).toBe(false);
    expect(isLegalPhaseTransition('running', 'precheck')).toBe(false);
    expect(isLegalPhaseTransition('running', 'queued')).toBe(true);
    expect(isLegalPhaseTransition('queued', 'running')).toBe(true);
    expect(isLegalPhaseTransition('queued', 'cancelling')).toBe(true);
    expect(isLegalPhaseTransition('cancelling', 'queued')).toBe(false);
    expect(isLegalPhaseTransition('cancelling', 'running')).toBe(false);
    expect(isLegalPhaseTransition('queued', 'finalizing')).toBe(true);
    expect(isLegalPhaseTransition('persisting', 'finalizing')).toBe(true);
    expect(isLegalPhaseTransition('finalizing', 'finalizing')).toBe(true);
    for (const to of ALL_PHASES) {
      if (to !== 'finalizing') expect(isLegalPhaseTransition('finalizing', to)).toBe(false);
    }
  });
});
