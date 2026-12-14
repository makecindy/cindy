import { useEffect, useMemo, useState } from 'react';

import {
  applyHtmlResourceUrls,
  bytesForDataUriChars,
  collectHtmlLocalResourceRefs,
  dataUriCharsForBytes,
  planHtmlResourceFetches,
  HTML_RESOURCE_MAX_BYTES,
  HTML_RESOURCE_TOTAL_MAX_CHARS,
  type HtmlResourceFetchTarget,
} from '@/session/htmlLocalResources';

const FETCH_CONCURRENCY = 4;

export interface HtmlResourceFetchOutcome {
  urlByAbsPath: Map<string, string>;
  failed: number;
  overBudget: number;
}

export async function fetchHtmlResourceUrls(
  targets: readonly HtmlResourceFetchTarget[],
  fetchOne: (
    target: HtmlResourceFetchTarget,
    limits: { baseDir: string; maxBytes: number },
  ) => Promise<string>,
  options: {
    concurrency?: number;
    isCancelled?: () => boolean;
    totalBudgetChars?: number;
    perResourceMaxBytes?: number;
    baseDirAbsPath?: string;
  } = {},
): Promise<HtmlResourceFetchOutcome> {
  const concurrency = Math.max(1, options.concurrency ?? FETCH_CONCURRENCY);
  const isCancelled = options.isCancelled ?? (() => false);
  const totalBudget = options.totalBudgetChars ?? HTML_RESOURCE_TOTAL_MAX_CHARS;
  const perResourceMaxBytes = options.perResourceMaxBytes ?? HTML_RESOURCE_MAX_BYTES;
  const baseDir = options.baseDirAbsPath ?? '';
  const urlByAbsPath = new Map<string, string>();
  let failed = 0;
  let overBudget = 0;
  let cursor = 0;

  let reservedChars = 0;
  let inFlight = 0;
  let settleGen = 0;
  let waiters: Array<() => void> = [];
  const notifySettled = (): void => {
    settleGen += 1;
    const woken = waiters;
    waiters = [];
    for (const wake of woken) wake();
  };
  const waitForSettleSince = (gen: number): Promise<void> =>
    gen !== settleGen ? Promise.resolve() : new Promise<void>((r) => { waiters.push(r); });
  let budgetExhausted = false;

  const worker = async (): Promise<void> => {
    for (;;) {
      if (isCancelled()) return;
      const index = cursor;
      cursor += 1;
      if (index >= targets.length) return;
      const target = targets[index];
      const refCount = Number.isFinite(target.refCount) && target.refCount > 0
        ? target.refCount
        : 1;

      let reserveChars = 0;
      let capBytes = 0;
      for (;;) {
        if (isCancelled()) return;
        if (budgetExhausted) break;
        const availableChars = totalBudget - reservedChars;
        capBytes = Math.min(
          perResourceMaxBytes,
          bytesForDataUriChars(Math.floor(availableChars / refCount)),
        );
        if (capBytes > 0) {
          reserveChars = dataUriCharsForBytes(capBytes) * refCount;
          reservedChars += reserveChars;
          break;
        }
        const gen = settleGen;
        if (inFlight > 0) {
          await waitForSettleSince(gen);
          continue;
        }
        budgetExhausted = true;
        break;
      }
      if (reserveChars === 0) {
        overBudget += 1;
        continue;
      }

      inFlight += 1;
      try {
        const dataUri = await fetchOne(target, { baseDir, maxBytes: capBytes });
        if (!dataUri) {
          failed += 1;
          continue;
        }
        const inlinedChars = dataUri.length * refCount;
        if (inlinedChars > reserveChars) {
          budgetExhausted = true;
          overBudget += 1;
          continue;
        }
        urlByAbsPath.set(target.absPath, dataUri);
        reservedChars -= reserveChars - inlinedChars;
        reserveChars = 0;
      } catch {
        failed += 1;
      } finally {
        inFlight -= 1;
        if (reserveChars > 0) reservedChars -= reserveChars;
        notifySettled();
      }
    }
  };

  await Promise.all(
    Array.from({ length: Math.min(concurrency, targets.length) }, worker),
  );
  return { urlByAbsPath, failed, overBudget };
}

export interface HtmlLocalResourceState {
  html: string;
  loading: boolean;
  total: number;
  failed: number;
  overLimit: number;
  overBudget: number;
}

export function useHtmlLocalResources(
  html: string,
  baseDirAbsPath: string,
  fetchResourceDataUri: (
    target: HtmlResourceFetchTarget,
    limits: { baseDir: string; maxBytes: number },
  ) => Promise<string>,
): HtmlLocalResourceState {
  const refs = useMemo(
    () => collectHtmlLocalResourceRefs(html, baseDirAbsPath),
    [baseDirAbsPath, html],
  );
  const plan = useMemo(() => planHtmlResourceFetches(refs), [refs]);
  const [outcome, setOutcome] = useState<
    { html: string; failed: number; overBudget: number } | null
  >(null);

  useEffect(() => {
    if (plan.targets.length === 0) {
      setOutcome(null);
      return undefined;
    }
    let cancelled = false;
    setOutcome(null);

    void fetchHtmlResourceUrls(plan.targets, fetchResourceDataUri, {
      isCancelled: () => cancelled,
      baseDirAbsPath: baseDirAbsPath,
    }).then(({ urlByAbsPath, failed, overBudget }) => {
      if (cancelled) return;
      setOutcome({
        html: applyHtmlResourceUrls(html, refs, urlByAbsPath),
        failed,
        overBudget,
      });
    });

    return () => {
      cancelled = true;
    };
  }, [baseDirAbsPath, fetchResourceDataUri, html, plan, refs]);

  const needsFetch = plan.targets.length > 0;
  return {
    html: outcome?.html ?? html,
    loading: needsFetch && outcome === null,
    total: plan.targets.length,
    failed: outcome?.failed ?? 0,
    overLimit: plan.skipped,
    overBudget: outcome?.overBudget ?? 0,
  };
}
