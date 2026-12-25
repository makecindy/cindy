import { useSyncExternalStore } from 'react';
import type {
  TestFlightUpdateEvaluation,
  TestFlightUpdateTarget,
  TestFlightUpdateTier,
} from './testFlightUpdate';
import {
  isTestFlightBuildDismissed,
  pickHigherBuildNumber,
  writeDismissedTestFlightBuild,
} from './testFlightUpdateStorage';

export interface TestFlightUpdateStoreState {
  available: TestFlightUpdateTarget | null;
  tier: TestFlightUpdateTier | null;
  nativeShellChanged: boolean;
  dismissedBuildNumber: string | null;
}

const INITIAL_STATE: TestFlightUpdateStoreState = {
  available: null,
  tier: null,
  nativeShellChanged: false,
  dismissedBuildNumber: null,
};

export function hasAvailableTestFlightUpdate(state: TestFlightUpdateStoreState): boolean {
  return state.available !== null;
}

export function shouldShowTestFlightDrawerCard(state: TestFlightUpdateStoreState): boolean {
  return (
    state.available !== null
    && state.tier === 'recommended'
    && !isTestFlightBuildDismissed(state.available.buildNumber, state.dismissedBuildNumber)
  );
}

export function shouldShowTestFlightSettingsDot(state: TestFlightUpdateStoreState): boolean {
  return (
    state.available !== null
    && state.tier === 'recommended'
    && isTestFlightBuildDismissed(state.available.buildNumber, state.dismissedBuildNumber)
  );
}

export function formatTestFlightTargetVersion(target: Pick<TestFlightUpdateTarget, 'formalVersion' | 'buildNumber'>): string {
  return target.formalVersion
    ? `${target.formalVersion} (${target.buildNumber})`
    : target.buildNumber;
}

export class TestFlightUpdateStore {
  private state: TestFlightUpdateStoreState = { ...INITIAL_STATE };
  private listeners = new Set<() => void>();
  private persistDismissed: (buildNumber: string) => Promise<boolean>;

  constructor(deps: { persistDismissed?: (buildNumber: string) => Promise<boolean> } = {}) {
    this.persistDismissed = deps.persistDismissed ?? writeDismissedTestFlightBuild;
  }

  getSnapshot = (): TestFlightUpdateStoreState => this.state;

  subscribe = (listener: () => void): (() => void) => {
    this.listeners.add(listener);
    return () => {
      this.listeners.delete(listener);
    };
  };

  private setState(next: TestFlightUpdateStoreState): void {
    this.state = next;
    for (const listener of [...this.listeners]) {
      try {
        listener();
      } catch {
      }
    }
  }

  applyEvaluation(
    evaluation: TestFlightUpdateEvaluation,
    dismissedBuildNumber?: string | null,
  ): void {
    const mergedDismissed = pickHigherBuildNumber(
      this.state.dismissedBuildNumber,
      dismissedBuildNumber,
    );
    if (!evaluation.needsUpdate || !evaluation.target) {
      this.setState({
        available: null,
        tier: null,
        nativeShellChanged: false,
        dismissedBuildNumber: mergedDismissed,
      });
      return;
    }
    this.setState({
      available: evaluation.target,
      tier: evaluation.tier,
      nativeShellChanged: evaluation.nativeShellChanged,
      dismissedBuildNumber: mergedDismissed,
    });
  }

  dismiss(buildNumber?: string): void {
    const targetBuild = buildNumber ?? this.state.available?.buildNumber;
    if (!targetBuild) return;
    const nextDismissed = pickHigherBuildNumber(this.state.dismissedBuildNumber, targetBuild);
    if (nextDismissed !== this.state.dismissedBuildNumber) {
      this.setState({
        ...this.state,
        dismissedBuildNumber: nextDismissed,
      });
    }
    if (nextDismissed) {
      void this.persistDismissed(nextDismissed);
    }
  }

  resetForTest(): void {
    this.setState({ ...INITIAL_STATE });
  }
}

export const testFlightUpdateStore = new TestFlightUpdateStore();

export function useTestFlightUpdateState(): TestFlightUpdateStoreState {
  return useSyncExternalStore(
    testFlightUpdateStore.subscribe,
    testFlightUpdateStore.getSnapshot,
    testFlightUpdateStore.getSnapshot,
  );
}
