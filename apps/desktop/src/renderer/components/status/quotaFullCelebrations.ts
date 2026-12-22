import { getDataOwnerGeneration } from '@/contexts/dataOwnerGeneration';
import type { ChipWindowSlot } from './quotaResetRollup';

interface Observation {
  full: boolean;
  updatedAt: number | null;
}

export class QuotaFullCelebrations {
  private ownerId = getDataOwnerGeneration().dataOwnerId;
  private readonly providers = new Map<
    string,
    {
      celebrated: boolean;
      windows: Map<string, Observation>;
    }
  >();

  observe(
    provider: string,
    windows: readonly (Pick<ChipWindowSlot, 'key' | 'remainingPercent'> & {
      resetPending: boolean;
    })[],
    snapshotUpdatedAt?: number | null,
  ): string | null {
    const ownerId = getDataOwnerGeneration().dataOwnerId;
    if (ownerId !== this.ownerId) {
      this.providers.clear();
      this.ownerId = ownerId;
    }
    let history = this.providers.get(provider);
    if (!history) {
      history = { celebrated: false, windows: new Map() };
      this.providers.set(provider, history);
    }
    const updatedAt =
      typeof snapshotUpdatedAt === 'number' &&
      Number.isFinite(snapshotUpdatedAt) &&
      snapshotUpdatedAt > 0
        ? snapshotUpdatedAt
        : null;
    let celebratingKey: string | null = null;
    windows.forEach((window) => {
      if (window.resetPending || !Number.isFinite(window.remainingPercent)) return;
      const previous = history.windows.get(window.key);
      if (previous?.updatedAt != null) {
        if (updatedAt === null || updatedAt < previous.updatedAt) return;
      }
      const full = window.remainingPercent === 100;
      const recovered = full && (previous ? !previous.full : !history.celebrated);
      history.windows.set(window.key, {
        full,
        updatedAt,
      });
      if (recovered) {
        history.celebrated = true;
        celebratingKey ??= window.key;
      }
    });
    return celebratingKey;
  }
}

export const quotaFullCelebrations = new QuotaFullCelebrations();
