import type { CompanionOversizedSkill, CompanionProfileCorrection } from '@cindy/device-link';
import type { BotProfileSourceFailure } from './botProfileSources.js';

/** Cloud companions (docs/product-rules/cloud-companions.md): which computer runs each companion. */
export interface CompanionCloudHomeDevice {
  deviceId: string;
  /** Device-link name; empty when the device is not in this account's device list. */
  name: string;
  online: boolean;
  /** The device list says this computer allows remote control; absent when the list had no entry for it. */
  remoteControlEnabled?: boolean;
  isSelf: boolean;
}

/** What a move to this computer could not keep of the companion's old setup (cloud-companions.md §2). */
export type CompanionArrivalNoticeKind = 'permissions' | 'model' | 'model_setup' | 'partial_content';

export interface CompanionCloudActor {
  /** Chat Server actor id. */
  id: string;
  /** Local Bot profile id. */
  externalId: string;
  name: string;
  avatar: string | null;
  /** device-link deviceId of the companion's home computer; null when not registered yet. */
  homeDeviceId: string | null;
  /** Resolved home computer; only present in the renderer view (state IPC / change push). */
  homeDevice?: CompanionCloudHomeDevice | null;
  /** Only in the renderer view: shown once after the companion arrived here, then dismissed. */
  arrivalNotices?: CompanionArrivalNoticeKind[];
  /** This computer could not restore the source. No user content; absent on older hosts. */
  profileFailure?: BotProfileSourceFailure;
  needsModelSetup?: boolean;
}

export interface CompanionCloudSnapshot {
  /** Server supports companion homes and this login carries a device id. */
  enabled: boolean;
  selfDeviceId: string | null;
  humanActorId: string | null;
  actors: CompanionCloudActor[];
  /** Local companions whose home moved to another computer: hidden, never run here. */
  demotedBotIds: string[];
}

export const EMPTY_COMPANION_CLOUD_SNAPSHOT: CompanionCloudSnapshot = Object.freeze({
  enabled: false,
  selfDeviceId: null,
  humanActorId: null,
  actors: [],
  demotedBotIds: [],
}) as CompanionCloudSnapshot;

export type CompanionCloudFailureCode =
  | 'HOME_CONFLICT' | 'OFFLINE' | 'NOT_ENABLED' | 'FAILED' | 'TARGET_UNAVAILABLE' | 'BUSY'
  /** A different, still effective local Cindy must be merged or moved explicitly. */
  | 'LOCAL_CINDY_CONFLICT'
  /** The home runs a Cindy that cannot be asked from another computer; change it there. */
  | 'HOME_OUTDATED'
  /** The companion (one of the copies, for a merge) is paused: resume it first. */
  | 'PAUSED'
  /** A legacy source refused to move a V2 companion to a target without project support. */
  | 'TARGET_OUTDATED'
  /** The chosen computer still rejects imported skills above its 64 KiB body limit. */
  | 'SKILL_TARGET_OUTDATED'
  /** Cloud has no uploaded profile snapshot yet; another computer requires confirmation before starting fresh. */
  | 'PROFILE_SNAPSHOT_MISSING'
  /**
   * Local only (never sent to another computer): the home's state could not be confirmed (no explicit
   * answer; cloud-companions.md §3.1), so it was not asked to hand over. Taking over anyway needs
   * `CompanionSwitchOptions.force`.
   */
  | 'HOME_UNRESPONSIVE';

export type CompanionCloudActionResult =
  | { ok: true }
  | { ok: false; code: CompanionCloudFailureCode; homeDeviceId?: string | null;
      /** Device-link name of `homeDeviceId` from the same decision (local `switchHome` results only; may be empty). */
      homeName?: string;
      oversizedSkill?: CompanionOversizedSkill;
      /** The registered home's installation has no runnable copy to hand over. */
      handOverFailure?: 'HOME_NOT_READY';
      /** Local identity conflict provenance; older/remote replies may omit it. Never a cleanup authorization. */
      conflictingBotId?: string; conflictingDeviceId?: string | null;
      /** Optional detail of FAILED; older clients retain the existing generic failure. */
      profileFailure?: BotProfileSourceFailure;
      /** Only on the local recovery editor response; no source text in broadcasts. */
      profileRepairError?: 'changed' | 'invalid' | 'backup' | 'home_repair_required' };

export interface CompanionProfileRepairField extends BotProfileSourceFailure { source: string }
export interface CompanionProfileRepairDraft { token: string; fields: CompanionProfileRepairField[] }
export type CompanionProfileRepairRequest = { action: 'read' }
  | {
      action: 'save';
      token: string;
      values: Partial<Record<BotProfileSourceFailure['field'], string>>;
      whenBusy?: 'wait' | 'stop';
      busyHomeDeviceId?: string;
      force?: boolean;
      forceHomeDeviceId?: string;
    };
export type CompanionProfileRepairResult = {
  ok: true;
  draft?: CompanionProfileRepairDraft;
  /** Local repair save only: the remote home handed the companion over, so arrival is awaited here. */
  handedOver?: true;
} | Extract<CompanionCloudActionResult, { ok: false }>;

export interface CompanionTakeOverOptions {
  /** User confirmed continuing with a default profile when the cloud has no uploaded profile snapshot. */
  allowMissingProfile?: boolean;
}

/**
 * What a move does while the companion is still working (a turn running or queued in any of
 * its tasks): fail with `BUSY` (default), wait for it to finish, or stop it first.
 */
export interface CompanionSwitchOptions {
  whenBusy?: 'wait' | 'stop';
  /**
   * The home that returned `BUSY`: `whenBusy` applies only to that home. If the companion moved
   * to another computer meanwhile, retrying fails with `HOME_CONFLICT` without stopping work there.
   */
  busyHomeDeviceId?: string;
  /** User confirmed continuing with a default profile when switching in take-over mode without a snapshot. */
  allowMissingProfile?: boolean;
  /**
   * Take the companion over here although its home's state could not be confirmed
   * (`HOME_UNRESPONSIVE`); what it has not synced yet may stay on that computer. Local UI only.
   * Only counts together with `forceHomeDeviceId`.
   */
  force?: boolean;
  /**
   * The home the owner confirmed forcing past. A force applies to that home only: if the home has
   * changed meanwhile the move fails with `HOME_CONFLICT` (nothing written), and the final write
   * compares-and-sets against this home.
   */
  forceHomeDeviceId?: string;
  /**
   * Profile correction submitted by a remote repair dialog and forwarded to the online home over
   * `maker:companion-cloud:hand-over` (v6+). Never accepted from the local `switch-home` IPC.
   */
  profileCorrection?: CompanionProfileCorrection;
}

export interface CompanionTranscriptMessage {
  /** Chat Server message id. */
  id: string;
  seq: string;
  role: 'user' | 'assistant';
  text: string;
  /** Unix ms. */
  createdAt: number;
  /** Files sent with the message, stored with the room (open through the companion's room). */
  attachments?: Array<{ mediaId: string; name: string }>;
}

export interface CompanionTranscriptPage {
  /** Oldest first. */
  messages: CompanionTranscriptMessage[];
  /** Pass back as `before` for older messages; absent at the start of the room. */
  nextBefore?: string;
}

/** A copy of Cindy in the cloud (made from the Cindy preset), one of several to merge. */
export interface CompanionCindyCopy {
  botId: string;
  name: string;
  homeDeviceId: string | null;
}

export type CompanionMergeResult =
  | { ok: true; merged: number; messages: number; memories: number; skills: number; renamed: string[] }
  | { ok: false; code: CompanionCloudFailureCode };

export interface CompanionTransferTarget {
  deviceId: string;
  name: string;
  online: boolean;
  /** The computer asking (only in `CompanionHomeChoices`). */
  isSelf?: boolean;
  /** Selectable target where the companion's project rules and automations do not run. */
  outdated?: boolean;
  /** A V2 buddy with project automations can run them here without desktop notifications. */
  projectAutomationNotice?: true;
}

/**
 * Where a companion can move, as seen from this computer (cloud-companions.md §3.1):
 * - `local`: this computer is the home and hands it over itself;
 * - `remote`: the home is another reachable computer, asked to hand it over;
 * - `takeOver`: the home cannot be reached; only this computer can continue it. With `reason:
 *   'HOME_UNRESPONSIVE'` the home's state could not be confirmed: taking over needs `force`;
 * - `unavailable`: the home cannot be changed from here (`reason`).
 */
export interface CompanionHomeChoices {
  homeDeviceId: string | null;
  /** Device-link name of the home; empty when unknown here. */
  homeName?: string;
  mode: 'local' | 'remote' | 'takeOver' | 'unavailable';
  reason?: 'HOME_OUTDATED' | 'NOT_ENABLED' | 'NOT_FOUND' | 'HOME_UNRESPONSIVE';
  /** Computers it can move to (never the current home). */
  targets: CompanionTransferTarget[];
  /** Why this computer is not among the targets of a remote home: it has not allowed same-account control. */
  thisComputer?: 'REMOTE_CONTROL_OFF';
}
