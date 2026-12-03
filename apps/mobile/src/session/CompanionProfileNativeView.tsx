import type { ReactNode } from 'react';
import type { RemoteResource } from '@cindy/device-link';
import type { CompanionProfileData, ProfilePanel, ProfileValues } from './companionProfileData';
import type { useCompanionAutomations } from './useCompanionAutomations';
export interface CompanionProfileNativeViewProps {
  visible: boolean; title: string; name: string; page: string; deviceId: string; deviceName: string;
  resource: RemoteResource | null; data: CompanionProfileData | null; editor: CompanionProfileData | null;
  panel?: ProfilePanel; values: ProfileValues; busy: boolean; online: boolean; dirty: boolean;
  loading: boolean; error: boolean; errorLabel?: string; conflict: boolean; receipt: string | null;
  confirmation: ProfilePanel | null; deleted: boolean; channels: ReactNode; artifacts: ReactNode; models: ReactNode;
  /** Saved-memories page (list / detail / edit), and whether the host offers it. */
  memoryPage: ReactNode; hasMemoryEntries: boolean;
  onClose(): void; onClosed?(): void; onBack?(): void; onOpen(page: string): void;
  onChange(values: ProfileValues): void; onSubmit(panel: ProfilePanel, confirmed?: boolean): void;
  onConfirm(panel: ProfilePanel | null): void; onRetry(): void; onDiscard(reload: boolean): void;
  onEditor(resourceId: string): void; onEditorPanel(panel: ProfilePanel): void;
  onSearch?(): void;
  /** Open the companion realtime voice model & voice settings sheet. */
  onOpenVoice?(): void;
  /** Open per-buddy wallpaper settings (iOS / platforms supporting app wallpaper). */
  onOpenWallpaper?(): void;
  wallpaperValue?: string;
  /** Change the computer this companion runs on (cloud companions). */
  onHome?(): void;
  /** The teammate project's automations, listed in place with a switch each. */
  automations?: ReturnType<typeof useCompanionAutomations>;
}
// SwiftUI is isolated from Android's bundle. The shared component owns all draft/save logic.
export function CompanionProfileNativeView(_props: CompanionProfileNativeViewProps) { return null; }
