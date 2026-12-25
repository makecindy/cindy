import { useCallback, useMemo, useRef, useState } from 'react';
import { useTranslation } from 'react-i18next';
import { ContextSheetFooterButton, useContextSheetDismissAction } from '@/session/ContextSheet';
import type { ContextSheetMediaAsset } from '@/session/useContextSheetMediaAssets';

export interface ContextSheetMediaSelection {
  assets: readonly ContextSheetMediaAsset[];
  order: ReadonlyMap<string, number>;
  toggle: (asset: ContextSheetMediaAsset) => void;
  retainVisible: (visibleAssets: readonly ContextSheetMediaAsset[]) => void;
}

export function useContextSheetMediaSelection({ open, getRemainingSlots, onLimitReached, onChanged }: {
  open: boolean;
  getRemainingSlots: () => number;
  onLimitReached: () => void;
  onChanged?: () => void;
}): ContextSheetMediaSelection {
  const [assets, setAssets] = useState<readonly ContextSheetMediaAsset[]>([]);
  const assetsRef = useRef(assets);
  const [wasOpen, setWasOpen] = useState(open);
  if (wasOpen !== open) {
    setWasOpen(open);
    if (open && assetsRef.current.length > 0) {
      assetsRef.current = [];
      setAssets(assetsRef.current);
    }
  }
  const callbacks = useRef({ getRemainingSlots, onLimitReached, onChanged });
  callbacks.current = { getRemainingSlots, onLimitReached, onChanged };

  const toggle = useCallback((asset: ContextSheetMediaAsset) => {
    const current = assetsRef.current;
    const picked = current.some((item) => item.id === asset.id);
    if (!picked && current.length >= callbacks.current.getRemainingSlots()) {
      callbacks.current.onLimitReached();
      return;
    }
    assetsRef.current = picked ? current.filter((item) => item.id !== asset.id) : [...current, asset];
    setAssets(assetsRef.current);
    callbacks.current.onChanged?.();
  }, []);

  const retainVisible = useCallback((visibleAssets: readonly ContextSheetMediaAsset[]) => {
    const visibleIds = new Set(visibleAssets.map((item) => item.id));
    const retained = assetsRef.current.filter((item) => visibleIds.has(item.id));
    if (retained.length === assetsRef.current.length) return;
    assetsRef.current = retained;
    setAssets(retained);
    callbacks.current.onChanged?.();
  }, []);

  const order = useMemo(() => new Map(assets.map((item, index) => [item.id, index + 1])), [assets]);
  return useMemo(() => ({ assets, order, toggle, retainVisible }), [assets, order, toggle, retainVisible]);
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
      onPress={() => onAddAssets(selection.assets, dismiss)}
      testID={testID}
    />
  );
}
