export interface CompanionFieldOption {
  value: string;
  label: string;
}

export interface CompanionFormField {
  id: string;
  label: string;
  kind: string;
  required: boolean;
  value: string;
  checked: boolean;
  options: CompanionFieldOption[];
}

export interface CompanionPanelAction {
  id: string;
  label: string;
  destructive: boolean;
  disabled: boolean;
  confirmation: CompanionActionConfirmation | null;
  fields: CompanionFormField[];
}

export interface CompanionActionConfirmation {
  title: string;
  body: string;
  confirmLabel: string;
}

export interface CompanionActionSnapshot {
  panelId: string;
  actionId: string;
  host: string;
  botId: string;
  revision: string;
  payload: Record<string, string | boolean>;
}

export interface CompanionMemoryEditSnapshot {
  resourceId: string;
  revision: string;
  title: string;
  body: string;
}

export declare function isCompanionActionReady(fields: CompanionFormField[], values: Record<string, string | boolean>): boolean;
export declare function companionActionConfirmation(action: { label?: string; confirmation?: Partial<CompanionActionConfirmation> | null }): CompanionActionConfirmation;
export declare function companionActionDecision(action: { confirmation: CompanionActionConfirmation | null }, confirmationOpen: boolean, confirmed?: boolean): 'confirm' | 'ignore' | 'execute';
export declare function companionActionSnapshotMatches(expected: CompanionActionSnapshot, current: CompanionActionSnapshot): boolean;

export interface CompanionListEntry {
  id: string;
  resourceId: string;
  title: string;
  subtitle: string;
  timestamp: number;
}

export interface CompanionProfilePanel {
  id: string;
  primitive: string;
  title: string;
  text: string;
  count: number;
  action: CompanionPanelAction | null;
  entries: CompanionListEntry[];
}

export interface CompanionProfileSnapshot {
  hostId: string;
  botId: string;
  revision: string;
  title: string;
  subtitle: string;
  memoryListId: string;
  memoryEnabled: boolean;
  panels: CompanionProfilePanel[];
  artifacts: CompanionListEntry[];
}

export interface CompanionActionReceipt {
  ok: boolean;
  message: string;
  deleted: boolean;
}

export interface CompanionMemoryGroup {
  id: string;
  title: string;
  count: number;
  entries: CompanionListEntry[];
}

export interface CompanionMemoryListResult {
  groups: CompanionMemoryGroup[];
  memoryEnabled: boolean;
  usesFallback: boolean;
}

export interface CompanionMemoryDetail {
  resourceId: string;
  revision: string;
  title: string;
  body: string;
  subtitle: string;
  timestamp: number;
  editActionId: string;
  editConfirmationTitle: string;
  editConfirmationBody: string;
  editConfirmationLabel: string;
  deleteActionId: string;
  deleteLabel: string;
  deleteConfirmTitle: string;
  deleteConfirmBody: string;
  deleteConfirmLabel: string;
}

export interface CompanionImportSource {
  id: string;
  name: string;
  kind: string;
}

export interface CompanionImportEntry {
  id: string;
  name: string;
  category: string;
  description: string;
  platform: string;
  selected: boolean;
  enabled: boolean;
  exclusiveWith: string[];
}

export interface CompanionImportPreview {
  id: string;
  sourceId: string;
  sourceKind: string;
  name: string;
  entries: CompanionImportEntry[];
}

export interface CompanionImportRequest {
  requestId?: string;
  previewId: string;
  name: string;
  avatar?: string;
  entryIds: string[];
  takeover?: boolean;
  pollIntervalMs?: number;
  maxPolls?: number;
}

export interface CompanionImportReceipt {
  status: string;
  saved: boolean;
  botId: string;
  companionKey: string;
  checksCount: number;
  summary: string;
  issues: string[];
}

export interface VoiceOptionItem {
  id: string;
  name: string;
}

export interface VoiceModelItem {
  id: string;
  name: string;
  providerId: string;
  providerName: string;
  agent: string;
  protocol: string;
  voices: VoiceOptionItem[];
  estimate: string;
}

export interface VoiceCallSettingsSnapshot {
  isV2: boolean;
  models: VoiceModelItem[];
  speechModels: VoiceModelItem[];
  effectiveMode: string;
  globalMode: string;
  selectedModelId: string;
  selectedProviderId: string;
  selectedAgent: string;
  selectedProtocol: string;
  selectedModelName: string;
  selectedVoice: string;
  overrideMode: string;
  overrideVoice: string;
  hasOverride: boolean;
  sentencePlayback: boolean;
  openingGreeting: boolean;
}

export interface VoiceCallOverrideInput {
  mode?: string;
  realtimeVoice?: string;
  realtimeProtocol?: string;
  realtimeModelKey?: string;
  speechVoice?: string;
  speechModelKey?: string;
  speechProtocol?: string;
}

export interface VoiceCallSelectionInput {
  mode: string;
  providerId: string;
  agent?: string;
  modelId: string;
  voice: string;
  protocol: string;
}

export interface VoiceCallSettingsPatch {
  override?: VoiceCallOverrideInput | null;
  selection?: VoiceCallSelectionInput | null;
}

export declare class CompanionDetailsService {
  profile(hostId: string, botId: string): Promise<CompanionProfileSnapshot>;
  runProfileAction(
    hostId: string,
    resourceId: string,
    actionId: string,
    input?: Record<string, string | boolean>,
    expectedRevision?: string,
    panelId?: string,
  ): Promise<CompanionActionReceipt>;
  memoryList(hostId: string, listResourceId?: string, query?: string): Promise<CompanionMemoryListResult>;
  memoryDetail(hostId: string, entryResourceId: string): Promise<CompanionMemoryDetail>;
  listImports(hostId: string): Promise<CompanionImportSource[]>;
  previewImport(hostId: string, sourceId: string): Promise<CompanionImportPreview>;
  toggleImportEntries(entries: CompanionImportEntry[], currentIds: string[], toggleIds: string[], checked: boolean): string[];
  newImportRequestId(): string;
  executeImport(hostId: string, sourceId: string, options: CompanionImportRequest): Promise<CompanionImportReceipt>;
  voiceCallSettings(hostId: string, botId: string): Promise<VoiceCallSettingsSnapshot>;
  saveVoiceCallSettings(hostId: string, botId: string, patch: VoiceCallSettingsPatch): Promise<VoiceCallSettingsSnapshot>;
}
