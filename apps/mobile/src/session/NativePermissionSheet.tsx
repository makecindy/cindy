import { useEffect, useMemo, useRef, useState } from "react";
import { useWindowDimensions } from "react-native";
import { useSafeAreaInsets } from "react-native-safe-area-context";
import { useTranslation } from "react-i18next";
import {
  computeContextSheetSnapHeights,
  type ContextSheetSnap,
} from "./contextSheetModel";
import {
  MobilePermissionPickerList,
  type MobilePermissionPickerListProps,
} from "./MobilePermissionPickerList";
import { SheetModal } from "./SheetModal";
import { SheetSurface } from "./SheetSurface";

export interface NativePermissionSheetProps extends MobilePermissionPickerListProps {
  visible: boolean;
  onClose(): void;
}

export function NativePermissionSheet(props: NativePermissionSheetProps) {
  const { t } = useTranslation();
  const insets = useSafeAreaInsets();
  const { height } = useWindowDimensions();
  const heights = useMemo(
    () =>
      computeContextSheetSnapHeights({
        safeAreaTopInset: insets.top,
        screenHeight: height,
      }),
    [insets.top, height],
  );
  const [snap, setSnap] = useState<ContextSheetSnap>("half");
  const pending = useRef<(() => void) | null>(null);
  const onSelectRef = useRef(props.onSelect);
  onSelectRef.current = props.onSelect;
  useEffect(() => {
    if (!props.visible) return;
    setSnap("half");
    pending.current = null;
  }, [props.visible]);
  return (
    <SheetModal
      nativePresentation
      backdropTestID={props.testID ? `${props.testID}.backdrop` : undefined}
      onBackdropPress={props.onClose}
      onClosed={() => {
        const action = pending.current;
        pending.current = null;
        action?.();
      }}
      onRequestClose={props.onClose}
      visible={props.visible}
    >
      <SheetSurface
        bottomInset={insets.bottom}
        heights={heights}
        onClose={props.onClose}
        onSnapChange={setSnap}
        snap={snap}
        testID={props.testID}
        title={t("models.picker.permissionTitle")}
      >
        <MobilePermissionPickerList
          activeMode={props.activeMode}
          disabled={props.disabled}
          onSelect={(mode) => {
            pending.current = () => onSelectRef.current(mode);
            props.onClose();
          }}
          options={props.options}
          rowStyle={props.rowStyle}
          testID={props.testID ? `${props.testID}.option` : undefined}
        />
      </SheetSurface>
    </SheetModal>
  );
}
