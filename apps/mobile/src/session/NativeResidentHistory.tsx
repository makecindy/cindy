import { Platform, type ViewProps } from 'react-native';
import { requireNativeViewManager, requireOptionalNativeModule } from 'expo-modules-core';

const native = Platform.OS === 'ios'
  ? requireOptionalNativeModule<{ residentHistoryAvailable?: boolean; sharedTaskDrawerAvailable?: boolean; taskDrawerHandoffAvailable?: boolean }>('XdtIosActionSheet') : null;
export const needsResidentHistoryUpgrade = Platform.OS === 'ios' && !native?.residentHistoryAvailable;
export const NativeHistoryHost = native?.residentHistoryAvailable
  ? requireNativeViewManager<ViewProps & { surfaceId: string }>('XdtIosActionSheet', 'ResidentHistoryHost') : null;
export const NativeHistorySlot = native?.residentHistoryAvailable
  ? requireNativeViewManager<ViewProps & { surfaceId: string; selected: boolean; onDock?: () => void }>('XdtIosActionSheet', 'ResidentHistorySlot') : null;

export const NativeTaskDrawerHost = native?.sharedTaskDrawerAvailable
  ? requireNativeViewManager<ViewProps & { surfaceId: string }>('XdtIosActionSheet', 'TaskDrawerHost') : null;

export const sessionPanesCanSlide = Platform.OS === 'android'
  || (Platform.OS === 'ios' && Platform.isPad && NativeHistorySlot !== null && NativeTaskDrawerHost !== null);

export const taskDrawerHandoffAvailable = native?.taskDrawerHandoffAvailable === true;
