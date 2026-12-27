import { useCallback, useEffect, useRef, useState } from 'react';

import { useTranslation } from 'react-i18next';
import { toast } from '@/lib/toast';
import { extractIpcError } from '@/utils/ipcError';
import type {
  AwayGuardAppearance,
  AwayGuardDelaySeconds,
  AwayGuardPreviewResult,
  AwayGuardState,
} from '../../shared/awayGuard';

type PreviewState = 'idle' | 'starting' | Extract<AwayGuardPreviewResult, { ok: false }>['reason'];

export function useAwayGuardSetting() {
  const { t } = useTranslation();
  const [preview, setPreview] = useState<PreviewState>('idle');
  const [state, setState] = useState<AwayGuardState | null>(null);
  const [readFailed, setReadFailed] = useState(false);
  const [busy, setBusy] = useState(false);
  const [imageBusy, setImageBusy] = useState(false);
  const mounted = useRef(false);
  const generation = useRef(0);
  // Refreshes can supersede a state snapshot without cancelling the user's image choice.
  const appearanceRevision = useRef(0);
  const supported = ['darwin', 'linux'].includes(window.electronAPI?.platform ?? '');

  const applyState = useCallback((next: AwayGuardState) => {
    setReadFailed(false);
    setState(next);
    setPreview((value) => {
      if (value !== 'permission' && value !== 'checkFailed') return value;
      if (next.permission === 'unknown') return 'checkFailed';
      return next.permission === 'missing' ? 'permission' : 'idle';
    });
  }, []);

  const refresh = useCallback(async () => {
    const current = ++generation.current;
    try {
      const next = await window.electronAPI.windowBehavior.getAwayGuardState();
      if (mounted.current && generation.current === current) applyState(next);
    } catch {
      if (mounted.current && generation.current === current) setReadFailed(true);
    }
  }, [applyState]);

  useEffect(() => {
    mounted.current = true;
    if (supported) {
      void refresh();
      window.addEventListener('focus', refresh);
    }
    return () => {
      mounted.current = false;
      ++generation.current;
      ++appearanceRevision.current;
      window.removeEventListener('focus', refresh);
    };
  }, [supported, refresh]);

  const save = useCallback(
    async (
      write: () => Promise<AwayGuardState>,
      errorKey: (error: unknown) => string = () => 'settings.windowBehavior.awayGuard.saveFailed',
    ): Promise<AwayGuardState | null> => {
      const current = ++generation.current;
      try {
        const next = await write();
        if (!mounted.current) return null;
        if (generation.current === current) {
          applyState(next);
        } else {
          void refresh();
        }
        return next;
      } catch (error) {
        if (mounted.current) {
          toast.error(t(errorKey(error)));
          void refresh();
        }
        return null;
      }
    },
    [applyState, refresh, t],
  );

  const setEnabled = useCallback(
    async (enabled: boolean) => {
      ++appearanceRevision.current;
      setBusy(true);
      try {
        await save(() => window.electronAPI.windowBehavior.setAwayGuardEnabled(enabled));
      } finally {
        if (mounted.current) setBusy(false);
      }
    },
    [save],
  );
  const setDelay = useCallback(
    (seconds: AwayGuardDelaySeconds | null) => save(() => window.electronAPI.windowBehavior.setAwayGuardDelay(seconds)),
    [save],
  );
  const chooseImage = useCallback(async () => {
    ++appearanceRevision.current;
    setImageBusy(true);
    try {
      await save(
        () => window.electronAPI.windowBehavior.chooseAwayGuardCustomImage(),
        (error) =>
          extractIpcError(error)?.code === 'INVALID_PARAMS'
            ? 'settings.windowBehavior.awayGuard.appearance.customImageInvalid'
            : 'settings.windowBehavior.awayGuard.saveFailed',
      );
    } finally {
      if (mounted.current) setImageBusy(false);
    }
  }, [save]);
  const setAppearance = useCallback(
    async (appearance: AwayGuardAppearance) => {
      const revision = ++appearanceRevision.current;
      const next = await save(() => window.electronAPI.windowBehavior.setAwayGuardAppearance(appearance));
      if (revision !== appearanceRevision.current) return;
      if (appearance === 'custom' && next && next.appearance !== 'custom' && !next.customImageDataUrl) {
        await chooseImage();
      }
    },
    [chooseImage, save],
  );
  const clearImage = useCallback(async () => {
    ++appearanceRevision.current;
    setImageBusy(true);
    try {
      await save(() => window.electronAPI.windowBehavior.clearAwayGuardCustomImage());
    } finally {
      if (mounted.current) setImageBusy(false);
    }
  }, [save]);

  const startPreview = useCallback(async () => {
    setPreview('starting');
    try {
      const result = await window.electronAPI.windowBehavior.previewAwayGuard();
      if (!mounted.current) return;
      setPreview(result.ok ? 'idle' : result.reason);
      if (result.ok) void refresh();
    } catch {
      if (mounted.current) setPreview('unavailable');
    }
  }, [refresh]);
  return {
    readFailed,
    available: supported && state?.available === true,
    state,
    busy,
    imageBusy,
    setEnabled,
    setDelay,
    setAppearance,
    chooseImage,
    clearImage,
    preview,
    startPreview,
    refresh,
  };
}
