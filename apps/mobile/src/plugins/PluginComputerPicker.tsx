import { useEffect, useMemo, useState } from "react";
import { useWindowDimensions } from "react-native";
import { useSafeAreaInsets } from "react-native-safe-area-context";
import { useTranslation } from "react-i18next";
import { SheetModal } from "@/session/SheetModal";
import { SheetSurface } from "@/session/SheetSurface";
import { NewTaskSelectionRow } from "@/session/NewTaskSelectionRow";
import {
  computeContextSheetSnapHeights,
  type ContextSheetSnap,
} from "@/session/contextSheetModel";

export function PluginComputerPicker({
  visible,
  targets,
  deviceId,
  onSelect,
  onClose,
}: {
  visible: boolean;
  targets: readonly { deviceId: string; deviceName: string }[];
  deviceId: string;
  onSelect(deviceId: string): void;
  onClose(): void;
}) {
  const { t } = useTranslation();
  const [snap, setSnap] = useState<ContextSheetSnap>("half");
  useEffect(() => {
    if (visible) setSnap("half");
  }, [visible]);
  const insets = useSafeAreaInsets(),
    { height } = useWindowDimensions();
  const heights = useMemo(
    () =>
      computeContextSheetSnapHeights({
        screenHeight: height,
        safeAreaTopInset: insets.top,
      }),
    [height, insets.top],
  );
  return (
    <SheetModal
      nativePresentation
      visible={visible}
      onRequestClose={onClose}
      onBackdropPress={onClose}
    >
      <SheetSurface
        title={t("plugins.computer")}
        onClose={onClose}
        heights={heights}
        snap={snap}
        onSnapChange={setSnap}
        bottomInset={insets.bottom}
        testID="plugins.computerPicker"
      >
        <NewTaskSelectionRow
          testID="plugins.computer.all"
          title={t("plugins.allComputers")}
          selected={!deviceId}
          onPress={() => onSelect("")}
        />
        {targets.map((host) => (
          <NewTaskSelectionRow
            key={host.deviceId}
            testID={`plugins.computer.${host.deviceId}`}
            title={host.deviceName}
            selected={host.deviceId === deviceId}
            onPress={() => onSelect(host.deviceId)}
          />
        ))}
      </SheetSurface>
    </SheetModal>
  );
}
