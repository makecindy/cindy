import { useCallback, useLayoutEffect, useMemo, useRef, useState } from 'react';
import { useTranslation } from 'react-i18next';
import { ContextSheetFooterButton, useContextSheetDismissAction } from '@/session/ContextSheet';
import type { ContextSheetMediaAsset } from '@/session/useContextSheetMediaAssets';

export interface ContextSheetMediaSelection {
  assets: readonly ContextSheetMediaAsset[];
  readAssets: () => readonly ContextSheetMediaAsset[] | null;
  order: ReadonlyMap<string, number>;
  toggle: (asset: ContextSheetMediaAsset) => void;
}

export function useContextSheetMediaSelection({ open, getRemainingSlots, onLimitReached, onChanged }: {
  open: boolean;
  getRemainingSlots: () => number;
  onLimitReached: () => void;
  onChanged?: () => void;
}): ContextSheetMediaSelection {
  const [assets, setAssets] = useState<readonly ContextSheetMediaAsset[]>([]);
  const assetsRef = useRef(assets);
  const [sheet, setSheet] = useState({ open });
  const activeSheet = useRef<typeof sheet | null>(null);
  if (sheet.open !== open) {
    setSheet({ open });
    if (open && assetsRef.current.length > 0) {
      assetsRef.current = [];
      setAssets(assetsRef.current);
    }
  }
  const callbacks = useRef({ getRemainingSlots, onLimitReached, onChanged });
  callbacks.current = { getRemainingSlots, onLimitReached, onChanged };

  useLayoutEffect(() => {
    if (!sheet.open) return;
    activeSheet.current = sheet;
    return () => { activeSheet.current = null; };
  }, [sheet]);
  const readAssets = useCallback(() =>
    activeSheet.current === sheet ? assetsRef.current : null, [sheet]);

  const toggle = useCallback((asset: ContextSheetMediaAsset) => {
    const current = readAssets();
    if (!current) return;
    const picked = current.some((item) => item.id === asset.id);
    if (!picked && current.length >= callbacks.current.getRemainingSlots()) {
      callbacks.current.onLimitReached();
      return;
    }
    assetsRef.current = picked ? current.filter((item) => item.id !== asset.id) : [...current, asset];
    setAssets(assetsRef.current);
    callbacks.current.onChanged?.();
  }, [readAssets]);

  const order = useMemo(() => new Map(assets.map((item, index) => [item.id, index + 1])), [assets]);
  return useMemo(() => ({ assets, order, readAssets, toggle }), [assets, order, readAssets, toggle]);
}

export function ContextSheetMediaAddButton({ selection, onAddAssets, disabled, testID }: {
  selection: ContextSheetMediaSelection;
  onAddAssets: (assets: readonly ContextSheetMediaAsset[], dismiss?: (afterClose: () => void) => void) => void;
  disabled?: boolean;
  testID?: string;
}) {
  const dismiss = useContextSheetDismissAction();
  const { t } = useTranslation();
  return (
    <ContextSheetFooterButton
      disabled={disabled}
      label={t('session.common.joinConversation', { num: selection.assets.length })}
      onPress={() => {
        const assets = selection.readAssets();
        if (assets?.length) onAddAssets(assets, dismiss);
      }}
      testID={testID}
    />
  );
}
