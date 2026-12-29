import { RelaySettings } from './relaySettings';
import { ComputerSettings } from './computerSettings';
import { DictionaryView } from './workspace';

export interface OnlineHostItem {
  id: string;
  name: string;
  version: string;
  platform: string;
  offline?: boolean;
}

export interface DictionaryMutation {
  action: 'add' | 'edit' | 'delete';
  text?: string;
  originalText?: string;
  aliases?: string[];
}

export interface DeletionAvailability {
  available: boolean;
  reason: string;
  maskedTarget: string;
  manualRevocationRequired: boolean;
}

export interface DeletionChallenge {
  challengeId: string;
  receiptToken: string;
  maskedTarget: string;
  resendAfterSeconds: number;
}

export interface GiftCardPreview {
  code: string;
  title: string;
  amountLabel: string;
  status: string;
  note: string;
  senderName: string;
  message: string;
  destination: 'PROMOTIONAL' | 'PURCHASED';
}

export interface GiftCardRedeemOutcome {
  ok: boolean;
  state: 'APPLIED' | 'PENDING';
  amountLabel: string;
  title: string;
  message: string;
  expiresAt: string;
  destination: 'PROMOTIONAL' | 'PURCHASED';
}

export interface ProviderShareMember {
  id: string;
  name: string;
  status: string;
  runningTasks: number;
}

export interface ProviderShareRequest {
  id: string;
  name: string;
  pairingCode: string;
}

export function shareExpiry(locale: string, remaining: number): string;

export interface UnusedShareLink {
  linkId: string;
  createdAt: number;
  expiresAt: number;
}

export interface ProviderShareItem {
  deviceId: string;
  deviceName: string;
  shareId: string;
  providerId: string;
  providerName: string;
  status: string;
  links: UnusedShareLink[];
  members: ProviderShareMember[];
  requests: ProviderShareRequest[];
}

export interface ProviderShareGroup {
  deviceId: string;
  deviceName: string;
  shares: ProviderShareItem[];
  unsupported: boolean;
  error?: string;
}

export interface ShareableProvider {
  id: string;
  name: string;
}

export interface ShareableProviderPickResult { current: boolean; providers: ShareableProvider[]; error: string; }
export interface ShareableProviderLinkResult { current: boolean; link: string; error: string; }
export interface ProviderShareLinkEffects {
  onLink?: (link: string, expiresAt: number) => void;
  copyLink?: (link: string) => Promise<void>;
  onCopied?: () => void;
  refresh?: () => Promise<void>;
}
export interface ProviderSharePicker {
  load(deviceId: string): Promise<ShareableProviderPickResult>;
  createLink(deviceId: string, providerId: string, effects?: ProviderShareLinkEffects): Promise<ShareableProviderLinkResult>;
  cancel(): boolean;
  dispose(): boolean;
}

export interface ShareLinkResult {
  link: string;
  linkId: string;
  expiresAt: string;
}

export interface DiagnosticRow {
  label: string;
  value: string;
}

export class SettingsService {
  readonly relays: RelaySettings;
  computerSettings(): ComputerSettings;
  defaultPermission(): Promise<string>;
  setDefaultPermission(mode:string): Promise<void>;
  onlineHosts(): OnlineHostItem[];
  pairedDesktopVersions(): OnlineHostItem[];
  mutateVoiceDictionary(hostId: string, input: DictionaryMutation): Promise<DictionaryView>;
  accountDeletionAvailability(): Promise<DeletionAvailability>;
  requestAccountDeletionChallenge(): Promise<DeletionChallenge>;
  confirmAccountDeletion(challengeId: string, receiptToken: string, code: string): Promise<{ status: string }>;
  previewGiftCard(code: string): Promise<GiftCardPreview>;
  redeemGiftCard(code: string): Promise<GiftCardRedeemOutcome>;
  listProviderShares(): Promise<ProviderShareGroup[]>;
  listShareableProviders(deviceId: string): Promise<ShareableProvider[]>;
  createProviderSharePicker(): ProviderSharePicker;
  createProviderShareLink(deviceId: string, providerId: string): Promise<ShareLinkResult>;
  revokeProviderShareLink(deviceId: string, linkId: string): Promise<void>;
  decideProviderShareRequest(deviceId: string, requestId: string, decision: 'approve' | 'reject'): Promise<void>;
  updateProviderShareMember(deviceId: string, shareId: string, memberId: string, action: 'pause-member' | 'resume-member' | 'remove-member'): Promise<void>;
  diagnosticSummary(): DiagnosticRow[];
  setDiagnostics(enabled: boolean): void;
  diagnosticLog(): string;
  clearDiagnostics(): void;
  clearLocalCache(): Promise<void>;
}
