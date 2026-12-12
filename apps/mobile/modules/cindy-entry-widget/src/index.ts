import { requireOptionalNativeModule } from 'expo-modules-core';

type CindyEntryWidgetNative = {
  writeTargets(json: string): Promise<number>;
  targetCount(): Promise<number>;
};

export type EntryWidgetIcon =
  | { kind: 'image'; pngBase64: string; background?: string }
  | { kind: 'glyph'; text: string; background?: string };

export type EntryWidgetTarget = {
  id: string;
  title: string;
  subtitle: string;
  url: string;
  icon?: EntryWidgetIcon;
};

export const cindyEntryWidget = requireOptionalNativeModule<CindyEntryWidgetNative>('CindyEntryWidget');

export async function writeEntryWidgetTargets(targets: readonly EntryWidgetTarget[]): Promise<boolean> {
  if (!cindyEntryWidget) return false;
  try {
    return (await cindyEntryWidget.writeTargets(JSON.stringify({ version: 1, targets }))) >= 0;
  } catch {
    return false;
  }
}
