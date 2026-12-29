import type { CompanionOversizedSkill } from '@cindy/device-link';
import type { BotProfileSourceFailure } from './botProfileSources.js';

export interface CompanionCloudHomeDevice {
  deviceId: string;
  name: string;
  online: boolean;
  remoteControlEnabled?: boolean;
  isSelf: boolean;
}

export type CompanionArrivalNoticeKind = 'permissions' | 'model' | 'model_setup' | 'partial_content';

export interface CompanionRestoreReport {
  completedAt: number;
  profile: boolean;
  memories: number;
  restoredMemories: number;
  skills: number;
  restoredSkills: number;
  inserted: number;
  hasMoreOlder: boolean;
  missingAttachments: number;
  missingModelAtArrival?: true;
  incomplete: boolean;
}

export interface CompanionCloudActor {
  id: string;
  externalId: string;
  name: string;
  avatar: string | null;
  homeDeviceId: string | null;
  homeDevice?: CompanionCloudHomeDevice | null;
  arrivalNotices?: CompanionArrivalNoticeKind[];
  restoreReport?: CompanionRestoreReport;
  profileFailure?: BotProfileSourceFailure;
  needsModelSetup?: boolean;
  localPrunedBefore?: number;
}

export interface CompanionCloudSnapshot {
  enabled: boolean;
  selfDeviceId: string | null;
  humanActorId: string | null;
  actors: CompanionCloudActor[];
  demotedBotIds: string[];
  localOnly?: CompanionLocalOnly[];
}

export interface CompanionLocalOnly {
  botId: string;
  clearing?: true;
  cleared?: true;
}

export interface CompanionCloudSyncOptions {
  clearCloud?: boolean;
}

export const SHADOWED_COMPANION_INPUT_MESSAGE =
  'This buddy now runs on its main computer; continue it there or take it over on this computer';

export function companionCopyIsReadOnly(view: CompanionCloudSnapshot, botId: string): boolean {
  if (view.demotedBotIds.includes(botId)) return true;
  if (!view.enabled || !view.selfDeviceId) return false;
  const home = view.actors.find(actor => actor.externalId === botId)?.homeDeviceId;
  return !!home && home !== view.selfDeviceId;
}

export const EMPTY_COMPANION_CLOUD_SNAPSHOT: CompanionCloudSnapshot = Object.freeze({
  enabled: false,
  selfDeviceId: null,
  humanActorId: null,
  actors: [],
  demotedBotIds: [],
}) as CompanionCloudSnapshot;

export type CompanionCloudFailureCode =
  | 'HOME_CONFLICT' | 'OFFLINE' | 'NOT_ENABLED' | 'FAILED' | 'TARGET_UNAVAILABLE' | 'BUSY' | 'REMOTE_RESULT_UNKNOWN'
  | 'LOCAL_CINDY_CONFLICT'
  | 'HOME_OUTDATED'
  | 'PAUSED'
  | 'TARGET_OUTDATED'
  | 'SKILL_TARGET_OUTDATED'
  | 'PROFILE_SNAPSHOT_MISSING'
  | 'MODEL_UNAVAILABLE';

export type CompanionCloudActionResult =
  | { ok: true }
  | { ok: false; code: CompanionCloudFailureCode; homeDeviceId?: string | null;
      oversizedSkill?: CompanionOversizedSkill;
      handOverFailure?: 'HOME_NOT_READY';
      conflictingBotId?: string; conflictingDeviceId?: string | null;
      profileFailure?: BotProfileSourceFailure;
      profileRepairError?: 'changed' | 'invalid' | 'backup' };

export interface CompanionProfileRepairField extends BotProfileSourceFailure { source: string }
export interface CompanionProfileRepairDraft { token: string; fields: CompanionProfileRepairField[] }
export type CompanionProfileRepairRequest = { action: 'read' }
  | { action: 'save'; token: string; values: Partial<Record<BotProfileSourceFailure['field'], string>> };
export type CompanionProfileRepairResult = { ok: true; draft?: CompanionProfileRepairDraft }
  | Extract<CompanionCloudActionResult, { ok: false }>;

export type CompanionDeletionDisposition = 'purge' | 'keep_project';

export interface CompanionDeleteOptions {
  keepLocalProject?: boolean;
}

export interface CompanionTakeOverOptions {
  allowMissingProfile?: boolean;
}

export interface CompanionSwitchOptions {
  whenBusy?: 'wait' | 'stop';
  allowMissingProfile?: boolean;
}

export interface CompanionTranscriptMessage {
  id: string;
  seq: string;
  role: 'user' | 'assistant';
  text: string;
  createdAt: number;
  attachments?: Array<{ mediaId: string; name: string }>;
}

export interface CompanionTranscriptPage {
  messages: CompanionTranscriptMessage[];
  nextBefore?: string;
}

export interface CompanionCindyCopy {
  botId: string;
  name: string;
  homeDeviceId: string | null;
}

export interface CompanionTransferTarget {
  deviceId: string;
  name: string;
  online: boolean;
  isSelf?: boolean;
  outdated?: boolean;
  projectAutomationNotice?: true;
}

export interface CompanionHomeChoices {
  homeDeviceId: string | null;
  homeName?: string;
  mode: 'local' | 'remote' | 'takeOver' | 'unavailable';
  reason?: 'HOME_OUTDATED' | 'NOT_ENABLED' | 'NOT_FOUND';
  targets: CompanionTransferTarget[];
  thisComputer?: 'REMOTE_CONTROL_OFF';
}

export interface CompanionProfileConfigSkill {
  slug: string;
  name: string;
  description: string;
  body: string;
  enabled: boolean;
}

export interface CompanionProfileConfigCapabilities {
  skills?: string[];
  skillMode?: 'inherit' | 'allowlist';
  skillsExcluded?: string[];
  toolsets?: string[];
  toolsetMode?: 'inherit' | 'allowlist';
  mcpServers?: string[];
  mcpMode?: 'inherit' | 'allowlist';
  mcpServerNames?: Record<string, string>;
  memory?: boolean;
  inputHandoff?: boolean;
  allowSchedulerFollow?: boolean;
  systemSkillsOff?: string[];
  gender?: string;
}

export interface CompanionProfileConfigSnapshot {
  name: string;
  description: string;
  identitySource: string;
  userContextSource: string;
  avatar?: string;
  avatarImageBase64?: string;
  skills: CompanionProfileConfigSkill[];
  capabilities: CompanionProfileConfigCapabilities;
}

export type CompanionProfileConfigFailureCode =
  | 'NOT_ENABLED'
  | 'PROFILE_SNAPSHOT_MISSING'
  | 'CINDY_IDENTITY_BLOCKED'
  | 'FAILED';

export type CompanionProfileConfigResult =
  | { ok: true; snapshot: CompanionProfileConfigSnapshot }
  | { ok: false; code: CompanionProfileConfigFailureCode };
