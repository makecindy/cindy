import type { ProfilePanel, ProfileValues } from './companionProfileData';
import type { RemoteResourceHostTarget } from '@/device-link/remoteResources';
export interface CompanionCreateNativeViewProps {
  models?: import('react').ReactNode;
  onImport?(): void;
  deviceId?: string; deviceName: string; deviceOptions?: readonly RemoteResourceHostTarget[]; onDeviceChange?(deviceId: string): void;
  devicePickerRevision?: number;
  nameTaken: boolean; visible: boolean; onClose(): void; onClosed?(): void; panel?: ProfilePanel;
  values: ProfileValues; onChange(values: ProfileValues): void; onSubmit(): void; onRetry(): void;
  online: boolean; busy: boolean; loading: boolean; error: boolean; dirty: boolean;
  duplicate?: boolean;
  modelMissing?: boolean;
  hint?: string;
  locked?: boolean;
}
export function CompanionCreateNativeView(_props: CompanionCreateNativeViewProps) { return null; }
