import { useState, useEffect, useCallback, useRef } from 'react';
import { useTranslation } from 'react-i18next';

import {
  fetchReleaseNotes,
  fetchReleaseNotesIndex,
  type ReleaseNotes,
} from '@/release-notes';
import { useLocale } from '@/hooks/useLocale';
import type { SupportedLocale } from '@/i18n';
import { toast } from '@/lib/toast';
import { createLogger } from '@/lib/logger';

const log = createLogger('UseUpdateNotice');

const STORAGE_KEY = 'xdt-maker:lastReadVersion';

const MAX_AGGREGATED_VERSIONS = 5;

const PREVIEW_INDEX_BUDGET_MS = 3000;

const AUTO_NOTICE_RETRY_DELAY_MS = 2000;

function cmpVersion(a: string, b: string): number {
  const pa = a.split('.').map(Number);
  const pb = b.split('.').map(Number);
  for (let i = 0; i < Math.max(pa.length, pb.length); i++) {
    const diff = (pa[i] ?? 0) - (pb[i] ?? 0);
    if (diff !== 0) return diff;
  }
  return 0;
}

export type UpdateNoticeMode = 'auto' | 'manual';

export interface UseUpdateNoticeReturn {
  open: boolean;
  mode: UpdateNoticeMode | null;
  releaseNotes: ReleaseNotes[] | null;
  allVersions: string[] | null;
  loadVersion: (version: string) => Promise<ReleaseNotes | null>;
  dismiss: () => void;
  onOpen: () => void;
  onOpenVersion: (pendingVersion: string) => void;
}

function versionsToFetch(
  index: string[] | null,
  lastRead: string | null,
  appVersion: string,
): string[] {
  if (lastRead === null || !index) return [appVersion];
  const curIdx = index.indexOf(appVersion);
  if (curIdx === -1) return [appVersion];
  const lastIdx = index.indexOf(lastRead);
  if (lastIdx === -1) {
    const insertIdx = index.findIndex((v) => cmpVersion(v, lastRead) > 0);
    if (insertIdx === -1 || insertIdx > curIdx) return [appVersion];
    return index.slice(insertIdx, curIdx + 1);
  }
  if (curIdx <= lastIdx) return [appVersion];
  return index.slice(lastIdx + 1, curIdx + 1);
}

function versionsToPreview(
  index: string[] | null,
  appVersion: string,
  pending: string,
): string[] {
  const inRange = (index ?? []).filter(
    (v) => cmpVersion(v, appVersion) > 0 && cmpVersion(v, pending) <= 0,
  );
  if (!inRange.includes(pending)) inRange.push(pending);
  return inRange.slice(-MAX_AGGREGATED_VERSIONS);
}

function versionsForManual(index: string[] | null, appVersion: string): string[] {
  if (!index) return [appVersion];
  const curIdx = index.indexOf(appVersion);
  if (curIdx !== -1) return index.slice(0, curIdx + 1).reverse();
  const olderVersions = index
    .filter((v) => cmpVersion(v, appVersion) <= 0)
    .reverse();
  return [appVersion, ...olderVersions];
}

export function useUpdateNotice(options?: { disableAutoFetch?: boolean }): UseUpdateNoticeReturn {
  const disableAutoFetch = options?.disableAutoFetch === true;
  const { t } = useTranslation();
  const { effectiveLocale } = useLocale();
  const [open, setOpen] = useState(false);
  const [mode, setMode] = useState<UpdateNoticeMode | null>(null);
  const [releaseNotes, setReleaseNotes] = useState<ReleaseNotes[] | null>(null);
  const [allVersions, setAllVersions] = useState<string[] | null>(null);
  const readMarkerRef = useRef<string | null>(null);
  const dialogOpenedRef = useRef(false);
  const autoNoticeSuppressedRef = useRef(false);
  const dismissTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const localeRef = useRef(effectiveLocale);
  localeRef.current = effectiveLocale;
  const previousLocaleRef = useRef(effectiveLocale);

  const fetchVersionsForCurrentLocale = useCallback(
    async (
      versions: string[],
      initialRequest?: {
        version: string;
        locale: SupportedLocale;
        promise: Promise<ReleaseNotes | null>;
      },
    ): Promise<(ReleaseNotes | null)[]> => {
      let requestLocale = localeRef.current;
      let canUseInitialRequest = true;
      for (;;) {
        const results = await Promise.all(versions.map((version) => {
          if (
            canUseInitialRequest &&
            initialRequest?.version === version &&
            initialRequest.locale === requestLocale
          ) {
            return initialRequest.promise;
          }
          return fetchReleaseNotes(version, requestLocale);
        }));
        canUseInitialRequest = false;
        if (localeRef.current === requestLocale) return results;
        requestLocale = localeRef.current;
      }
    },
    [],
  );

  useEffect(() => {
    if (disableAutoFetch) return;
    const appVersion = window.electronAPI.appVersion;
    let lastRead: string | null = null;
    try {
      lastRead = localStorage.getItem(STORAGE_KEY);
    } catch {
    }

    if (lastRead === appVersion) return;

    let cancelled = false;
    autoNoticeSuppressedRef.current = false;

    (async () => {
      for (let attempt = 0; attempt < 2; attempt += 1) {
        const index = lastRead === null ? null : await fetchReleaseNotesIndex();
        if (cancelled || dialogOpenedRef.current || autoNoticeSuppressedRef.current) return;

        const targets = versionsToFetch(index, lastRead, appVersion).slice(
          -MAX_AGGREGATED_VERSIONS,
        );
        const results = await fetchVersionsForCurrentLocale(targets);
        if (cancelled || dialogOpenedRef.current || autoNoticeSuppressedRef.current) return;
        const notes = results.filter((n): n is ReleaseNotes => n !== null);

        if (notes.length > 0 && notes.some((n) => n.version === appVersion)) {
          const isCurIdxMissing = index !== null && index.indexOf(appVersion) === -1;
          const firstFailIdx = results.findIndex((n) => n === null);
          if (isCurIdxMissing) {
            readMarkerRef.current = lastRead ?? null;
          } else if (firstFailIdx === -1) {
            readMarkerRef.current = appVersion;
          } else if (firstFailIdx === 0) {
            const skipKey = `xdt-maker:notice-skip-tried-${targets[0]}`;
            if (localStorage.getItem(skipKey) === null) {
              localStorage.setItem(skipKey, '1');
              readMarkerRef.current = lastRead ?? null;
            } else {
              readMarkerRef.current = targets[0];
            }
          } else {
            readMarkerRef.current = targets[firstFailIdx - 1];
          }

          notes.reverse();
          setMode('auto');
          setReleaseNotes(notes);
          setOpen(true);
          return;
        }

        if (
          attempt === 0 &&
          !cancelled &&
          !dialogOpenedRef.current &&
          !autoNoticeSuppressedRef.current
        ) {
          await new Promise<void>((resolve) => {
            setTimeout(resolve, AUTO_NOTICE_RETRY_DELAY_MS);
          });
        }
      }
    })().catch((err) => {
      log.warn('auto-fetch threw:', err);
    });

    return () => { cancelled = true; };
  }, [disableAutoFetch, fetchVersionsForCurrentLocale]);

  useEffect(() => {
    if (previousLocaleRef.current === effectiveLocale) return;
    previousLocaleRef.current = effectiveLocale;
    const versions = releaseNotes?.map((notes) => notes.version) ?? [];
    if (versions.length === 0) return;

    let cancelled = false;
    void Promise.all(versions.map((version) => fetchReleaseNotes(version, effectiveLocale)))
      .then((localized) => {
        if (cancelled || localeRef.current !== effectiveLocale) return;
        const byVersion = new Map(
          localized
            .filter((notes): notes is ReleaseNotes => notes !== null)
            .map((notes) => [notes.version, notes]),
        );
        setReleaseNotes((current) =>
          current?.map((notes) => byVersion.get(notes.version) ?? notes) ?? current,
        );
      })
      .catch((err) => {
        log.warn('locale-refresh threw:', err);
      });

    return () => { cancelled = true; };
  }, [effectiveLocale, releaseNotes]);

  const dismiss = useCallback(() => {
    dialogOpenedRef.current = false;
    setOpen(false);
    const marker = readMarkerRef.current;
    if (marker !== null) {
      try { localStorage.setItem(STORAGE_KEY, marker); } catch { }
    }
    readMarkerRef.current = null;
    dismissTimerRef.current = setTimeout(() => {
      setReleaseNotes(null);
      setAllVersions(null);
      setMode(null);
    }, 200);
  }, []);

  const onOpen = useCallback(() => {
    if (open) return;
    if (dismissTimerRef.current !== null) {
      clearTimeout(dismissTimerRef.current);
      dismissTimerRef.current = null;
    }
    autoNoticeSuppressedRef.current = true;
    dialogOpenedRef.current = true;
    const appVersion = window.electronAPI.appVersion;

    (async () => {
      const warmupLocale = localeRef.current;
      const appNotesWarmup = fetchReleaseNotes(appVersion, warmupLocale)
        .catch(() => null);
      const index = await fetchReleaseNotesIndex();
      const [appNotes] = await fetchVersionsForCurrentLocale(
        [appVersion],
        { version: appVersion, locale: warmupLocale, promise: appNotesWarmup },
      );
      let seed = appNotes;
      if (!seed && index && index.length > 0) {
        for (const fallbackVersion of versionsForManual(index, appVersion)) {
          if (fallbackVersion === appVersion) continue;
          const [fallback] = await fetchVersionsForCurrentLocale([fallbackVersion]);
          if (fallback) {
            seed = fallback;
            break;
          }
        }
      }
      if (!seed) {
        dialogOpenedRef.current = false;
        toast.error(t('logic.toasts.fetchUpdateNoticeFailed'));
        return;
      }

      if (readMarkerRef.current !== null) return;

      setMode('manual');
      setReleaseNotes([seed]);
      setAllVersions(versionsForManual(index, appVersion));
      readMarkerRef.current = null;
      setOpen(true);
    })().catch((err) => {
      dialogOpenedRef.current = false;
      log.warn('manual-fetch threw:', err);
      toast.error(t('logic.toasts.fetchUpdateNoticeFailed'));
    });
  }, [t, open, fetchVersionsForCurrentLocale]);

  const onOpenVersion = useCallback((pendingVersion: string) => {
    if (open || dialogOpenedRef.current) return;
    if (dismissTimerRef.current !== null) {
      clearTimeout(dismissTimerRef.current);
      dismissTimerRef.current = null;
    }
    autoNoticeSuppressedRef.current = true;
    dialogOpenedRef.current = true;
    const appVersion = window.electronAPI.appVersion;

    (async () => {
      const warmupLocale = localeRef.current;
      const pendingNotesWarmup = fetchReleaseNotes(pendingVersion, warmupLocale)
        .catch(() => null);
      const index = await Promise.race([
        fetchReleaseNotesIndex(),
        new Promise<null>((resolve) => {
          setTimeout(() => resolve(null), PREVIEW_INDEX_BUDGET_MS);
        }),
      ]);
      const targets = versionsToPreview(index, appVersion, pendingVersion);
      const results = await fetchVersionsForCurrentLocale(
        targets,
        { version: pendingVersion, locale: warmupLocale, promise: pendingNotesWarmup },
      );
      const notes = results.filter((n): n is ReleaseNotes => n !== null);

      if (!notes.some((n) => n.version === pendingVersion)) {
        dialogOpenedRef.current = false;
        toast.error(t('logic.toasts.fetchUpdateNoticeFailed'));
        return;
      }

      if (readMarkerRef.current !== null) return;

      notes.reverse();
      setMode('auto');
      setReleaseNotes(notes);
      setAllVersions(null);
      readMarkerRef.current = null;
      setOpen(true);
    })().catch((err) => {
      dialogOpenedRef.current = false;
      log.warn('preview-fetch threw:', err);
      toast.error(t('logic.toasts.fetchUpdateNoticeFailed'));
    });
  }, [t, open, fetchVersionsForCurrentLocale]);

  const loadVersion = useCallback(
    (version: string) => fetchReleaseNotes(version, effectiveLocale),
    [effectiveLocale],
  );

  return {
    open,
    mode,
    releaseNotes,
    allVersions,
    loadVersion,
    dismiss,
    onOpen,
    onOpenVersion,
  };
}
