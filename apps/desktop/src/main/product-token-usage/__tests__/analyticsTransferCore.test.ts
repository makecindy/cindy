import { describe, expect, it, vi } from 'vitest';
import type { AnalyticsSettingsPayload } from '../../../shared/analyticsSettings.js';
import { createIpcError } from '../../../shared/ipc-errors.js';
import type { ModelPageConnection } from '../../../shared/officialModelPaging.js';
import { createAnalyticsTransfer } from '../analyticsTransferCore.js';

function createFixture(initial: Partial<AnalyticsSettingsPayload> = {}) {
  let state: AnalyticsSettingsPayload = {
    privacyConsentAccepted: true,
    analyticsEnabled: true,
    analyticsEnabledCustomized: false,
    legalTermsUpdateRequired: false,
    allowed: true,
    ...initial,
  };
  let scope: { dataOwnerId: string | null; ownerGeneration: number } | null = {
    dataOwnerId: 'owner-A',
    ownerGeneration: 1,
  };
  let account: string | null = 'owner-A';
  let eligible = true;
  let readError: Error | null = null;
  let publishError: Error | null = null;
  const streamAbort = new AbortController();
  let connection: ModelPageConnection | undefined = {
    instance: 'inst-1',
    id: 'conn-1',
    owner: { dataOwnerId: 'owner-A', ownerGeneration: 1 },
    signal: streamAbort.signal,
  };
  const published: Array<boolean | undefined> = [];
  const resumed: Array<() => void> = [];
  const drain = vi.fn(async () => {});
  const dispatch = vi.fn(async (call: () => Promise<void>, check: () => void) => {
    check();
    await call();
  });

  const transfer = createAnalyticsTransfer({
    drain,
    resume: (check) => {
      check();
      resumed.push(check);
    },
    account: () => account,
    eligible: () => eligible,
    read: () => {
      if (readError) throw readError;
      return { ...state };
    },
    publish: (explicitEnabled?: boolean) => {
      published.push(explicitEnabled);
      if (publishError) throw publishError;
    },
    dispatch,
  });

  const source = {
    scope: () => scope,
    connection: () => connection,
  };

  return {
    transfer,
    source,
    streamAbort,
    published,
    resumed,
    drain,
    setState(patch: Partial<AnalyticsSettingsPayload>) {
      state = { ...state, ...patch };
    },
    setScope(next: { dataOwnerId: string | null; ownerGeneration: number } | null) {
      scope = next;
    },
    setAccount(next: string | null) {
      account = next;
    },
    setEligible(next: boolean) {
      eligible = next;
    },
    setConnection(next: ModelPageConnection | undefined) {
      connection = next;
    },
    setReadError(next: Error | null) {
      readError = next;
    },
    setPublishError(next: Error | null) {
      publishError = next;
    },
  };
}

function receipt(step: string, ticket: string, overrides: Partial<{ enabled: boolean; consent: boolean; customized: boolean; batch: boolean }> = {}) {
  return {
    step,
    ticket,
    enabled: false,
    consent: true,
    customized: true,
    batch: false,
    ...overrides,
  };
}

describe('createAnalyticsTransfer post-finish reconciliation', () => {
  it('publishes persisted opt-out when finish fails with RESULT_UNKNOWN after host committed to disk', async () => {
    const f = createFixture();
    const doc = new AbortController();
    const unknownError = createIpcError('RESULT_UNKNOWN', 'Host reply lost');

    await expect(
      f.transfer.write(f.source, doc.signal, 'analytics:settings-set-enabled', [false], async (raw) => {
        const body = raw as { step: string };
        if (body.step === 'drain') return receipt('drain', 't1');
        if (body.step === 'apply') return receipt('apply', 't2');
        f.setState({ analyticsEnabled: false, analyticsEnabledCustomized: true, allowed: false });
        throw unknownError;
      }),
    ).rejects.toBe(unknownError);

    expect(f.published).toEqual([undefined]);
    expect(f.resumed).toHaveLength(0);
  });

  it('publishes persisted opt-out when originating document aborts during finish', async () => {
    const f = createFixture();
    const doc = new AbortController();

    await expect(
      f.transfer.write(f.source, doc.signal, 'analytics:settings-set-enabled', [false], async (raw) => {
        const body = raw as { step: string };
        if (body.step === 'drain') return receipt('drain', 't1');
        if (body.step === 'apply') return receipt('apply', 't2');
        f.setState({ analyticsEnabled: false, analyticsEnabledCustomized: true, allowed: false });
        doc.abort();
        return receipt('finish', 't3');
      }),
    ).rejects.toThrow('[PRECONDITION_FAILED]');

    expect(f.published).toEqual([undefined]);
    expect(f.resumed).toHaveLength(0);
  });

  it('publishes persisted opt-out when stream disconnects or receipt mismatches after host committed', async () => {
    const fStream = createFixture();
    const docStream = new AbortController();

    await expect(
      fStream.transfer.write(fStream.source, docStream.signal, 'analytics:settings-set-enabled', [false], async (raw) => {
        const body = raw as { step: string };
        if (body.step === 'drain') return receipt('drain', 't1');
        if (body.step === 'apply') return receipt('apply', 't2');
        fStream.setState({ analyticsEnabled: false, analyticsEnabledCustomized: true, allowed: false });
        fStream.streamAbort.abort();
        return receipt('finish', 't3');
      }),
    ).rejects.toThrow('[PRECONDITION_FAILED]');
    expect(fStream.published).toEqual([undefined]);

    const fReceipt = createFixture();
    const docReceipt = new AbortController();
    await expect(
      fReceipt.transfer.write(fReceipt.source, docReceipt.signal, 'analytics:settings-set-enabled', [false], async (raw) => {
        const body = raw as { step: string };
        if (body.step === 'drain') return receipt('drain', 't1');
        if (body.step === 'apply') return receipt('apply', 't2');
        fReceipt.setState({ analyticsEnabled: false, analyticsEnabledCustomized: true, allowed: false });
        return receipt('finish', 't3', { consent: false });
      }),
    ).rejects.toThrow('[PRECONDITION_FAILED]');
    expect(fReceipt.published).toEqual([undefined]);
    expect(fReceipt.resumed).toHaveLength(0);
  });

  it('reconciles persisted enable/reset on lost finish reply without arming delegated reporter', async () => {
    const f = createFixture({ analyticsEnabled: false, analyticsEnabledCustomized: true, allowed: false });
    const doc = new AbortController();

    await expect(
      f.transfer.write(f.source, doc.signal, 'analytics:settings-reset-enabled', [], async (raw) => {
        const body = raw as { step: string };
        if (body.step === 'drain') return receipt('drain', 't1', { enabled: true, customized: false });
        if (body.step === 'apply') return receipt('apply', 't2', { enabled: true, customized: false });
        f.setState({ analyticsEnabled: true, analyticsEnabledCustomized: false, allowed: true });
        throw createIpcError('RESULT_UNKNOWN', 'lost');
      }),
    ).rejects.toThrow('[RESULT_UNKNOWN]');

    expect(f.published).toEqual([undefined]);
    expect(f.resumed).toHaveLength(0);
    await f.transfer.tick();
    expect(f.resumed).toHaveLength(0);
  });

  it('reconciles persisted opt-out when same-owner retire occurs mid-finish', async () => {
    const f = createFixture();
    const doc = new AbortController();

    await expect(
      f.transfer.write(f.source, doc.signal, 'analytics:settings-set-enabled', [false], async (raw) => {
        const body = raw as { step: string };
        if (body.step === 'drain') return receipt('drain', 't1');
        if (body.step === 'apply') return receipt('apply', 't2');
        f.setState({ analyticsEnabled: false, analyticsEnabledCustomized: true, allowed: false });
        f.transfer.retire();
        return receipt('finish', 't3');
      }),
    ).rejects.toThrow('[PRECONDITION_FAILED]');

    expect(f.published).toEqual([undefined]);
  });

  it('skips reconciliation before finish or when disk settings did not change', async () => {
    const fPre = createFixture();
    const docPre = new AbortController();
    await expect(
      fPre.transfer.write(fPre.source, docPre.signal, 'analytics:settings-set-enabled', [false], async (raw) => {
        const body = raw as { step: string };
        if (body.step === 'drain') return receipt('drain', 't1');
        fPre.setState({ analyticsEnabled: false, analyticsEnabledCustomized: true, allowed: false });
        throw createIpcError('PRECONDITION_FAILED', 'failed in apply');
      }),
    ).rejects.toThrow('failed in apply');
    expect(fPre.published).toEqual([]);

    const fUnchanged = createFixture();
    const docUnchanged = new AbortController();
    await expect(
      fUnchanged.transfer.write(fUnchanged.source, docUnchanged.signal, 'analytics:settings-set-enabled', [false], async (raw) => {
        const body = raw as { step: string };
        if (body.step === 'drain') return receipt('drain', 't1');
        if (body.step === 'apply') return receipt('apply', 't2');
        throw createIpcError('RESULT_UNKNOWN', 'host never persisted');
      }),
    ).rejects.toThrow('[RESULT_UNKNOWN]');
    expect(fUnchanged.published).toEqual([]);
  });

  it('skips reconciliation on OWNER_CHANGED, owner/account switch, or after close', async () => {
    const fOwnerErr = createFixture();
    await expect(
      fOwnerErr.transfer.write(fOwnerErr.source, new AbortController().signal, 'analytics:settings-set-enabled', [false], async (raw) => {
        const body = raw as { step: string };
        if (body.step === 'drain') return receipt('drain', 't1');
        if (body.step === 'apply') return receipt('apply', 't2');
        fOwnerErr.setState({ analyticsEnabled: false, analyticsEnabledCustomized: true, allowed: false });
        throw createIpcError('OWNER_CHANGED', 'owner switched');
      }),
    ).rejects.toThrow('[OWNER_CHANGED]');
    expect(fOwnerErr.published).toEqual([]);

    const fSwitched = createFixture();
    await expect(
      fSwitched.transfer.write(fSwitched.source, new AbortController().signal, 'analytics:settings-set-enabled', [false], async (raw) => {
        const body = raw as { step: string };
        if (body.step === 'drain') return receipt('drain', 't1');
        if (body.step === 'apply') return receipt('apply', 't2');
        fSwitched.setState({ analyticsEnabled: false, analyticsEnabledCustomized: true, allowed: false });
        fSwitched.setScope({ dataOwnerId: 'owner-B', ownerGeneration: 2 });
        fSwitched.setAccount('owner-B');
        return receipt('finish', 't3');
      }),
    ).rejects.toThrow('[PRECONDITION_FAILED]');
    expect(fSwitched.published).toEqual([]);

    const fClosed = createFixture();
    await expect(
      fClosed.transfer.write(fClosed.source, new AbortController().signal, 'analytics:settings-set-enabled', [false], async (raw) => {
        const body = raw as { step: string };
        if (body.step === 'drain') return receipt('drain', 't1');
        if (body.step === 'apply') return receipt('apply', 't2');
        fClosed.setState({ analyticsEnabled: false, analyticsEnabledCustomized: true, allowed: false });
        await fClosed.transfer.close();
        return receipt('finish', 't3');
      }),
    ).rejects.toThrow('[PRECONDITION_FAILED]');
    expect(fClosed.published).toEqual([]);
  });

  it('preserves the original error when disk read or reconciliation publish throws', async () => {
    const fRead = createFixture();
    const originalReadErr = createIpcError('RESULT_UNKNOWN', 'lost reply');
    await expect(
      fRead.transfer.write(fRead.source, new AbortController().signal, 'analytics:settings-set-enabled', [false], async (raw) => {
        const body = raw as { step: string };
        if (body.step === 'drain') return receipt('drain', 't1');
        if (body.step === 'apply') return receipt('apply', 't2');
        fRead.setReadError(new Error('unreadable'));
        throw originalReadErr;
      }),
    ).rejects.toBe(originalReadErr);
    expect(fRead.published).toEqual([]);

    const fPub = createFixture();
    const originalPubErr = createIpcError('RESULT_UNKNOWN', 'lost reply 2');
    fPub.setPublishError(new Error('publish blew up'));
    await expect(
      fPub.transfer.write(fPub.source, new AbortController().signal, 'analytics:settings-set-enabled', [false], async (raw) => {
        const body = raw as { step: string };
        if (body.step === 'drain') return receipt('drain', 't1');
        if (body.step === 'apply') return receipt('apply', 't2');
        fPub.setState({ analyticsEnabled: false, analyticsEnabledCustomized: true, allowed: false });
        throw originalPubErr;
      }),
    ).rejects.toBe(originalPubErr);
    expect(fPub.published).toEqual([undefined]);
  });

  it('reconciles persisted opt-out when only ownerGeneration advances for the same account', async () => {
    const f = createFixture();
    const doc = new AbortController();

    await expect(
      f.transfer.write(f.source, doc.signal, 'analytics:settings-set-enabled', [false], async (raw) => {
        const body = raw as { step: string };
        if (body.step === 'drain') return receipt('drain', 't1');
        if (body.step === 'apply') return receipt('apply', 't2');
        f.setState({ analyticsEnabled: false, analyticsEnabledCustomized: true, allowed: false });
        f.setScope({ dataOwnerId: 'owner-A', ownerGeneration: 2 });
        return receipt('finish', 't3');
      }),
    ).rejects.toThrow('[PRECONDITION_FAILED]');

    expect(f.published).toEqual([undefined]);
    expect(f.resumed).toHaveLength(0);
  });

  it('reconciles opt-out when host finishes disk write shortly after RESULT_UNKNOWN and cancels on close or owner switch', async () => {
    vi.useFakeTimers();
    try {
      const f = createFixture();
      const doc = new AbortController();

      await expect(
        f.transfer.write(f.source, doc.signal, 'analytics:settings-set-enabled', [false], async (raw) => {
          const body = raw as { step: string };
          if (body.step === 'drain') return receipt('drain', 't1');
          if (body.step === 'apply') return receipt('apply', 't2');
          throw createIpcError('RESULT_UNKNOWN', 'host still fsyncing');
        }),
      ).rejects.toThrow('[RESULT_UNKNOWN]');

      expect(f.published).toEqual([]);
      f.setState({ analyticsEnabled: false, analyticsEnabledCustomized: true, allowed: false });
      await vi.advanceTimersByTimeAsync(60);
      expect(f.published).toEqual([undefined]);
      expect(f.resumed).toHaveLength(0);

      const fSwitch = createFixture();
      await expect(
        fSwitch.transfer.write(fSwitch.source, new AbortController().signal, 'analytics:settings-set-enabled', [false], async (raw) => {
          const body = raw as { step: string };
          if (body.step === 'drain') return receipt('drain', 't1');
          if (body.step === 'apply') return receipt('apply', 't2');
          throw createIpcError('RESULT_UNKNOWN', 'host still fsyncing');
        }),
      ).rejects.toThrow('[RESULT_UNKNOWN]');
      fSwitch.setScope({ dataOwnerId: 'owner-B', ownerGeneration: 2 });
      fSwitch.setAccount('owner-B');
      fSwitch.setState({ analyticsEnabled: false, analyticsEnabledCustomized: true, allowed: false });
      await vi.advanceTimersByTimeAsync(1_500);
      expect(fSwitch.published).toEqual([]);

      const fClose = createFixture();
      await expect(
        fClose.transfer.write(fClose.source, new AbortController().signal, 'analytics:settings-set-enabled', [false], async (raw) => {
          const body = raw as { step: string };
          if (body.step === 'drain') return receipt('drain', 't1');
          if (body.step === 'apply') return receipt('apply', 't2');
          throw createIpcError('RESULT_UNKNOWN', 'host still fsyncing');
        }),
      ).rejects.toThrow('[RESULT_UNKNOWN]');
      await fClose.transfer.close();
      fClose.setState({ analyticsEnabled: false, analyticsEnabledCustomized: true, allowed: false });
      await vi.advanceTimersByTimeAsync(1_500);
      expect(fClose.published).toEqual([]);
    } finally {
      vi.useRealTimers();
    }
  });

  it('preserves pending reconciliation across a failed retry, handles missing baseline, and skips retries on definitive rejections', async () => {
    vi.useFakeTimers();
    try {
      const fRetry = createFixture();
      await expect(
        fRetry.transfer.write(fRetry.source, new AbortController().signal, 'analytics:settings-set-enabled', [false], async (raw) => {
          const body = raw as { step: string };
          if (body.step === 'drain') return receipt('drain', 't1');
          if (body.step === 'apply') return receipt('apply', 't2');
          throw createIpcError('RESULT_UNKNOWN', 'host still fsyncing');
        }),
      ).rejects.toThrow('[RESULT_UNKNOWN]');
      await expect(
        fRetry.transfer.write(fRetry.source, new AbortController().signal, 'analytics:settings-set-enabled', [false], async () => {
          throw createIpcError('PRECONDITION_FAILED', 'drain rejected');
        }),
      ).rejects.toThrow('drain rejected');
      fRetry.setState({ analyticsEnabled: false, analyticsEnabledCustomized: true, allowed: false });
      await vi.advanceTimersByTimeAsync(60);
      expect(fRetry.published).toEqual([undefined]);

      const fMissingBase = createFixture();
      await expect(
        fMissingBase.transfer.write(fMissingBase.source, new AbortController().signal, 'analytics:settings-set-enabled', [false], async (raw) => {
          const body = raw as { step: string };
          if (body.step === 'drain') return receipt('drain', 't1');
          if (body.step === 'apply') {
            fMissingBase.setReadError(new Error('transient read error'));
            return receipt('apply', 't2');
          }
          fMissingBase.setReadError(null);
          throw createIpcError('RESULT_UNKNOWN', 'host still fsyncing');
        }),
      ).rejects.toThrow('[RESULT_UNKNOWN]');
      expect(fMissingBase.published).toEqual([]);
      fMissingBase.setState({ analyticsEnabled: false, analyticsEnabledCustomized: true, allowed: false });
      await vi.advanceTimersByTimeAsync(60);
      expect(fMissingBase.published).toEqual([undefined]);

      const fDefinitive = createFixture();
      await expect(
        fDefinitive.transfer.write(fDefinitive.source, new AbortController().signal, 'analytics:settings-set-enabled', [false], async (raw) => {
          const body = raw as { step: string };
          if (body.step === 'drain') return receipt('drain', 't1');
          if (body.step === 'apply') return receipt('apply', 't2');
          throw createIpcError('PERMISSION_DENIED', 'rejected cleanly');
        }),
      ).rejects.toThrow('[PERMISSION_DENIED]');
      fDefinitive.setState({ analyticsEnabled: false, analyticsEnabledCustomized: true, allowed: false });
      await vi.advanceTimersByTimeAsync(1_500);
      expect(fDefinitive.published).toEqual([]);

      const fConsecutive = createFixture();
      await expect(
        fConsecutive.transfer.write(fConsecutive.source, new AbortController().signal, 'analytics:settings-set-enabled', [false], async (raw) => {
          const body = raw as { step: string };
          if (body.step === 'drain') return receipt('drain', 't1');
          if (body.step === 'apply') return receipt('apply', 't2');
          throw createIpcError('RESULT_UNKNOWN', 'first lost');
        }),
      ).rejects.toThrow('[RESULT_UNKNOWN]');
      fConsecutive.setState({ analyticsEnabled: false, analyticsEnabledCustomized: true, allowed: false });
      await expect(
        fConsecutive.transfer.write(fConsecutive.source, new AbortController().signal, 'analytics:settings-set-enabled', [false], async (raw) => {
          const body = raw as { step: string };
          if (body.step === 'drain') return receipt('drain', 't3');
          if (body.step === 'apply') return receipt('apply', 't4');
          throw createIpcError('RESULT_UNKNOWN', 'second lost');
        }),
      ).rejects.toThrow('[RESULT_UNKNOWN]');
      expect(fConsecutive.published).toEqual([undefined]);

      const fPostFinishRead = createFixture();
      await expect(
        fPostFinishRead.transfer.write(fPostFinishRead.source, new AbortController().signal, 'analytics:settings-set-enabled', [false], async (raw) => {
          const body = raw as { step: string };
          if (body.step === 'drain') return receipt('drain', 't1');
          if (body.step === 'apply') return receipt('apply', 't2');
          fPostFinishRead.setState({ analyticsEnabled: false, analyticsEnabledCustomized: true, allowed: false });
          fPostFinishRead.setReadError(createIpcError('PRECONDITION_FAILED', 'unreadable momentarily'));
          return receipt('finish', 't3');
        }),
      ).rejects.toThrow('[PRECONDITION_FAILED]');
      expect(fPostFinishRead.published).toEqual([]);
      fPostFinishRead.setReadError(null);
      await vi.advanceTimersByTimeAsync(60);
      expect(fPostFinishRead.published).toEqual([undefined]);

      const fExternalRetire = createFixture({ analyticsEnabled: false, analyticsEnabledCustomized: true, allowed: false });
      await expect(
        fExternalRetire.transfer.write(fExternalRetire.source, new AbortController().signal, 'analytics:settings-set-enabled', [true], async (raw) => {
          const body = raw as { step: string };
          if (body.step === 'drain') return receipt('drain', 't1', { enabled: true });
          if (body.step === 'apply') return receipt('apply', 't2', { enabled: true });
          throw createIpcError('RESULT_UNKNOWN', 'enable lost');
        }),
      ).rejects.toThrow('[RESULT_UNKNOWN]');
      fExternalRetire.setState({ analyticsEnabled: true, analyticsEnabledCustomized: true, allowed: true });
      fExternalRetire.transfer.retire();
      await expect(
        fExternalRetire.transfer.write(fExternalRetire.source, new AbortController().signal, 'analytics:settings-set-enabled', [false], async (raw) => {
          const body = raw as { step: string };
          if (body.step === 'drain') return receipt('drain', 't3');
          if (body.step === 'apply') return receipt('apply', 't4');
          fExternalRetire.setState({ analyticsEnabled: false, analyticsEnabledCustomized: true, allowed: false });
          throw createIpcError('RESULT_UNKNOWN', 'disable lost');
        }),
      ).rejects.toThrow('[RESULT_UNKNOWN]');
      expect(fExternalRetire.published).toEqual([undefined]);

      const fMissingConsecutive = createFixture();
      await expect(
        fMissingConsecutive.transfer.write(fMissingConsecutive.source, new AbortController().signal, 'analytics:settings-set-enabled', [false], async (raw) => {
          const body = raw as { step: string };
          if (body.step === 'drain') return receipt('drain', 't1');
          if (body.step === 'apply') {
            fMissingConsecutive.setReadError(new Error('transient read error'));
            return receipt('apply', 't2');
          }
          fMissingConsecutive.setReadError(null);
          throw createIpcError('RESULT_UNKNOWN', 'first lost');
        }),
      ).rejects.toThrow('[RESULT_UNKNOWN]');
      fMissingConsecutive.setState({ analyticsEnabled: false, analyticsEnabledCustomized: true, allowed: false });
      await expect(
        fMissingConsecutive.transfer.write(fMissingConsecutive.source, new AbortController().signal, 'analytics:settings-set-enabled', [false], async (raw) => {
          const body = raw as { step: string };
          if (body.step === 'drain') return receipt('drain', 't3');
          if (body.step === 'apply') return receipt('apply', 't4');
          throw createIpcError('RESULT_UNKNOWN', 'second lost');
        }),
      ).rejects.toThrow('[RESULT_UNKNOWN]');
      expect(fMissingConsecutive.published).toEqual([undefined]);

      const fPubRetry = createFixture();
      fPubRetry.setPublishError(new Error('transient publish error'));
      await expect(
        fPubRetry.transfer.write(fPubRetry.source, new AbortController().signal, 'analytics:settings-set-enabled', [false], async (raw) => {
          const body = raw as { step: string };
          if (body.step === 'drain') return receipt('drain', 't1');
          if (body.step === 'apply') return receipt('apply', 't2');
          fPubRetry.setState({ analyticsEnabled: false, analyticsEnabledCustomized: true, allowed: false });
          throw createIpcError('RESULT_UNKNOWN', 'lost');
        }),
      ).rejects.toThrow('[RESULT_UNKNOWN]');
      expect(fPubRetry.published).toEqual([undefined]);
      fPubRetry.setPublishError(null);
      await vi.advanceTimersByTimeAsync(60);
      expect(fPubRetry.published).toEqual([undefined, undefined]);

      const fLateTick = createFixture();
      await expect(
        fLateTick.transfer.write(fLateTick.source, new AbortController().signal, 'analytics:settings-set-enabled', [false], async (raw) => {
          const body = raw as { step: string };
          if (body.step === 'drain') return receipt('drain', 't1');
          if (body.step === 'apply') return receipt('apply', 't2');
          throw createIpcError('RESULT_UNKNOWN', 'very slow fsync');
        }),
      ).rejects.toThrow('[RESULT_UNKNOWN]');
      await vi.advanceTimersByTimeAsync(20_000);
      expect(fLateTick.published).toEqual([]);
      fLateTick.setState({ analyticsEnabled: false, analyticsEnabledCustomized: true, allowed: false });
      await fLateTick.transfer.tick();
      expect(fLateTick.published).toEqual([undefined]);

      const fIntermediateThenDisable = createFixture({
        analyticsEnabled: false,
        analyticsEnabledCustomized: true,
        allowed: false,
      });
      await expect(
        fIntermediateThenDisable.transfer.write(fIntermediateThenDisable.source, new AbortController().signal, 'analytics:settings-set-enabled', [true], async (raw) => {
          const body = raw as { step: string };
          if (body.step === 'drain') return receipt('drain', 't1', { enabled: true });
          if (body.step === 'apply') return receipt('apply', 't2', { enabled: true });
          throw createIpcError('RESULT_UNKNOWN', 'enable uncertain');
        }),
      ).rejects.toThrow('[RESULT_UNKNOWN]');
      expect(fIntermediateThenDisable.published).toEqual([]);
      fIntermediateThenDisable.setState({
        analyticsEnabled: true,
        analyticsEnabledCustomized: true,
        allowed: true,
      });
      await expect(
        fIntermediateThenDisable.transfer.write(fIntermediateThenDisable.source, new AbortController().signal, 'analytics:settings-set-enabled', [false], async (raw) => {
          const body = raw as { step: string };
          if (body.step === 'drain') return receipt('drain', 't3');
          if (body.step === 'apply') return receipt('apply', 't4');
          throw createIpcError('RESULT_UNKNOWN', 'disable uncertain before disk');
        }),
      ).rejects.toThrow('[RESULT_UNKNOWN]');
      expect(fIntermediateThenDisable.published).toEqual([undefined]);
      await vi.advanceTimersByTimeAsync(60);
      expect(fIntermediateThenDisable.published).toEqual([undefined]);
      fIntermediateThenDisable.setState({
        analyticsEnabled: false,
        analyticsEnabledCustomized: true,
        allowed: false,
      });
      await vi.advanceTimersByTimeAsync(160);
      expect(fIntermediateThenDisable.published).toEqual([undefined, undefined]);
      await vi.advanceTimersByTimeAsync(20_000);
      expect(fIntermediateThenDisable.published).toEqual([undefined, undefined]);

      const fIntermediateThenLateTick = createFixture({
        analyticsEnabled: false,
        analyticsEnabledCustomized: true,
        allowed: false,
      });
      await expect(
        fIntermediateThenLateTick.transfer.write(fIntermediateThenLateTick.source, new AbortController().signal, 'analytics:settings-set-enabled', [true], async (raw) => {
          const body = raw as { step: string };
          if (body.step === 'drain') return receipt('drain', 't1', { enabled: true });
          if (body.step === 'apply') return receipt('apply', 't2', { enabled: true });
          throw createIpcError('RESULT_UNKNOWN', 'enable uncertain');
        }),
      ).rejects.toThrow('[RESULT_UNKNOWN]');
      fIntermediateThenLateTick.setState({
        analyticsEnabled: true,
        analyticsEnabledCustomized: true,
        allowed: true,
      });
      await expect(
        fIntermediateThenLateTick.transfer.write(fIntermediateThenLateTick.source, new AbortController().signal, 'analytics:settings-set-enabled', [false], async (raw) => {
          const body = raw as { step: string };
          if (body.step === 'drain') return receipt('drain', 't3');
          if (body.step === 'apply') return receipt('apply', 't4');
          throw createIpcError('RESULT_UNKNOWN', 'disable uncertain');
        }),
      ).rejects.toThrow('[RESULT_UNKNOWN]');
      expect(fIntermediateThenLateTick.published).toEqual([undefined]);
      await vi.advanceTimersByTimeAsync(20_000);
      expect(fIntermediateThenLateTick.published).toEqual([undefined]);
      fIntermediateThenLateTick.setState({
        analyticsEnabled: false,
        analyticsEnabledCustomized: true,
        allowed: false,
      });
      await fIntermediateThenLateTick.transfer.tick();
      expect(fIntermediateThenLateTick.published).toEqual([undefined, undefined]);
      await fIntermediateThenLateTick.transfer.tick();
      expect(fIntermediateThenLateTick.published).toEqual([undefined, undefined]);

      const fRetryIntermediateThenDisable = createFixture({
        analyticsEnabled: false,
        analyticsEnabledCustomized: true,
        allowed: false,
      });
      await expect(
        fRetryIntermediateThenDisable.transfer.write(fRetryIntermediateThenDisable.source, new AbortController().signal, 'analytics:settings-set-enabled', [true], async (raw) => {
          const body = raw as { step: string };
          if (body.step === 'drain') return receipt('drain', 't1', { enabled: true });
          if (body.step === 'apply') return receipt('apply', 't2', { enabled: true });
          throw createIpcError('RESULT_UNKNOWN', 'enable uncertain');
        }),
      ).rejects.toThrow('[RESULT_UNKNOWN]');
      await expect(
        fRetryIntermediateThenDisable.transfer.write(fRetryIntermediateThenDisable.source, new AbortController().signal, 'analytics:settings-set-enabled', [false], async (raw) => {
          const body = raw as { step: string };
          if (body.step === 'drain') return receipt('drain', 't3');
          if (body.step === 'apply') return receipt('apply', 't4');
          throw createIpcError('RESULT_UNKNOWN', 'disable uncertain');
        }),
      ).rejects.toThrow('[RESULT_UNKNOWN]');
      expect(fRetryIntermediateThenDisable.published).toEqual([]);
      fRetryIntermediateThenDisable.setState({
        analyticsEnabled: true,
        analyticsEnabledCustomized: true,
        allowed: true,
      });
      await vi.advanceTimersByTimeAsync(60);
      expect(fRetryIntermediateThenDisable.published).toEqual([undefined]);
      await vi.advanceTimersByTimeAsync(160);
      expect(fRetryIntermediateThenDisable.published).toEqual([undefined]);
      fRetryIntermediateThenDisable.setState({
        analyticsEnabled: false,
        analyticsEnabledCustomized: true,
        allowed: false,
      });
      await vi.advanceTimersByTimeAsync(360);
      expect(fRetryIntermediateThenDisable.published).toEqual([undefined, undefined]);

      const fSameAccountOwnerChanged = createFixture();
      await expect(
        fSameAccountOwnerChanged.transfer.write(
          fSameAccountOwnerChanged.source,
          new AbortController().signal,
          'analytics:settings-set-enabled',
          [false],
          async (raw) => {
            const body = raw as { step: string };
            if (body.step === 'drain') return receipt('drain', 't1');
            if (body.step === 'apply') return receipt('apply', 't2');
            fSameAccountOwnerChanged.setState({
              analyticsEnabled: false,
              analyticsEnabledCustomized: true,
              allowed: false,
            });
            throw createIpcError('OWNER_CHANGED', 'generation bumped');
          },
        ),
      ).rejects.toThrow('[OWNER_CHANGED]');
      expect(fSameAccountOwnerChanged.published).toEqual([]);
      await vi.advanceTimersByTimeAsync(60);
      expect(fSameAccountOwnerChanged.published).toEqual([]);
      fSameAccountOwnerChanged.setScope({ dataOwnerId: 'owner-A', ownerGeneration: 2 });
      await vi.advanceTimersByTimeAsync(160);
      expect(fSameAccountOwnerChanged.published).toEqual([undefined]);
      expect(fSameAccountOwnerChanged.resumed).toHaveLength(0);

      const fCrossAccountOwnerChanged = createFixture();
      await expect(
        fCrossAccountOwnerChanged.transfer.write(
          fCrossAccountOwnerChanged.source,
          new AbortController().signal,
          'analytics:settings-set-enabled',
          [false],
          async (raw) => {
            const body = raw as { step: string };
            if (body.step === 'drain') return receipt('drain', 't1');
            if (body.step === 'apply') return receipt('apply', 't2');
            fCrossAccountOwnerChanged.setState({
              analyticsEnabled: false,
              analyticsEnabledCustomized: true,
              allowed: false,
            });
            throw createIpcError('OWNER_CHANGED', 'account switched');
          },
        ),
      ).rejects.toThrow('[OWNER_CHANGED]');
      fCrossAccountOwnerChanged.setScope({ dataOwnerId: 'owner-B', ownerGeneration: 2 });
      await vi.advanceTimersByTimeAsync(160);
      expect(fCrossAccountOwnerChanged.published).toEqual([]);

      const fMissingBaselineOpposite = createFixture();
      await expect(
        fMissingBaselineOpposite.transfer.write(
          fMissingBaselineOpposite.source,
          new AbortController().signal,
          'analytics:settings-set-enabled',
          [false],
          async (raw) => {
            const body = raw as { step: string };
            if (body.step === 'drain') return receipt('drain', 't1');
            if (body.step === 'apply') {
              fMissingBaselineOpposite.setReadError(new Error('transient read error'));
              return receipt('apply', 't2');
            }
            fMissingBaselineOpposite.setReadError(null);
            throw createIpcError('RESULT_UNKNOWN', 'disable uncertain');
          },
        ),
      ).rejects.toThrow('[RESULT_UNKNOWN]');
      fMissingBaselineOpposite.setState({
        analyticsEnabled: false,
        analyticsEnabledCustomized: true,
        allowed: false,
      });
      await expect(
        fMissingBaselineOpposite.transfer.write(
          fMissingBaselineOpposite.source,
          new AbortController().signal,
          'analytics:settings-set-enabled',
          [true],
          async (raw) => {
            const body = raw as { step: string };
            if (body.step === 'drain') return receipt('drain', 't3', { enabled: true });
            if (body.step === 'apply') return receipt('apply', 't4', { enabled: true });
            throw createIpcError('RESULT_UNKNOWN', 'enable uncertain');
          },
        ),
      ).rejects.toThrow('[RESULT_UNKNOWN]');
      expect(fMissingBaselineOpposite.published).toEqual([undefined]);
      await vi.advanceTimersByTimeAsync(60);
      expect(fMissingBaselineOpposite.published).toEqual([undefined]);
      fMissingBaselineOpposite.setState({
        analyticsEnabled: true,
        analyticsEnabledCustomized: true,
        allowed: true,
      });
      await vi.advanceTimersByTimeAsync(160);
      expect(fMissingBaselineOpposite.published).toEqual([undefined, undefined]);

      const fVerifiedPublishFail = createFixture();
      fVerifiedPublishFail.setPublishError(new Error('listener failed'));
      await expect(
        fVerifiedPublishFail.transfer.write(
          fVerifiedPublishFail.source,
          new AbortController().signal,
          'analytics:settings-set-enabled',
          [false],
          async (raw) => {
            const body = raw as { step: string };
            if (body.step === 'drain') return receipt('drain', 't1');
            if (body.step === 'apply') return receipt('apply', 't2');
            fVerifiedPublishFail.setState({
              analyticsEnabled: false,
              analyticsEnabledCustomized: true,
              allowed: false,
            });
            return receipt('finish', 't3');
          },
        ),
      ).rejects.toThrow('listener failed');
      expect(fVerifiedPublishFail.published).toEqual([false, undefined]);
      fVerifiedPublishFail.setPublishError(null);
      await vi.advanceTimersByTimeAsync(60);
      expect(fVerifiedPublishFail.published).toEqual([false, undefined, undefined]);

      const fSameGenRevalidate = createFixture();
      let resolveRefresh: ((ok: boolean) => void) | undefined;
      const sourceWithRefresh = {
        ...fSameGenRevalidate.source,
        refreshOwner: () => new Promise<boolean>((resolve) => { resolveRefresh = resolve; }),
      };
      await expect(
        fSameGenRevalidate.transfer.write(
          sourceWithRefresh,
          new AbortController().signal,
          'analytics:settings-set-enabled',
          [false],
          async (raw) => {
            const body = raw as { step: string };
            if (body.step === 'drain') return receipt('drain', 't1');
            if (body.step === 'apply') return receipt('apply', 't2');
            fSameGenRevalidate.setState({
              analyticsEnabled: false,
              analyticsEnabledCustomized: true,
              allowed: false,
            });
            throw createIpcError('OWNER_CHANGED', 'reply scope retired');
          },
        ),
      ).rejects.toThrow('[OWNER_CHANGED]');
      expect(fSameGenRevalidate.published).toEqual([]);
      await vi.advanceTimersByTimeAsync(200);
      expect(fSameGenRevalidate.published).toEqual([]);
      resolveRefresh?.(true);
      await Promise.resolve();
      await Promise.resolve();
      expect(fSameGenRevalidate.published).toEqual([undefined]);

      const fRetryRefresh = createFixture();
      let refreshCalls = 0;
      const sourceWithFlakyRefresh = {
        ...fRetryRefresh.source,
        refreshOwner: async () => {
          refreshCalls += 1;
          return refreshCalls >= 2;
        },
      };
      await expect(
        fRetryRefresh.transfer.write(
          sourceWithFlakyRefresh,
          new AbortController().signal,
          'analytics:settings-set-enabled',
          [false],
          async (raw) => {
            const body = raw as { step: string };
            if (body.step === 'drain') return receipt('drain', 't1');
            if (body.step === 'apply') return receipt('apply', 't2');
            fRetryRefresh.setState({
              analyticsEnabled: false,
              analyticsEnabledCustomized: true,
              allowed: false,
            });
            throw createIpcError('OWNER_CHANGED', 'reply scope retired');
          },
        ),
      ).rejects.toThrow('[OWNER_CHANGED]');
      expect(fRetryRefresh.published).toEqual([]);
      await vi.advanceTimersByTimeAsync(60);
      await Promise.resolve();
      await Promise.resolve();
      expect(refreshCalls).toBe(2);
      expect(fRetryRefresh.published).toEqual([undefined]);

      const fReturnToOriginal = createFixture({
        analyticsEnabled: false,
        analyticsEnabledCustomized: true,
        allowed: false,
      });
      await expect(
        fReturnToOriginal.transfer.write(
          fReturnToOriginal.source,
          new AbortController().signal,
          'analytics:settings-set-enabled',
          [true],
          async (raw) => {
            const body = raw as { step: string };
            if (body.step === 'drain') return receipt('drain', 't1', { enabled: true });
            if (body.step === 'apply') return receipt('apply', 't2', { enabled: true });
            throw createIpcError('RESULT_UNKNOWN', 'enable uncertain');
          },
        ),
      ).rejects.toThrow('[RESULT_UNKNOWN]');
      fReturnToOriginal.setState({
        analyticsEnabled: true,
        analyticsEnabledCustomized: true,
        allowed: true,
      });
      await expect(
        fReturnToOriginal.transfer.write(
          fReturnToOriginal.source,
          new AbortController().signal,
          'analytics:settings-set-enabled',
          [false],
          async (raw) => {
            const body = raw as { step: string };
            if (body.step === 'drain') return receipt('drain', 't3');
            if (body.step === 'apply') return receipt('apply', 't4');
            fReturnToOriginal.setState({
              analyticsEnabled: false,
              analyticsEnabledCustomized: true,
              allowed: false,
            });
            throw createIpcError('RESULT_UNKNOWN', 'disable uncertain after commit');
          },
        ),
      ).rejects.toThrow('[RESULT_UNKNOWN]');
      expect(fReturnToOriginal.published).toEqual([undefined]);

      let externalAccepting = false;
      const publishedWhileAccepting: Array<boolean | undefined> = [];
      let acceptingState: AnalyticsSettingsPayload = {
        privacyConsentAccepted: true,
        analyticsEnabled: true,
        analyticsEnabledCustomized: false,
        legalTermsUpdateRequired: false,
        allowed: true,
      };
      const acceptingTransfer = createAnalyticsTransfer({
        drain: async () => {},
        resume: () => {},
        account: () => 'owner-A',
        eligible: () => true,
        read: () => ({ ...acceptingState }),
        publish: (explicitEnabled?: boolean) => { publishedWhileAccepting.push(explicitEnabled); },
        accepting: () => externalAccepting,
        dispatch: async (call, check) => { check(); await call(); },
      });
      const acceptingConnection: ModelPageConnection = {
        instance: 'inst-1',
        id: 'conn-1',
        owner: { dataOwnerId: 'owner-A', ownerGeneration: 1 },
        signal: new AbortController().signal,
      };
      const acceptingSource = {
        scope: () => ({ dataOwnerId: 'owner-A', ownerGeneration: 1 }),
        connection: () => acceptingConnection,
      };
      await expect(
        acceptingTransfer.write(
          acceptingSource,
          new AbortController().signal,
          'analytics:settings-set-enabled',
          [false],
          async (raw) => {
            const body = raw as { step: string };
            if (body.step === 'drain') return receipt('drain', 't1');
            if (body.step === 'apply') return receipt('apply', 't2');
            throw createIpcError('RESULT_UNKNOWN', 'lost');
          },
        ),
      ).rejects.toThrow('[RESULT_UNKNOWN]');
      externalAccepting = true;
      acceptingTransfer.pauseReconcile();
      acceptingState = { ...acceptingState, analyticsEnabled: false, analyticsEnabledCustomized: true, allowed: false };
      await vi.advanceTimersByTimeAsync(200);
      await acceptingTransfer.tick();
      expect(publishedWhileAccepting).toEqual([]);
      externalAccepting = false;
      acceptingTransfer.resumeReconcile();
      await vi.advanceTimersByTimeAsync(60);
      expect(publishedWhileAccepting).toEqual([undefined]);
    } finally {
      vi.useRealTimers();
    }
  });
});
