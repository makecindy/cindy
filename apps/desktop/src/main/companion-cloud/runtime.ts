/**
 * Background sync and home changes owned by one Chat Server instance (one account +
 * endpoint). Started only when the server announces companion homes; background
 * transient failures are retried; rejected profile sources are surfaced without replaying writes.
 */
import type { DeliverToCanonical } from './directRoom.js';
import { isMissingBotModelError } from '../../shared/ipc-errors.js';
import { randomUUID } from 'node:crypto';
import {
  COMPANION_CLOUD_CAPS_CHANNEL, COMPANION_CLOUD_LEGACY_SKILL_MAX_BODY_BYTES, COMPANION_CLOUD_PROFILE_REPAIR_HAND_OVER_VERSION,
  COMPANION_CLOUD_REMOTE_HAND_OVER_VERSION, COMPANION_CLOUD_SKILL_SOURCE_VERSION, COMPANION_CLOUD_STORE_READ_VERSION,
  COMPANION_CLOUD_TEAMMATE_PROJECT_VERSION, DeviceLinkError, companionCloudCapsVersion, isCloudDeviceId,
  type CompanionOversizedSkill, type InvokeResultPayload,
} from '@cindy/device-link';
import { parseBotSkillFile } from '../maker-ipc/botSkillStore.js';
import { correctedProfile, profileRepairFields, profileRepairVersion, CompanionProfileRepairError, type ProfileCorrection } from './profileRepair.js';
import type {
  CompanionProfileRepairRequest,
  CompanionProfileRepairField,
  CompanionProfileRepairResult,
  CompanionCindyCopy,
  CompanionMergeResult,
  CompanionTranscriptMessage,
  CompanionCloudActionResult,
  CompanionHomeChoices,
  CompanionSwitchOptions,
  CompanionTakeOverOptions,
  CompanionTranscriptPage,
  CompanionTransferTarget,
} from '../../shared/companionCloud.js';
import type { DeviceLinkDeviceView } from '../../shared/deviceLinkIpc.js';
import { BotProfileSourceTooLong, type BotProfileSourceFailure } from '../../shared/botProfileSources.js';
import { isMobilePlatform } from '@cindy/maker-shared/device-list';
import type { CompanionHomeRegistry } from './homes.js';
import type { CompanionArrivalNotice } from './capabilities.js';
import { assertCompanionIdentity, CompanionIdentityConflict, materializeCompanion, rebuildPending, type CompanionHistoryAttachment, type CompanionMaterializeHost, type CompanionMaterializeResult, type CompanionRoomDownload, type CompanionWriteFence } from './materialize.js';
import { createCompanionMirror, type CompanionMediaUpload, type CompanionMirrorAttachment, type CompanionMirrorCursor, type CompanionMirrorRow } from './mirror.js';
import { readAllRoomMessages, searchCompanionRooms, transcriptPageOf, type CompanionRoomSearchFilter, type CompanionRoomSearchResult } from './room.js';
import { resolveCompanionSkillFiles } from './skillFiles.js';
import { isCindyCompanion, mergeCompanionsInto, readProfileSnapshot } from './merge.js';
import { importCloudHistory } from './materialize.js';
import type { CompanionCloudState } from './state.js';
import { chatRejection, errorCode, isUnreachable, type CompanionApi, type CompanionLog } from './types.js';
import { createCompanionStore, readCompanionRestoreValue, readPreference, type CompanionStoreTransfer } from './store.js';
import { COMPANION_PROFILE_KEY, COMPANION_READ_INCOMPLETE, COMPANION_SKILL_FILES_PREFIX, COMPANION_SKILL_PREFIX, COMPANION_VALUE_TOO_LARGE, canonicalJson, createCompanionUploader, isCompanionProfileSnapshot, type CompanionPreferenceValue } from './uploader.js';

/** Local platform and database ports of the cloud companion runtime. */
export interface CompanionCloudHost {
  /** Archive only a confirmed retired copy while retaining local history. */
  retireLocalCopy?: (botId: string, current: () => boolean) => Promise<void>;
  homes: CompanionHomeRegistry;
  openState: (endpoint: string, humanActorId: string, current: () => boolean) => CompanionCloudState;
  readValues: (botId: string, scope?: 'skills') => Promise<CompanionPreferenceValue[]>;
  /** A read-only existence check used when displaying Cloud Cindy as a destination. */
  hasProjectAutomations?: (botId: string) => Promise<boolean>;
  /** Read-only merge preflight: profiles (any status), task links and home files count as data.
   * Only an explicit false proves absence; missing capability/errors must never allow retirement. */
  hasLocalData?: (botId: string) => Promise<boolean>;
  /** The files a companion reply refers to that go to the room with it (replyArtifacts.ts). */
  replyAttachments?: (botId: string, sessionId: string, row: CompanionMirrorRow, text: string) => Promise<CompanionMirrorAttachment[]>;
  /** The companion's main task; null when it has none yet. Throws when it cannot be told (conflicting links). */
  canonicalSession: (botId: string) => Promise<string | null>;
  rowsAfter: (sessionId: string, cursor: CompanionMirrorCursor, limit: number) => Promise<CompanionMirrorRow[]>;
  latestRows: (sessionId: string, limit: number, options?: { excludeClientIdPrefix?: string }) => Promise<CompanionMirrorRow[]>;
  /** Hand a room message to the companion's canonical Session as an ordinary user message. */
  deliverToCanonical: DeliverToCanonical;
  /** Local profile, memory, skill or canonical message change of a companion. */
  onLocalChange?: (listener: (botId: string) => void) => () => void;
  /** Local side of taking a companion over; absent disables take-over and auto-materialize. */
  materializer?: Omit<CompanionMaterializeHost, 'latestRows'>;
  /** Current-home repair edits only the rejected sources, with a fresh local source/version check. */
  repairProfileSources?: (botId: string, fields: CompanionProfileRepairField[], values: ProfileCorrection['values'], fence: CompanionWriteFence) => Promise<void>;
  /**
   * The companion now runs here (a take-over, a pull-down or an un-demotion completed): make it a
   * V2 teammate (a project) if it is not one yet. Idempotent; a failure is retried on the next arrival or start.
   */
  upgradeArrived?: (botId: string) => Promise<void>;
  /** The owner's devices from device-link. */
  listDevices?: () => Promise<DeviceLinkDeviceView[]>;
  /**
   * The same directory with how far it can be trusted, for a home decision (`homeChoices`): a stale
   * snapshot marks rows offline and a partial one may miss rows, so neither confirms a home offline.
   * Rejects when it could not be read. Absent: the directory confirms nothing.
   */
  readDeviceDirectory?: () => Promise<CompanionDeviceDirectory>;
  /** Does that computer's Cindy support cloud companions (`maker:companion-cloud:caps`)? */
  probeCompanionCloud?: (deviceId: string) => Promise<boolean>;
  receiveCompanionVersion?: (deviceId: string) => Promise<number>;
  /**
   * Ask a companion's home on another computer (device-link): its cloud-companion version (0 when
   * it cannot be reached), the computers it can hand the companion to, and the hand-over itself.
   */
  homeLink?: {
    /** Another computer's version for listing and merging (0 also when it did not answer): never a home decision. */
    version: (deviceId: string) => Promise<number>;
    /**
     * What the companion's own home answered (see `askCompanionHome`), for deciding a move. Three
     * states, never folded: answered / refused (the only automatic take-over) / unconfirmed. `mode`
     * is how long it is asked (`CompanionHomeProbeMode`).
     */
    homeStatus: (deviceId: string, mode: CompanionHomeProbeMode) => Promise<CompanionHomeAnswer>;
    receiveVersion?: (deviceId: string) => Promise<number>;
    targets: (deviceId: string, botId?: string) => Promise<CompanionTransferTarget[]>;
    handOver: (deviceId: string, botId: string, targetDeviceId: string, options?: CompanionSwitchOptions) => Promise<CompanionCloudActionResult>;
    /** Ask the kept Cindy's home to merge the other copies into it. */
    merge?: (deviceId: string, keepBotId: string, fromBotIds: string[]) => Promise<CompanionMergeResult>;
    /** Ask a copy's home to send everything it has not sent yet (before a merge reads the cloud). */
    flush?: (deviceId: string, botId: string) => Promise<CompanionCloudActionResult>;
  };
  /** Stop every running or queued turn of the companion (its main task, group lanes, delegations). */
  stopBotTurns?: (botId: string, shouldContinue?: () => boolean) => Promise<void>;
  /** A turn is running (or queued) in any of the companion's tasks (main task, group lanes, delegations). */
  isBotBusy?: (botId: string) => Promise<boolean>;
  /** Random id of this Cindy installation (per userData); absent disables the install guard. */
  installationId?: () => string;
  /** Owner-scoped persisted shadow set (demotion survives restarts, an offline server and a disabled feature). */
  shadows?: { read: () => string[]; write: (ids: string[]) => void };
}

export interface CompanionCloudBot { botId: string; actorId: string; name: string }
/** Live actor record owned by chatServer.ts; home changes are written back in place. */
export interface CompanionRuntimeActor {
  id: string; kind: string; externalId: string; name: string; avatar?: string | null; avatarSource?: string | null; homeDeviceId?: string | null;
  /** Disabled in the cloud after deletion or merge. */
  disabled?: boolean;
}

export interface CompanionRefreshOptions {
  /** Keep this bot read-only during the actor refresh (no create, home claim, or profile publish). */
  readOnlyForBotId?: string;
  /** Original actor id expected for `readOnlyForBotId` (allows local demotion only when it moved away). */
  expectedActorId?: string;
}

export interface CompanionCloudRuntime {
  readonly state: CompanionCloudState;
  kickUploads: (botId?: string) => void;
  kickMirror: (botId?: string) => void;
  roomIdFor: (botId: string) => string | null;
  isDirectRoom: (roomId: string) => boolean;
  /** Search the rooms of companions that run on another computer; this computer already holds its own. */
  searchOtherRooms: (query: string, options: { teammateId?: string; filter?: CompanionRoomSearchFilter }) => Promise<CompanionRoomSearchResult>;
  /** One full upload + mirror pass (tests and explicit refresh). */
  syncNow: () => Promise<void>;
  /** Demote local copies homed elsewhere and materialize companions handed to this computer. */
  reconcile: (
    localProfiles: Array<{ id: string; status: string }>,
    options?: {
      skipBotId?: string;
      skipBotIds?: ReadonlySet<string>;
      onlyActorForBot?: ReadonlyMap<string, string>;
      /** Returns false once the enclosing refresh pass has been cancelled or superseded. */
      isCurrent?: () => boolean;
    },
  ) => Promise<void>;
  /** Original actor id currently undergoing a hand-over for `botId`, if any. */
  handOverActorId?: (botId: string) => string | undefined;
  takeOver: (
    botId: string,
    options?: CompanionTakeOverInternalOptions | (ProfileCorrection & { actorId: string; home: string | null }),
  ) => Promise<CompanionCloudActionResult>;
  /**
   * Renderer IPC entry for 「在这台电脑继续」: recovers directly when this computer is already the home
   * (same-device install shadow or rejected local restore), and otherwise delegates to `switchHome` so no
   * caller can bypass the three-state home check or the owner's bound force confirmation.
   */
  recoverHere: (botId: string, options?: CompanionTakeOverOptions) => Promise<CompanionCloudActionResult>;
  repairProfile: (botId: string, request: CompanionProfileRepairRequest) => Promise<CompanionProfileRepairResult>;
  transfer: (botId: string, targetDeviceId: string, options?: CompanionSwitchOptions) => Promise<CompanionCloudActionResult>;
  transferTargets: (botId?: string) => Promise<CompanionTransferTarget[]>;
  /** Where the companion can move, seen from this computer (any computer, not only its home). */
  homeChoices: (botId: string, includeProjectNotice?: boolean) => Promise<CompanionHomeChoices>;
  /** Move the companion to `targetDeviceId` from any computer: hand over here, ask its home, or take over. */
  switchHome: (botId: string, targetDeviceId: string, options?: CompanionSwitchOptions) => Promise<CompanionCloudActionResult>;
  transcript: (botId: string, before?: string) => Promise<CompanionTranscriptPage>;
  /** Import a server-delivered private report into the same local companion timeline. */
  receivePrivateReport: (botId: string) => Promise<boolean>;
  /** The copies of Cindy in the cloud when there is more than one (otherwise empty). */
  cindyCopies: () => Promise<CompanionCindyCopy[]>;
  /** Merge the other copies into `keepBotId`, on its home (here, or asked over device-link). */
  mergeCindy: (keepBotId: string, fromBotIds: string[]) => Promise<CompanionMergeResult>;
  /** The same merge, asked by another computer: only when this computer runs the kept copy. */
  mergeCindyHere: (keepBotId: string, fromBotIds: string[]) => Promise<CompanionMergeResult>;
  /** Before a merge on another computer: send everything of a companion homed here to the server. */
  flushHere: (botId: string) => Promise<CompanionCloudActionResult>;
  /** What the last move to this computer could not keep of the companion's setup, until dismissed. */
  arrivalNotices: (botId: string) => CompanionArrivalNotice[];
  profileFailure: (botId: string) => BotProfileSourceFailure | undefined;
  needsModelSetup: (botId: string) => boolean;
  dismissArrivalNotices: (botId: string) => void;
  /** One of the files in the companion's room, brought to this computer. */
  attachment: (botId: string, mediaId: string) => Promise<CompanionHistoryAttachment>;
  /** The companion was deleted on its home (this computer): retire its cloud actor (retried until it succeeds). */
  retire: (botId: string) => Promise<void>;
  /** Explicit deletion on the current, confirmed home. A conflict leaves the actor live. */
  retireHere: (botId: string, expectedActorId: string) => Promise<boolean>;
  /** Demoted here, or homed on this device but owned by another Cindy installation. */
  isShadowed: (botId: string) => boolean;
  /** This installation is confirmed to run the companion (always true without an install guard). */
  installConfirmed: (botId: string) => boolean;
  /** Every shadowed local companion id (persisted by the caller). */
  shadowIds: () => string[];
  dispose: () => void;
}

/**
 * Bot preference naming the installation (and its device) that runs the companion. Another
 * installation on the same device defers to it; a record from another device means the
 * companion was handed here.
 */
export const COMPANION_INSTALL_KEY = 'companion.install.v1';
const INSTALL_RECHECK_MS = 2 * 60_000;

const companionDeletionKey = (actorId: string) => `companion.deleted.v1:${actorId}`;

export async function hasCompanionDeletionMarker(api: CompanionApi, actorId: string): Promise<boolean> {
  // Read as the account owner. The server no longer accepts a disabled actor as the caller.
  return (await readPreference(api, undefined, companionDeletionKey(actorId)))?.value === actorId;
}

type TakeOverFailureStage = 'actor-lookup' | 'profile-check' | 'home-cas' | 'local-demotion' | 'install-claim' | 'local-restore';

let active: CompanionCloudRuntime | null = null;
/** The running sync of the current account, or null when the feature is off. */
export function activeCompanionCloud(): CompanionCloudRuntime | null { return active; }

type Only = Set<string> | null | undefined;
const union = (left: Only, right: Set<string> | null): Only =>
  left === null || right === null ? null : new Set([...(left ?? []), ...right]);

export { isUnreachable };

class SkillTargetOutdated extends Error {
  constructor(readonly skill: CompanionOversizedSkill) { super('SKILL_TARGET_OUTDATED'); }
}

function checkLegacySkillSizes(values: CompanionPreferenceValue[]): void {
  for (const { key, value } of values) {
    if (!key.startsWith(COMPANION_SKILL_PREFIX)) continue;
    const content = (value as { content?: unknown } | null)?.content;
    if (typeof content !== 'string') continue;
    const bodyBytes = Buffer.byteLength(parseBotSkillFile(content).body, 'utf8');
    if (bodyBytes > COMPANION_CLOUD_LEGACY_SKILL_MAX_BODY_BYTES) {
      throw new SkillTargetOutdated({ slug: key.slice(COMPANION_SKILL_PREFIX.length), bodyBytes });
    }
  }
}

function actionFailure(error: unknown, fallback: 'FAILED' | 'OFFLINE' = 'FAILED'): CompanionCloudActionResult {
  if (error instanceof CompanionProfileRepairError) return { ok: false, code: 'FAILED', profileRepairError: error.reason };
  if (error instanceof BotProfileSourceTooLong) return { ok: false, code: 'FAILED', profileFailure: error.failure };
  if (error instanceof CompanionIdentityConflict) return { ok: false, code: 'LOCAL_CINDY_CONFLICT' };
  if (error instanceof Error && error.message === 'PROFILE_SNAPSHOT_MISSING') return { ok: false, code: 'PROFILE_SNAPSHOT_MISSING' };
  const conflict = chatRejection(error, 409, 'HOME_DEVICE_CONFLICT');
  if (conflict) return { ok: false, code: 'HOME_CONFLICT', homeDeviceId: typeof conflict.homeDeviceId === 'string' ? conflict.homeDeviceId : null };
  return { ok: false, code: isUnreachable(error) ? 'OFFLINE' : fallback };
}

const AUTO_RETRY_MS = 60_000;
/** How long a whole room read serves "load older" in the cloud conversation view. */
const TRANSCRIPT_CACHE_MS = 5 * 60_000;
/** How long a companion's profile snapshot answers "is this a copy of Cindy". */
const PROFILE_CACHE_MS = 5 * 60_000;

/** How long a move waits for the companion to finish its turn (the device-link budget is larger). */
export const COMPANION_BUSY_WAIT_MS = 4 * 60_000;
/** After asking the turn to stop, how long it may take to settle. */
const COMPANION_STOP_SETTLE_MS = 30_000;
const BUSY_POLL_MS = 2_000;

/** The home has uploaded the profile snapshot a take-over builds the companion from. */
export function hasProfileSnapshot(rows: unknown): boolean {
  const row = (Array.isArray(rows) ? rows : []).find((candidate: { key?: unknown }) => candidate?.key === COMPANION_PROFILE_KEY) as { value?: unknown } | undefined;
  return isCompanionProfileSnapshot(row?.value);
}

/**
 * `takeOver` options inside the main process: `expectedHomeDeviceId` binds a take-over from
 * `switchHome` to the home its decision was made for (and, for a force, the home the owner confirmed):
 * a different current home is refused and the final write compares against it. `null` means the
 * decision saw no home; absent (`undefined`) means unbound. Not accepted over IPC.
 */
export type CompanionTakeOverInternalOptions = CompanionTakeOverOptions & { expectedHomeDeviceId?: string | null };

/**
 * Evidence that a value is the home's own reply to this very probe: the device-link call resolved with
 * the invoke-result paired to the request it wrote. Only `companionHomeProbe` attaches it (the symbol is
 * not exported), so a refusal cannot be built from anything else (cloud-companions.md §3.1).
 */
declare const homeReplyEvidence: unique symbol;
interface HomeReply { readonly from: 'peer'; readonly [homeReplyEvidence]: true }

/**
 * One cloud-companion caps probe of a companion's home, by who answered it:
 * - `from: 'peer'`: the call resolved with the home's reply to this request — its declared version
 *   (`answer`), or an error code and message (`refused`, still to be checked against the allow-list);
 * - `from: 'local'`: everything else. Every device-link failure is thrown, never resolved: this
 *   computer's cached state and policies, a link not ready, the breaker, the relay's answers, a closed
 *   link, a timeout or cancel (#11999 review, zqchris 11-25). Its code is kept for diagnostics only and
 *   never decides anything. A probe that rejects counts the same.
 */
export type CompanionHomeProbeOutcome =
  | (HomeReply & { kind: 'answer'; version: number })
  | (HomeReply & { kind: 'refused'; code: string; message?: string })
  | { from: 'local'; kind: 'failed'; code?: string };

/** Why a home explicitly cannot hand over itself, as its own reply said it. */
export type CompanionHomeRefusal = 'control-off' | 'access-revoked' | 'older-cindy';
/**
 * The only replies that let a home be taken over without the owner forcing it (allow-list,
 * cloud-companions.md §3.1), as the home's own dispatcher answers them: its same-account control off,
 * or this computer's access revoked. The routing gate on the home's side answers other codes
 * (`CHANNEL_NOT_ALLOWED` «Encrypted transport required», `BACKPRESSURE`), so it never reaches these.
 * A `Map`: the code is untrusted text, and an object lookup would also find inherited properties
 * (`constructor`, `__proto__`…) (#11999 review, zqchris 11-25).
 */
const HOME_EXPLICIT_REFUSALS: ReadonlyMap<string, CompanionHomeRefusal> = new Map([
  ['REMOTE_DISABLED', 'control-off'],
  ['ACCESS_REVOKED', 'access-revoked'],
]);
/**
 * What the home's dispatcher answers for a channel it does not have (unchanged since the first
 * open-source release). The same code also comes from the routing layer before any handler runs
 * (`Encrypted transport required`) or from other gates: those prove nothing about the home's version.
 */
const OLDER_CINDY_ANSWER = `channel '${COMPANION_CLOUD_CAPS_CHANNEL}' not allowed remotely`;
/**
 * First wait, then one longer try: right after start-up the link to an online home can be slow.
 * Chosen by this change's author without field measurements (#11999 lists it for the maintainer).
 */
const HOME_PROBE_WAITS_MS = [8_000, 15_000];
/**
 * The one wait once the owner has read the force warning and confirmed forcing past this very home:
 * the home is still asked (an answer hands the companion over normally), but not for the full
 * `HOME_PROBE_WAITS_MS` again, which the menu has just spent. 5 s is origin/main's earlier probe wait.
 */
const HOME_FORCED_PROBE_WAIT_MS = 5_000;

/**
 * How long a home is asked (cloud-companions.md §3.1): `full` for every decision that could move it
 * without the owner's force; `brief` (one `HOME_FORCED_PROBE_WAIT_MS`) only for a move the owner
 * confirmed forcing past this very home, where any outcome but an answer takes it over as forced.
 */
export type CompanionHomeProbeMode = 'full' | 'brief';

/**
 * What a companion's home answered, for deciding a move (cloud-companions.md §3.1). Three states that
 * are never folded into each other: `answered` (the version it declared), `refused` (an allow-listed
 * refusal in the home's own reply: the original automatic take-over) and `unconfirmed` (anything else).
 * A missing answer, or one this computer or a middle layer gave instead of the home, is never a refusal.
 */
export type CompanionHomeAnswer =
  | { kind: 'answered'; version: number }
  | (HomeReply & { kind: 'refused'; refusal: CompanionHomeRefusal })
  | { kind: 'unconfirmed' };

/** What one probe confirms: only the home's own reply, with a version or an allow-listed refusal. */
function confirmedHomeAnswer(outcome: CompanionHomeProbeOutcome): CompanionHomeAnswer | null {
  if (outcome.from !== 'peer') return null;
  if (outcome.kind === 'answer') return outcome.version >= 1 ? { kind: 'answered', version: outcome.version } : null;
  const refusal = HOME_EXPLICIT_REFUSALS.get(outcome.code)
    ?? (outcome.code === 'CHANNEL_NOT_ALLOWED' && outcome.message === OLDER_CINDY_ANSWER ? 'older-cindy' : undefined);
  return refusal ? { ...replyEvidence(outcome), kind: 'refused', refusal } : null;
}

/** The source of a home reply, carried into what it decides (only ever from a reply). */
function replyEvidence(reply: HomeReply): HomeReply {
  return { from: reply.from } as HomeReply;
}

/** The device directory as read for one home decision, with how far it can be trusted. */
export interface CompanionDeviceDirectory {
  devices: DeviceLinkDeviceView[];
  /** The bounded last-known snapshot, not a fresh answer: its rows are marked offline. */
  stale?: boolean;
  /** Only one directory leg answered, merged over the last complete read: neither a row nor its absence is authoritative. */
  partial?: boolean;
}

/**
 * One caps probe of a companion's home through `invoke` (the device-link call). A resolved call is the
 * invoke-result paired to the request it wrote, so it is the home's reply (`from: 'peer'`); a call that
 * threw, rejected or timed out after `timeoutMs` is `from: 'local'`, whatever its code.
 * `askCompanionHome` decides which replies may count as a refusal.
 */
export function companionHomeProbe(invoke: () => Promise<InvokeResultPayload>) {
  const reply = { from: 'peer' } as HomeReply;
  return async (timeoutMs: number): Promise<CompanionHomeProbeOutcome> => {
    let timer: ReturnType<typeof setTimeout> | undefined;
    let result: InvokeResultPayload;
    try {
      result = await Promise.race([
        invoke(),
        new Promise<never>((_, reject) => { timer = setTimeout(() => reject(new Error('caps probe timed out')), timeoutMs); }),
      ]);
    } catch (error) {
      return { from: 'local', kind: 'failed', ...(error instanceof DeviceLinkError ? { code: error.code } : {}) };
    } finally { clearTimeout(timer); }
    return result.ok ? { ...reply, kind: 'answer', version: companionCloudCapsVersion(result.result) }
      : { ...reply, kind: 'refused', code: result.error.code, message: result.error.message };
  };
}

/**
 * Ask a companion's home what it can do (cloud-companions.md §3.1). Only the home's own explicit reply
 * counts: a version it declared, or a refusal from the allow-list above. Anything else — anything thrown
 * here or by a middle layer (cached control-off, relay, link, breaker, timeout), an unknown or new code,
 * a malformed answer, a probe that rejected — is asked once more with a longer wait, and is then
 * `unconfirmed`: the move needs the owner's explicit force.
 */
export async function askCompanionHome(
  probe: (timeoutMs: number) => Promise<CompanionHomeProbeOutcome>, mode: CompanionHomeProbeMode = 'full',
): Promise<CompanionHomeAnswer> {
  for (const timeoutMs of mode === 'brief' ? [HOME_FORCED_PROBE_WAIT_MS] : HOME_PROBE_WAITS_MS) {
    const outcome = await probe(timeoutMs).catch((): CompanionHomeProbeOutcome => ({ from: 'local', kind: 'failed' }));
    const answer = confirmedHomeAnswer(outcome);
    if (answer) return answer;
  }
  return { kind: 'unconfirmed' };
}

/**
 * One home check in flight per home and mode (cloud-companions.md §3.1). Decisions that overlap for the
 * same home and mode (the settings menu and the 近况 popover, a menu opened again) share the call in
 * flight. Nothing is cached: once it settles, the next decision asks again, so a confirmation always
 * gets the home's state at that moment. `full` and `brief` never share a call: a brief «unconfirmed»
 * must not end a full check early, and a forced confirmation does not wait out a full check in flight
 * (it asks once itself). Keyed by the home's id, so one home's answer (and its reply evidence) never
 * decides for another home.
 */
export function coalesceHomeStatus(
  status: (deviceId: string, mode: CompanionHomeProbeMode) => Promise<CompanionHomeAnswer>,
): (deviceId: string, mode: CompanionHomeProbeMode) => Promise<CompanionHomeAnswer> {
  const inFlight = new Map<string, Promise<CompanionHomeAnswer>>();
  return (deviceId, mode) => {
    const key = `${mode}\u0000${deviceId}`;
    const running = inFlight.get(key);
    if (running) return running;
    const call = (async () => status(deviceId, mode))()
      .finally(() => { if (inFlight.get(key) === call) inFlight.delete(key); });
    inFlight.set(key, call);
    return call;
  };
}

/**
 * A directory read complete and fresh (not the stale snapshot, not a partial merge): the only one whose
 * row may say a home is offline. Only `freshDirectory` makes one.
 */
declare const freshDirectoryEvidence: unique symbol;
type FreshDirectory = CompanionDeviceDirectory & { readonly [freshDirectoryEvidence]: true };
function freshDirectory(directory: CompanionDeviceDirectory | null): FreshDirectory | null {
  return directory && !directory.stale && !directory.partial ? directory as FreshDirectory : null;
}

/**
 * Why a move may take the companion over here without the owner forcing it, each with its evidence, or
 * the owner's force for the home it was confirmed for. Only these reach `takeOver` from `switchHome`:
 * an `offline` needs a fresh, complete directory; a `refused` (older Cindy included) needs the home's
 * own reply; an unconfirmed home is none of them (type-checked).
 */
type TakeOverBasis =
  | { kind: 'no-home' }
  | { kind: 'offline'; directory: FreshDirectory }
  | { kind: 'refused'; reply: Extract<CompanionHomeAnswer, { kind: 'refused' }> }
  | { kind: 'forced'; home: string };
/** One home decision: the choices shown, and what they rest on. */
interface HomeDecision {
  choices: CompanionHomeChoices;
  basis: { kind: 'local' | 'unavailable' | 'unconfirmed' } | { kind: 'remote'; version: number } | Exclude<TakeOverBasis, { kind: 'forced' }>;
}

/** Same computers Orca may run work on (orcaRemoteWorkers.isExecutionDeviceCandidate). */
export function isCompanionTransferTarget(device: DeviceLinkDeviceView): boolean {
  return device.online && device.remoteControlEnabled && device.controlEnabled && !device.isSelf && !isMobilePlatform(device.platform);
}

export function startCompanionCloud(input: {
  api: CompanionApi;
  /** A local admission delay is not a failed ownership check. Keep this
   * distinction with the transport; data sync and explicit actions keep api. */
  backgroundIdentity?: { api: CompanionApi; isDeferred: (error: unknown) => boolean };
  backgroundMirror?: { api: CompanionApi; check: () => void };
  host: CompanionCloudHost;
  endpoint: string;
  humanActorId: string;
  selfDeviceId?: string;
  current: () => boolean;
  /** Durable Chat Server display projection; takeover and runtime reconstruction still read authoritative history. */
  transcript?: (roomId: string, actorId: string, refresh: boolean) => Promise<CompanionTranscriptMessage[]>;
  /** Active local companions whose home is this computer (and not demoted). */
  bots: () => CompanionCloudBot[];
  /** A local companion the owner paused: not synced or moved, and a merge asks to resume it first. */
  paused?: (botId: string) => boolean;
  /** The account's actors as last read by register(). */
  actors?: () => CompanionRuntimeActor[];
  /** Whether the cached actor roster is currently valid (not invalidated pending reread) and its invalidation epoch. */
  actorsState?: () => { valid: boolean; epoch: number };
  /** Re-read actors for passive reconciliation (forced register). */
  refresh?: (options?: CompanionRefreshOptions) => Promise<void>;
  /** Explicit actions refresh through their own channel, not passive admission. */
  refreshForeground?: (options?: CompanionRefreshOptions) => Promise<void>;
  /** Publish the registry snapshot after a local home change. */
  publish?: () => void;
  /** The set of hidden local copies changed (a copy was demoted or taken over): what depends on it re-reads. */
  onShadowChanged?: () => void;
  /** Publish the companions' actor name and avatar now (they sync outside the preferences). */
  syncProfile?: (botId: string, options?: { expectedActorId?: string; assertActor?: () => void }) => Promise<void>;
  /** Room files (chatServerMedia): the mirror uploads the owner's attachments; readers download them. */
  media?: { upload: CompanionMediaUpload; download: CompanionRoomDownload };
  /** The server's companion store (capability `companionStore`); without it only preferences are used. */
  store?: { enabled: () => boolean; transfer?: CompanionStoreTransfer };
  log?: CompanionLog;
  uploadIntervalMs?: number;
  /** A Host can verify permanent deletion and clean its archived copy. */
  onRetiredCopy?: (actor: CompanionRuntimeActor) => void;
  mirrorIntervalMs?: number;
  /** Run a first pass shortly after start (default). Harnesses drive passes explicitly. */
  initialKick?: boolean;
}): CompanionCloudRuntime {
  const backgroundIdentityApi = input.backgroundIdentity?.api ?? input.api;
  const refreshForeground = input.refreshForeground ?? input.refresh;
  const state = input.host.openState(input.endpoint, input.humanActorId, input.current);
  const roomName = (botId: string) => input.bots().find(bot => bot.botId === botId)?.name ?? '';
  const store = input.store ? createCompanionStore(input.api, input.store) : undefined;
  const uploader = createCompanionUploader({ api: input.api, state, log: input.log, store,
    readValues: async (botId, actorId, assertActor) => {
      assertActor?.();
      const localValues = await input.host.readValues(botId);
      assertActor?.();
      const entry = state.bot(botId);
      const blocked = new Set(entry?.actorId === actorId ? entry.restoreBlockedKeys : undefined);
      // Skip protected attachments before the resolver can send their stale files to room storage.
      const blockedFiles = [...blocked].filter(key => key.startsWith(COMPANION_SKILL_FILES_PREFIX));
      return resolveCompanionSkillFiles(localValues.filter(value => !blocked.has(value.key)), {
        known: sha256 => {
          const current = state.bot(botId);
          return current?.actorId === actorId ? current.skillFileMedia?.[sha256] : undefined;
        },
        gaps: state.bot(botId)?.actorId === actorId ? state.bot(botId)?.skillFileGaps ?? {} : {},
        ...(input.media ? { upload: async file => {
          assertActor?.();
          const roomId = await mirror.ensureRoom(botId, actorId, roomName(botId), assertActor);
          assertActor?.();
          // As the owner: a room file with no message is readable only by whoever uploaded it.
          const attachment = { id: file.sha256, name: file.name, category: 'file' as const,
            mimeType: 'application/octet-stream', size: file.size, url: null, path: file.path };
          const [block] = await (assertActor
            ? input.media!.upload(roomId, `skill-file:${file.sha256}`, [attachment], input.humanActorId, assertActor)
            : input.media!.upload(roomId, `skill-file:${file.sha256}`, [attachment], input.humanActorId));
          assertActor?.();
          if (!block?.mediaId) throw new Error('ATTACHMENT_UNAVAILABLE');
          return block.mediaId;
        } } : {}),
        retain: (media, gaps, preserveExisting) => {
          assertActor?.();
          const known = state.bot(botId);
          const knownMedia = known?.actorId === actorId ? known.skillFileMedia : undefined;
          const knownGaps = known?.actorId === actorId ? known.skillFileGaps : undefined;
          const nextMedia = preserveExisting || blockedFiles.length ? { ...knownMedia, ...media } : media;
          const nextGaps = preserveExisting ? knownGaps ?? {} : { ...gaps };
          if (!preserveExisting) for (const key of blockedFiles) {
            const slug = key.slice(COMPANION_SKILL_FILES_PREFIX.length);
            const gap = knownGaps?.[slug];
            if (gap) nextGaps[slug] = gap;
          }
          if (canonicalJson([nextMedia, nextGaps]) === canonicalJson([knownMedia ?? {}, knownGaps ?? {}])) return;
          state.update(botId, actorId, entry => { entry.skillFileMedia = nextMedia; entry.skillFileGaps = nextGaps; });
        },
        ...(assertActor ? { assertActor } : {}),
        ...(input.log ? { log: input.log } : {}),
      });
    },
    confirmHome: async (_botId, actorId) => {
      const actors = await input.api<CompanionRuntimeActor[]>('/actors');
      return actors.find(actor => actor.id === actorId)?.homeDeviceId === input.selfDeviceId;
    },
    onLostHome: (botId, actorId) => {
      void input.refresh?.({ readOnlyForBotId: botId, expectedActorId: actorId }).catch(() => undefined);
    },
  });
  const mirrorDeps = { state, humanActorId: () => input.humanActorId,
    canonicalSession: input.host.canonicalSession, rowsAfter: input.host.rowsAfter, latestRows: input.host.latestRows,
    ...(input.media ? { uploadMedia: input.media.upload } : {}),
    ...(input.host.replyAttachments ? { replyAttachments: input.host.replyAttachments } : {}), ...(input.log ? { log: input.log } : {}) };
  const mirror = createCompanionMirror({ ...mirrorDeps, api: input.api });
  const backgroundMirror = input.backgroundMirror
    ? createCompanionMirror({ ...mirrorDeps, api: input.backgroundMirror.api }) : mirror;
  let disposed = false;
  const live = () => !disposed && input.current();
  const aborts = new AbortController();
  /** Writes started by this account stop as soon as it is no longer current. */
  const fence = {
    assertCurrent: () => { if (!live()) throw new Error('OWNER_CHANGED'); },
    signal: aborts.signal,
  };
  // Install guard: which bots this installation runs ('mine'), another install on this device
  // runs ('other'), or another computer ran before handing them here ('handed').
  // Bound to actorId so a replacement actor never inherits an earlier actor's confirmation.
  type InstallOwner = 'mine' | 'other' | 'handed';
  const installs = new Map<string, { actorId: string; owner: InstallOwner | 'pending'; checkedAt: number }>();
  const installId = input.host.installationId?.();
  const actorOf = (botId: string) => (input.actors?.() ?? []).find(a => a.kind === 'bot' && !a.disabled && (a.externalId === botId || a.id === botId));
  const installOwner = (botId: string, actorId?: string) => {
    if (!installId) return 'mine';
    const entry = installs.get(botId);
    if (!entry) return undefined;
    const expectedActorId = actorId ?? actorOf(botId)?.id ?? state.bot(botId)?.actorId;
    if (expectedActorId && entry.actorId !== expectedActorId) return undefined;
    return entry.owner;
  };
  const pick = (only: Set<string> | null) => input.bots()
    .filter(bot => (!only || only.has(bot.botId)) && installOwner(bot.botId, bot.actorId) === 'mine');
  const stillActorFor = (botId: string, actorId: string) =>
    live()
    && (!input.actors || actorOf(botId)?.id === actorId)
    && (!state.bot(botId) || state.bot(botId)!.actorId === actorId);
  const ownsStateSlot = (botId: string, actorId: string) =>
    live() && (!state.bot(botId) || state.bot(botId)!.actorId === actorId);
  const assertCurrentActor = (botId: string, actorId: string) => () => {
    const current = input.actors ? actorOf(botId) : undefined;
    const entry = state.bot(botId);
    if (!live()
      || (input.actors && (!current || current.disabled || current.id !== actorId
        || (input.selfDeviceId !== undefined && current.homeDeviceId !== input.selfDeviceId)))
      || (entry && entry.actorId !== actorId)) {
      throw new Error('NOT_HOME');
    }
  };
  let shadowKey = '';
  const publish = () => {
    if (!live()) return;
    input.publish?.();
    const key = [
      ...state.demotedBotIds(),
      ...[...installs].flatMap(([botId, value]) => {
        const expectedActorId = actorOf(botId)?.id ?? state.bot(botId)?.actorId;
        return value.owner === 'other' && (!expectedActorId || value.actorId === expectedActorId) ? [botId] : [];
      }),
    ].sort().join('|');
    if (key !== shadowKey) { shadowKey = key; input.onShadowChanged?.(); }
  };

  /** Explicit home actions must leave a diagnostic, without logging response text or paths. */
  function homeActionFailure(action: 'takeOver' | 'transfer' | 'switchHome', botId: string, error: unknown,
    { fallback, stage }: { fallback?: 'FAILED' | 'OFFLINE'; stage?: TakeOverFailureStage } = {}): CompanionCloudActionResult {
    const result = actionFailure(error, fallback);
    const reason = errorCode(error);
    input.log?.warn('Companion home change failed', { action, botId,
      code: /^[A-Z][A-Z0-9_]{0,79}$/.test(reason) ? reason : (result.ok ? 'FAILED' : result.code),
      ...(stage ? { stage } : {}),
      ...(error instanceof CompanionIdentityConflict ? { conflictingBotId: error.conflictingBotId } : {}),
    });
    return !result.ok && error instanceof CompanionIdentityConflict
      ? { ...result, conflictingBotId: error.conflictingBotId, conflictingDeviceId: input.selfDeviceId } : result;
  }

  function loop(run: (only: Set<string> | null) => Promise<void>, intervalMs: number, debounceMs: number) {
    let busy: Promise<void> | undefined;
    let queued: Only;
    let kicked: Only;
    let debounce: ReturnType<typeof setTimeout> | undefined;
    let urgent = false;
    const hold = (work: Promise<unknown>): Promise<void> => {
      busy = work.then(() => undefined, () => undefined).finally(() => {
        busy = undefined;
        const next = queued; queued = undefined;
        if (next !== undefined) void fire(next);
      });
      return busy;
    };
    const fire = (only: Set<string> | null): Promise<void> => {
      if (!live()) return Promise.resolve();
      if (busy) { queued = union(queued, only); return busy; }
      return hold(run(only).catch(error => { input.log?.warn('Companion sync cycle failed', { code: errorCode(error) }); }));
    };
    const interval = setInterval(() => { void fire(null); }, intervalMs);
    interval.unref?.();
    return {
      run: () => fire(null),
      /** Run `task` once the cycle in flight is done; cycles started meanwhile wait for it. */
      async exclusive<T>(task: () => Promise<T>): Promise<T> {
        while (busy) await busy;
        const result = task();
        void hold(result);
        return result;
      },
      kick(botId?: string, delayMs?: number) {
        kicked = union(kicked, botId === undefined ? null : new Set([botId]));
        const nextUrgent = delayMs === 0;
        if (urgent && !nextUrgent && debounce) return;
        urgent = nextUrgent;
        clearTimeout(debounce);
        debounce = setTimeout(() => {
          debounce = undefined; urgent = false;
          const only = kicked ?? null; kicked = undefined;
          void fire(only);
        }, delayMs ?? debounceMs);
        debounce.unref?.();
      },
      dispose() { clearInterval(interval); clearTimeout(debounce); debounce = undefined; urgent = false; },
    };
  }

  const uploads = loop(async only => {
    const initialRoster = input.actorsState?.();
    if (initialRoster && !initialRoster.valid) return;
    const startRosterEpoch = initialRoster?.epoch;
    const assertUploadActor = (botId: string, actorId: string) => () => {
      const roster = input.actorsState?.();
      if (roster && (!roster.valid || (startRosterEpoch !== undefined && roster.epoch !== startRosterEpoch))) {
        throw new Error('NOT_HOME');
      }
      assertCurrentActor(botId, actorId)();
    };
    // A first-upgrade burst is spread over cycles; continue soon when the budget ran out.
    if (await uploader.syncAll(pick(only), undefined, assertUploadActor)) uploads.kick();
    const afterRoster = input.actorsState?.();
    if (afterRoster && (!afterRoster.valid || (startRosterEpoch !== undefined && afterRoster.epoch !== startRosterEpoch))) return;
    for (const bot of pick(only)) {
      const entry = state.bot(bot.botId), restored = entry?.profileCorrection?.restored;
      if (entry?.actorId === bot.actorId && restored && !entry.demoted
        && ((entry.prefs[COMPANION_PROFILE_KEY]?.revision ?? 0) > restored.preference
          || (entry.stored?.[COMPANION_PROFILE_KEY]?.revision ?? 0) > restored.store)) {
        state.update(bot.botId, bot.actorId, next => { delete next.profileCorrection; });
      }
    }
  }, input.uploadIntervalMs ?? 60_000, 15_000);
  const mirrors = loop(async only => {
    const initialRoster = input.actorsState?.();
    if (initialRoster && !initialRoster.valid) return;
    const startRosterEpoch = initialRoster?.epoch;
    const assertMirrorActor = (botId: string, actorId: string) => () => {
      const roster = input.actorsState?.();
      if (roster && (!roster.valid || (startRosterEpoch !== undefined && roster.epoch !== startRosterEpoch))) {
        throw new Error('NOT_HOME');
      }
      assertCurrentActor(botId, actorId)();
    };
    for (const bot of pick(only)) {
      if (!live()) return;
      try {
        assertMirrorActor(bot.botId, bot.actorId)();
        input.backgroundMirror?.check();
        if (state.bot(bot.botId)?.pendingRebuild && input.host.materializer) {
          const sessionId = await input.host.canonicalSession(bot.botId);
          assertMirrorActor(bot.botId, bot.actorId)();
          if (sessionId) await rebuildPending({
            state, host: input.host.materializer, botId: bot.botId, actorId: bot.actorId, sessionId,
            fence: { assertCurrent: assertMirrorActor(bot.botId, bot.actorId), signal: fence.signal },
          });
        }
        await backgroundMirror.syncBot(bot.botId, bot.actorId, bot.name, { assertActor: assertMirrorActor(bot.botId, bot.actorId) });
      } catch (error) {
        if (input.backgroundIdentity?.isDeferred(error)) return;
        input.log?.warn('Companion conversation mirror will retry', { actorId: bot.actorId, code: errorCode(error) });
      }
    }
  }, input.mirrorIntervalMs ?? 15_000, 2_000);
  const unsubscribe = input.host.onLocalChange?.(botId => { mirrors.kick(botId); uploads.kick(botId); });

  /** Profile snapshots of companion actors (to find the copies of Cindy), read at most every few minutes. */
  const profiles = new Map<string, { at: number; value: unknown }>();
  const profileOf = async (actorId: string) => {
    const cached = profiles.get(actorId);
    if (cached && Date.now() - cached.at < PROFILE_CACHE_MS) return cached.value;
    const value = await readProfileSnapshot(input.api, actorId, store);
    profiles.set(actorId, { at: Date.now(), value });
    return value;
  };

  /** Merge here (this computer runs the kept copy). */
  async function mergeHere(keepBotId: string, fromBotIds: string[]): Promise<CompanionMergeResult> {
    // A paused copy (kept or merged) is not synced: say so instead of failing part way.
    if (input.paused?.(keepBotId)) return { ok: false, code: 'PAUSED' };
    const keep = pick(null).find(bot => bot.botId === keepBotId);
    const keepActor = actorOf(keepBotId);
    const materializer = input.host.materializer;
    if (!keep || !keepActor || !materializer) return { ok: false, code: 'FAILED' };
    const copies = await runtime.cindyCopies();
    const from = fromBotIds.flatMap(botId => {
      const actor = actorOf(botId);
      return actor && botId !== keepBotId && copies.some(copy => copy.botId === botId) ? [actor] : [];
    });
    if (!from.length || !copies.some(copy => copy.botId === keepBotId)) return { ok: false, code: 'FAILED' };
    const roomOf = (actor: { id: string; externalId: string; name: string }) => mirror.ensureRoom(actor.externalId, actor.id, actor.name);
    // The merge reads the cloud: each copy's own computer first sends what it has not sent yet
    // (conversation backlog, a memory just edited). A busy copy waits; a failed sync stops the merge.
    for (const actor of from) {
      const synced = await syncCopy(actor);
      if (!synced.ok) return synced as CompanionMergeResult;
    }
    const devices = await input.host.listDevices?.().catch(() => []) ?? [];
    const labelled = from.map(actor => ({ ...actor, label: devices.find(device => device.deviceId === actor.homeDeviceId)?.name?.trim() || '' }));
    try {
      const summary = await mergeCompanionsInto({ api: input.api, store, host: materializer, keep: keepActor, from: labelled, humanActorId: input.humanActorId,
        roomOf, fence, ...(input.media ? { media: input.media } : {}), ...(input.log ? { log: input.log } : {}),
        beforeRetire: async () => {
          for (const actor of from) {
            const synced = await syncCopy(actor);
            if (!synced.ok) throw Object.assign(new Error(synced.code), { companionResult: synced });
          }
        },
        importHistory: async () => {
          // Without its task here the merged conversation would never reach the kept Cindy: fail,
          // so the copies stay active and the merge can run again.
          const sessionId = await input.host.canonicalSession(keepBotId);
          if (!sessionId) throw new Error('COMPANION_TASK_UNAVAILABLE');
          const inserted = await importCloudHistory({ api: input.api, host: materializer, sessionId, botActorId: keepActor.id,
            roomId: await roomOf(keepActor), fence, ...(input.media ? { download: input.media.download } : {}), ...(input.log ? { log: input.log } : {}) });
          // The merged conversation becomes the companion's context at its next idle point.
          if (inserted > 0) state.update(keepBotId, keepActor.id, entry => { entry.pendingRebuild = true; });
        } });
      for (const actor of from) actor.disabled = true;
      input.log?.info?.('Copies of Cindy merged', { actorId: keepActor.id, merged: summary.merged, messages: summary.messages });
      await refreshForeground?.().catch(() => undefined);
      publish(); mirrors.kick(keepBotId); uploads.kick(keepBotId);
      return { ok: true, ...summary };
    } catch (error) {
      input.log?.warn('Merging copies of Cindy will need another try', { code: errorCode(error) });
      await refreshForeground?.().catch(() => undefined);
      publish();
      // A copy that got busy (or could not send) right before retiring: say why, as before the merge.
      const settled = (error as { companionResult?: CompanionCloudActionResult } | null)?.companionResult;
      return (settled ?? actionFailure(error)) as CompanionMergeResult;
    }
  }

  /** The last whole read of each room for the cloud conversation view. */
  const transcripts = new Map<string, { at: number; messages: CompanionTranscriptMessage[] }>();

  // One materialize per companion at a time; take-over and automatic runs share it.
  const materializing = new Map<string, Promise<CompanionMaterializeResult>>();
  const autoRetryAt = new Map<string, number>();
  const autoPending = new Set<string>();
  const missingModelActors = new Map<string, string>();
  const identityConflicts = new Map<string, { actorId: string; conflictingBotId: string }>();
  const profileFailures = new Map<string, { actorId: string; failure: BotProfileSourceFailure }>();
  const repairDrafts = new Map<string, { token: string; actorId: string; home: string | null; version: string }>();
  const repairing = new Map<string, { token: symbol; actorId: string }>();
  function recordProfileFailure(actor: CompanionRuntimeActor, actorId: string, error: unknown): boolean {
    if (!(error instanceof BotProfileSourceTooLong)) return false;
    if (!live() || actorOf(actor.externalId)?.id !== actorId || actor.homeDeviceId !== input.selfDeviceId || !state.isDemoted(actor.externalId)) return true;
    const previous = profileFailures.get(actor.externalId);
    profileFailures.set(actor.externalId, { actorId, failure: error.failure });
    if (previous?.actorId !== actorId || previous.failure.field !== error.failure.field) {
      input.log?.warn('Companion take-over waiting for corrected profile', { actorId, code: error.code, ...error.failure });
      publish();
    }
    return true;
  }
  async function checkProfileSources(actor: CompanionRuntimeActor, correction?: ProfileCorrection) {
    const actorId = actor.id;
    const profile = await readCompanionRestoreValue(input.api, store, actorId, COMPANION_PROFILE_KEY);
    fence.assertCurrent();
    if (actorOf(actor.externalId)?.id !== actorId) throw new Error('COMPANION_CHANGED');
    if (!profile || !isCompanionProfileSnapshot(profile.value)) throw new Error('PROFILE_SNAPSHOT_MISSING');
    return correctedProfile(profile, correction);
  }
  /** An owned home already holds the current files, even while paused. Replaying cloud data would erase local edits. */
  async function repairOwnProfile(actor: CompanionRuntimeActor, correction: ProfileCorrection & { actorId: string; home: string | null }) {
    const botId = actor.externalId;
    const startRosterEpoch = input.actorsState?.().epoch;
    const repairFence: CompanionWriteFence = { ...fence, assertCurrent: () => {
      fence.assertCurrent();
      const roster = input.actorsState?.();
      if (roster && (!roster.valid || (startRosterEpoch !== undefined && roster.epoch !== startRosterEpoch))) {
        throw new CompanionProfileRepairError('changed');
      }
      const current = actorOf(botId);
      if (current?.id !== correction.actorId || current.homeDeviceId !== correction.home
        || current.homeDeviceId !== input.selfDeviceId || state.isDemoted(botId) || installOwner(botId) !== 'mine') {
        throw new CompanionProfileRepairError('changed');
      }
    } };
    repairFence.assertCurrent();
    const row = await readCompanionRestoreValue(input.api, store, actor.id, COMPANION_PROFILE_KEY);
    repairFence.assertCurrent();
    if (!row) throw new CompanionProfileRepairError('changed');
    correctedProfile(row, correction);
    if (!input.host.repairProfileSources || !input.host.materializer?.backupProfileSource) throw new CompanionProfileRepairError('backup');
    // Confirm, never take ownership from a different installation during this in-place edit.
    await claimInstall(actor, 'check', input.api, repairFence.assertCurrent);
    repairFence.assertCurrent();
    await input.api(`/actors/${actor.id}`, 'PATCH', { homeDeviceId: input.selfDeviceId, expectedHomeDeviceId: correction.home });
    repairFence.assertCurrent();
    try { await input.host.materializer.backupProfileSource(botId, row.value, repairFence); }
    catch { repairFence.assertCurrent(); throw new CompanionProfileRepairError('backup'); }
    await input.host.repairProfileSources(botId, profileRepairFields(row), correction.values, repairFence);
    repairFence.assertCurrent();
    profileFailures.delete(botId);
    publish(); mirrors.kick(botId); uploads.kick(botId);
    return { ok: true } as const;
  }
  let actorRosterFlight: Promise<CompanionRuntimeActor[]> | undefined;
  let queuedActorRoster: Promise<CompanionRuntimeActor[]> | undefined;
  function readMaterializeActors(): Promise<CompanionRuntimeActor[]> {
    if (queuedActorRoster) return queuedActorRoster;
    // Join callers until this read starts. A home confirmed during an in-flight
    // read needs its successor, never that older snapshot. Only one read runs.
    const read: Promise<CompanionRuntimeActor[]> = (actorRosterFlight ?? Promise.resolve()).then(() => {
      if (queuedActorRoster === read) queuedActorRoster = undefined;
      fence.assertCurrent();
      return input.api<CompanionRuntimeActor[]>('/actors');
    });
    queuedActorRoster = read;
    actorRosterFlight = read;
    const clear = () => {
      if (actorRosterFlight === read) actorRosterFlight = undefined;
      if (queuedActorRoster === read) queuedActorRoster = undefined;
    };
    // A failed read also rejects its queued batch; retry stays with the caller.
    void read.then(clear, clear);
    return read;
  }

  function materialize(
    actor: CompanionRuntimeActor,
    correction?: ProfileCorrection,
    options?: { allowMissingProfile?: boolean; resilient?: boolean },
  ): Promise<CompanionMaterializeResult> {
    const materializer = input.host.materializer;
    if (!materializer) return Promise.reject(new Error('MATERIALIZE_UNAVAILABLE'));
    const botId = actor.externalId;
    const actorId = actor.id;
    const pending = materializing.get(botId);
    if (pending && !options?.resilient && !options?.allowMissingProfile) return pending;
    const startRosterEpoch = input.actorsState?.().epoch;
    const run = (async () => {
      if (pending) {
        try { return await pending; } catch { /* explicit resilient retry proceeds below */ }
      }
      // Home CAS confirms ownership, but does not refresh the cached avatar. Read the
      // current actor before restoring; once materialized, reconcile will not replay it.
      const materializeFence: CompanionWriteFence = {
        assertCurrent: () => {
          fence.assertCurrent();
          const roster = input.actorsState?.();
          if (roster && (!roster.valid || (startRosterEpoch !== undefined && roster.epoch !== startRosterEpoch))) {
            throw new Error('COMPANION_CHANGED');
          }
          const current = input.actors ? actorOf(botId) : undefined;
          const entry = state.bot(botId);
          if ((input.actors && (!current || current.disabled || current.id !== actorId || current.homeDeviceId !== input.selfDeviceId))
            || (entry && entry.actorId !== actorId)) {
            throw new Error('COMPANION_CHANGED');
          }
        },
        signal: fence.signal,
      };
      materializeFence.assertCurrent();
      const actors = await readMaterializeActors();
      materializeFence.assertCurrent();
      const current = actorOf(botId);
      const fresh = actors.find(value => value.id === actorId && value.externalId === botId && value.kind === 'bot' && !value.disabled);
      if (current?.id !== actorId || current.homeDeviceId !== input.selfDeviceId
        || !fresh || fresh.homeDeviceId !== input.selfDeviceId) throw new Error('COMPANION_CHANGED');
      return materializeCompanion({ api: input.api, store, state, log: input.log, fence: materializeFence, correction,
        ...(options?.allowMissingProfile ? { allowMissingProfile: true } : {}),
        ...(options?.resilient ? { resilient: true } : {}),
        onDemoted: publish, host: {
        ...materializer, latestRows: input.host.latestRows,
        ...(correction && materializer.backupProfileSource ? { backupProfileSource: async (id: string, value: unknown, writeFence: CompanionWriteFence) => {
          const pending = state.bot(id)?.profileCorrection;
          if (pending?.version === correction.version && pending.backedUp) return;
          await materializer.backupProfileSource!(id, value, writeFence);
          writeFence.assertCurrent();
          state.update(id, actorId, entry => { if (entry.profileCorrection?.version === correction.version) entry.profileCorrection.backedUp = true; });
        } } : {}),
      },
        ...(input.media ? { download: input.media.download } : {}),
        actor: { id: actorId, externalId: botId, name: actor.name, avatar: fresh.avatar ?? null },
        roomId: () => mirror.ensureRoom(botId, actorId, actor.name, materializeFence.assertCurrent) });
    })()
      .then(result => {
        const roster = input.actorsState?.();
        const rosterCurrent = !roster || (roster.valid && (startRosterEpoch === undefined || roster.epoch === startRosterEpoch));
        if (correction && rosterCurrent && stillActorFor(botId, actorId)) state.update(botId, actorId, entry => {
          if (entry.profileCorrection?.version === correction.version) {
            delete entry.profileCorrection.fromHomeDeviceId;
            entry.profileCorrection.restored = {
              preference: entry.prefs[COMPANION_PROFILE_KEY]?.revision ?? 0, store: entry.stored?.[COMPANION_PROFILE_KEY]?.revision ?? 0,
            };
          }
        });
        // Arrived (taken over, pulled down or no longer demoted): a teammate still on V1 here
        // becomes a project now, not only at the next start. Never holds up the arrival.
        if (rosterCurrent && stillActorFor(botId, actorId) && input.host.upgradeArrived) {
          void input.host.upgradeArrived(botId).catch(error => {
            input.log?.warn('Teammate upgrade after arrival will retry', { actorId: actorId, code: errorCode(error) });
          });
        }
        return result;
      })
      .finally(() => { if (materializing.get(botId) === run) materializing.delete(botId); });
    materializing.set(botId, run);
    return run;
  }

  /**
   * Record that this installation runs the companion. `check` only claims an empty record;
   * `handed` (automatic take-over) also replaces another computer's record, never another
   * installation's claim on this computer; `takeover` (the user's explicit take-over) replaces any.
   */
  async function claimInstall(
    actor: CompanionRuntimeActor,
    mode: 'check' | 'handed' | 'takeover',
    api: CompanionApi,
    assertActor?: () => void,
  ): Promise<InstallOwner> {
    if (!installId) return 'mine';
    assertActor?.();
    const row = await readPreference(api, actor.id, COMPANION_INSTALL_KEY);
    assertActor?.();
    const record = row?.value && typeof row.value === 'object' ? row.value as { installationId?: unknown; deviceId?: unknown } : {};
    const current = record.installationId;
    let owner: InstallOwner = current === installId ? 'mine'
      : typeof record.deviceId === 'string' && record.deviceId !== input.selfDeviceId ? 'handed' : 'other';
    // A hand-over is completed by the take-over (which overwrites), never by this check.
    if ((owner === 'other' && (mode === 'takeover' || typeof current !== 'string')) || (owner === 'handed' && mode !== 'check')) {
      try {
        await api('/preferences', 'POST', { operationId: `cinstall:${actor.id}:${installId}:${row?.revision ?? 0}`,
          key: COMPANION_INSTALL_KEY, expectedRevision: row?.revision ?? 0,
          value: { installationId: installId, ...(input.selfDeviceId ? { deviceId: input.selfDeviceId } : {}) } },
          actor.id, assertActor ? { assertCurrent: assertActor } : undefined);
        owner = 'mine';
      } catch (error) {
        // Another installation on this device claimed it first.
        if (!chatRejection(error, 409, 'REVISION_CONFLICT')) throw error;
      }
    }
    assertActor?.();
    installs.set(actor.externalId, { actorId: actor.id, owner, checkedAt: Date.now() });
    return owner;
  }

  function checkInstall(actor: CompanionRuntimeActor) {
    if (!installId) return;
    const initialRoster = input.actorsState?.();
    if (initialRoster && !initialRoster.valid) return;
    const startRosterEpoch = initialRoster?.epoch;
    const knownRaw = installs.get(actor.externalId);
    const known = knownRaw?.actorId === actor.id ? knownRaw : undefined;
    if (known && Date.now() - known.checkedAt < INSTALL_RECHECK_MS) return;
    const checking = { actorId: actor.id, owner: known?.owner ?? 'pending' as const, checkedAt: Date.now() };
    installs.set(actor.externalId, checking);
    const assertInstallActor = () => {
      const roster = input.actorsState?.();
      if (roster && (!roster.valid || (startRosterEpoch !== undefined && roster.epoch !== startRosterEpoch))) {
        throw new Error('NOT_HOME');
      }
      if (!stillActorFor(actor.externalId, actor.id)
        || (input.actors && actorOf(actor.externalId)?.homeDeviceId !== input.selfDeviceId)) {
        throw new Error('NOT_HOME');
      }
    };
    void claimInstall(actor, 'check', backgroundIdentityApi, assertInstallActor).then(owner => {
      try { assertInstallActor(); } catch { return; }
      // Handed here before this computer ever saw the move: take the existing copy over.
      if (owner === 'handed' && input.host.materializer) scheduleAuto(actor);
      if (owner !== known?.owner) {
        publish();
        const needsInitialProfile = owner === 'mine' && input.initialKick !== false
          && !state.bot(actor.externalId)?.prefs[COMPANION_PROFILE_KEY]
          && !state.bot(actor.externalId)?.stored?.[COMPANION_PROFILE_KEY];
        uploads.kick(actor.externalId, needsInitialProfile ? 0 : undefined);
        mirrors.kick(actor.externalId);
      }
    }, error => {
      const deferred = input.backgroundIdentity?.isDeferred(error) === true;
      if (installs.get(actor.externalId) === checking) {
        // An unsent check cannot revoke a previous confirmation or refresh its
        // age. Leave it due for the next reconcile; never confirm an unknown install.
        if (deferred && known) installs.set(actor.externalId, known);
        else installs.delete(actor.externalId);
      }
      if (deferred || (error instanceof Error && error.message === 'NOT_HOME')) return;
      input.log?.warn('Companion installation check will retry', { actorId: actor.id, code: errorCode(error) });
    });
  }

  /** Hide and stop the local copy now (materialize lifts it once the take-over completes). */
  function demoteNow(actor: CompanionRuntimeActor) {
    if (state.bot(actor.externalId)?.actorId === actor.id && state.isDemoted(actor.externalId)) return;
    state.update(actor.externalId, actor.id, entry => { entry.demoted = true; });
    publish();
  }

  function scheduleAuto(actor: CompanionRuntimeActor) {
    const botId = actor.externalId;
    const actorId = actor.id;
    const repairingEntry = repairing.get(botId);
    if ((repairingEntry && repairingEntry.actorId === actorId) || autoPending.has(botId) || materializing.has(botId) || Date.now() < (autoRetryAt.get(botId) ?? 0)) return;
    const startRosterEpoch = input.actorsState?.().epoch;
    let retryAfterInvalidation = false;
    const assertAutoActor = () => {
      const roster = input.actorsState?.();
      if (roster && (!roster.valid || (startRosterEpoch !== undefined && roster.epoch !== startRosterEpoch))) {
        throw new Error('COMPANION_CHANGED');
      }
      if (!stillActorFor(botId, actorId) || (input.actors && actorOf(botId)?.homeDeviceId !== input.selfDeviceId)) {
        throw new Error('NOT_HOME');
      }
    };
    try { assertAutoActor(); } catch { return; }
    autoPending.add(botId);
    autoRetryAt.set(botId, Date.now() + AUTO_RETRY_MS);
    // Hidden first, through the home confirmation and the claim: the stale copy must not run or sync
    // meanwhile. The take-over lifts it once complete; a failure keeps it hidden and retries.
    demoteNow(actor);
    // Confirm the home with the server before un-demoting: a stale actor cache must not
    // resurrect a copy whose companion has already moved on.
    void (async () => {
      // A different Cindy cannot be fixed by fetching its files or claiming it again. Only
      // recheck the local singleton until it clears; an explicit take-over reads fresh cloud
      // identity, and a replacement actor must never inherit the old actor's blocked state.
      if (identityConflicts.get(botId)?.actorId === actor.id) {
        await assertCompanionIdentity(input.host.materializer!, botId, 'cindy', fence);
        assertAutoActor();
      }
      identityConflicts.delete(botId);
      // The existing retry cadence reads only the profile until it is valid. Do not
      // reclaim the home/installation or replay all files for unchanged bad text.
      const entry = state.bot(botId);
      let correction = entry?.actorId === actorId && entry.profileCorrection && entry.profileCorrection.homeDeviceId === input.selfDeviceId
        && !entry.profileCorrection.restored ? entry.profileCorrection : undefined;
      if (correction) {
        try { await checkProfileSources(actor, correction); }
        catch (error) {
          if (!(error instanceof CompanionProfileRepairError) || error.reason !== 'changed') throw error;
          assertAutoActor();
          state.update(botId, actorId, next => { delete next.profileCorrection; });
          correction = undefined;
          await checkProfileSources(actor);
        }
      } else if (profileFailures.get(botId)?.actorId === actorId) await checkProfileSources(actor);
      fence.assertCurrent();
      assertAutoActor();
      await backgroundIdentityApi(`/actors/${actor.id}`, 'PATCH', { homeDeviceId: input.selfDeviceId, expectedHomeDeviceId: input.selfDeviceId }, undefined, { assertCurrent: assertAutoActor });
      assertAutoActor();
      // Automatic: never take the companion from the other installation on this computer.
      if (await claimInstall(actor, 'handed', backgroundIdentityApi, assertAutoActor) !== 'mine') throw new Error('INSTALL_CLAIM_LOST');
      assertAutoActor();
      return materialize(actor, correction);
    })().then(result => {
      const roster = input.actorsState?.();
      if ((roster && (!roster.valid || (startRosterEpoch !== undefined && roster.epoch !== startRosterEpoch)))
        || !stillActorFor(botId, actorId)) return;
      autoRetryAt.delete(botId);
      missingModelActors.delete(botId);
      profileFailures.delete(botId);
      input.log?.info?.('Companion moved to this computer', { actorId: actor.id, created: result.created, inserted: result.inserted, rebuild: result.rebuild });
      publish(); mirrors.kick(botId); uploads.kick(botId);
    }, error => {
      const code = errorCode(error);
      const roster = input.actorsState?.();
      const invalidated = roster !== undefined && (!roster.valid || (startRosterEpoch !== undefined && roster.epoch !== startRosterEpoch));
      if (invalidated && (code === 'COMPANION_CHANGED' || code === 'NOT_HOME')) {
        autoRetryAt.delete(botId);
        // If a fresh roster already landed while this cancelled pass was unwinding, retry it right after cleanup.
        if (live() && roster.valid && startRosterEpoch !== undefined && roster.epoch !== startRosterEpoch) {
          retryAfterInvalidation = true;
        }
        return;
      }
      autoRetryAt.set(botId, Date.now() + AUTO_RETRY_MS);
      const current = actorOf(botId);
      if (live() && current?.id === actorId && current.homeDeviceId === input.selfDeviceId) {
        if (isMissingBotModelError(error) && state.isDemoted(botId) && installOwner(botId) === 'mine') {
          if (missingModelActors.get(botId) !== actorId) {
            profileFailures.delete(botId);
            missingModelActors.set(botId, actorId);
            input.log?.warn('Companion take-over waiting for a local model', { actorId });
            publish();
          }
          return;
        }
        if (missingModelActors.delete(botId)) publish();
      }
      if (recordProfileFailure(actor, actorId, error)) return;
      if (error instanceof CompanionIdentityConflict && stillActorFor(botId, actorId)) {
        const previous = identityConflicts.get(botId);
        identityConflicts.set(botId, { actorId: actor.id, conflictingBotId: error.conflictingBotId });
        if (previous?.actorId !== actor.id || previous.conflictingBotId !== error.conflictingBotId) {
          input.log?.warn('Companion take-over blocked by a different local Cindy; merge or move the identities explicitly', {
            actorId: actor.id, botId, conflictingBotId: error.conflictingBotId, code: errorCode(error),
          });
        }
        return;
      }
      if (chatRejection(error, 409, 'HOME_DEVICE_CONFLICT')) { void input.refresh?.().catch(() => undefined); return; }
      input.log?.warn('Companion take-over will retry', { actorId: actor.id, code: errorCode(error) });
    }).finally(() => {
      autoPending.delete(botId);
      if (!retryAfterInvalidation || !live()) return;
      const nextActor = actorOf(botId);
      if (nextActor && !nextActor.disabled && nextActor.homeDeviceId === input.selfDeviceId && !input.paused?.(botId)
        && state.isDemoted(botId)) {
        scheduleAuto(nextActor);
      }
    });
  }

  /** Retire only from the installation that may run it: another Cindy on this computer may own it. */
  async function retireOwned(actor: CompanionRuntimeActor, mode: 'foreground' | 'background') {
    const api = mode === 'background' ? backgroundIdentityApi : input.api;
    const assertRetireSlot = () => {
      const liveActor = input.actors ? actorOf(actor.externalId) : undefined;
      if (!ownsStateSlot(actor.externalId, actor.id) || (liveActor && liveActor.id !== actor.id)) {
        throw new Error('NOT_HOME');
      }
    };
    let owner = installOwner(actor.externalId);
    // Not confirmed yet (pending, failed, or just handed here): claim it the way the automatic
    // take-over does, so only one installation on this computer can win; a failure retries later.
    if (owner !== 'mine' && owner !== 'other') owner = await claimInstall(actor, 'handed', api, assertRetireSlot);
    if (owner !== 'mine') {
      if (live() && state.bot(actor.externalId)?.actorId === actor.id) {
        state.update(actor.externalId, actor.id, entry => { delete entry.retirePending; });
      }
      return;
    }
    await retireActor(actor, mode);
  }

  async function retireActor(actor: CompanionRuntimeActor, mode: 'foreground' | 'background', demoteLocal = false) {
    const api = mode === 'background' ? backgroundIdentityApi : input.api;
    const assertRetireSlot = () => {
      const liveActor = input.actors ? actorOf(actor.externalId) : undefined;
      if (!ownsStateSlot(actor.externalId, actor.id) || (liveActor && liveActor.id !== actor.id)) {
        throw new Error('NOT_HOME');
      }
    };
    const key = companionDeletionKey(actor.id);
    // Write the owner-scoped intent before the home CAS. It is safe to repeat the
    // same operation after a lost response. An intent alone never authorizes cleanup.
    await api('/preferences', 'POST', { operationId: key, key, expectedRevision: 0, value: actor.id }, undefined, { assertCurrent: assertRetireSlot }).catch(async error => {
      if (!chatRejection(error, 409, 'REVISION_CONFLICT') || !await hasCompanionDeletionMarker(api, actor.id)) throw error;
    });
    fence.assertCurrent();
    assertRetireSlot();
    // Compare-and-set on the home: if another computer took the companion over meanwhile, this
    // was only a copy. Clear the home in the same write that disables the actor so a later
    // merge (which leaves the home intact) cannot complete an abandoned deletion intent.
    try {
      await api(`/actors/${actor.id}`, 'PATCH', { disabled: true, homeDeviceId: null, expectedHomeDeviceId: input.selfDeviceId }, undefined, { assertCurrent: assertRetireSlot });
    } catch (error) {
      const conflict = chatRejection(error, 409, 'HOME_DEVICE_CONFLICT');
      if (!conflict) throw error;
      actor.homeDeviceId = typeof conflict.homeDeviceId === 'string' ? conflict.homeDeviceId : null;
      if (live() && state.bot(actor.externalId)?.actorId === actor.id) {
        state.update(actor.externalId, actor.id, entry => { delete entry.retirePending; });
      }
      void (mode === 'background' ? input.refresh : refreshForeground)?.().catch(() => undefined);
      publish();
      return false;
    }
    actor.disabled = true;
    actor.homeDeviceId = null;
    if (ownsStateSlot(actor.externalId, actor.id)) {
      state.update(actor.externalId, actor.id, entry => {
        delete entry.retirePending;
        if (demoteLocal) entry.demoted = true;
      });
    }
    publish();
    return true;
  }

  class MissingRunnableCopy extends Error {}

  async function flush(
    botId: string,
    options: {
      preferencesOnly?: boolean;
      validateValues?: (values: CompanionPreferenceValue[]) => void;
      expectedActorId?: string;
      assertActor?: () => void;
    } = {},
  ) {
    options.assertActor?.();
    const bot = pick(null).find(candidate => candidate.botId === botId
      && (!options.expectedActorId || candidate.actorId === options.expectedActorId));
    if (!bot) throw new MissingRunnableCopy('NOT_HOME');
    // Reject a known-incompatible target before cloud I/O. The upload checks again for edits during the drain.
    const skillValues = await input.host.readValues(botId, 'skills');
    options.assertActor?.();
    options.validateValues?.(skillValues);
    // The whole conversation backlog first: the old copy stops mirroring once demoted, and a long
    // drain must not leave edits made meanwhile behind.
    await mirror.syncBot(bot.botId, bot.actorId, bot.name, {
      drain: true,
      ...(options.assertActor ? { assertActor: options.assertActor } : {}),
    });
    options.assertActor?.();
    // The actor's name and avatar too (once demoted, this copy may no longer publish them). Before
    // the values: an avatar upload takes a while, and an edit made meanwhile must still go up.
    await (options.assertActor
      ? input.syncProfile?.(bot.botId, { expectedActorId: bot.actorId, assertActor: options.assertActor })
      : input.syncProfile?.(bot.botId));
    options.assertActor?.();
    // Every portable value must reach the server: a skipped one would be lost by the move. Repeat
    // until a pass writes nothing, so the move starts from what is on disk right now; that last pass
    // is the last await before the busy check and the move.
    for (let pass = 0; ; pass += 1) {
      options.assertActor?.();
      if (await uploader.syncBot(bot.botId, bot.actorId, Number.POSITIVE_INFINITY, { requireAll: true, ...options }) === 0) break;
      options.assertActor?.();
      if (pass >= 2) throw new Error('COMPANION_STILL_CHANGING');
    }
  }

  /** A sync that must be complete (a hand-over, a merge) did not finish: why, as an action result. */
  function syncFailure(error: unknown): CompanionCloudActionResult {
    const code = errorCode(error);
    return ['NOT_HOME', COMPANION_VALUE_TOO_LARGE, COMPANION_READ_INCOMPLETE, 'COMPANION_STILL_CHANGING', 'INVALID_AVATAR', 'AVATAR_UPLOAD_FAILED'].includes(code)
      ? { ok: false, code: 'FAILED' } : actionFailure(error, 'OFFLINE');
  }

  /** Everything of a companion homed here reaches the server, without moving it. */
  async function flushOwn(botId: string, options: { preferencesOnly?: boolean } = {}): Promise<CompanionCloudActionResult> {
    const actor = actorOf(botId);
    if (!input.selfDeviceId || !actor || actor.homeDeviceId !== input.selfDeviceId) return { ok: false, code: 'HOME_CONFLICT' };
    if (input.paused?.(botId)) return { ok: false, code: 'PAUSED' };
    if (await input.host.isBotBusy?.(botId)) return { ok: false, code: 'BUSY' };
    try {
      await flush(botId, { ...options, expectedActorId: actor.id, assertActor: assertCurrentActor(botId, actor.id) });
      // A turn that started during the flush keeps producing: not settled yet (as before a hand-over).
      if (await input.host.isBotBusy?.(botId)) return { ok: false, code: 'BUSY' };
      return { ok: true };
    }
    catch (error) {
      input.log?.warn('Companion sync before a merge did not finish', { code: errorCode(error) });
      return syncFailure(error);
    }
  }

  /**
   * A copy about to be merged: its home sends what it has not sent yet. A home that cannot be
   * reached (or predates the request) keeps the rest on that computer; the cloud has what it last sent.
   */
  async function syncCopy(actor: CompanionRuntimeActor): Promise<CompanionCloudActionResult> {
    const home = actor.homeDeviceId;
    if (!home) return { ok: true };
    if (home === input.selfDeviceId) {
      const botId = actor.externalId;
      const known = state.bot(botId);
      // A failed first restore (e.g. the local Cindy singleton) has nothing to flush.
      // This exception is merge-only: never upload empty values or claim an installation.
      if (known?.actorId === actor.id && known.demoted && !known.mirror && !known.prefsSeeded
        && !known.backfill && !known.storeSeeded && !Object.keys(known.prefs).length && !Object.keys(known.stored ?? {}).length
        && installOwner(botId) === 'mine' && !pick(null).some(bot => bot.botId === botId)) {
        if (input.paused?.(botId)) return { ok: false, code: 'PAUSED' };
        if (materializing.has(botId) || await input.host.isBotBusy?.(botId)) return { ok: false, code: 'BUSY' };
        try {
          const hasData = await input.host.hasLocalData?.(botId);
          fence.assertCurrent();
          if (materializing.has(botId)) return { ok: false, code: 'BUSY' };
          if (actor.homeDeviceId !== input.selfDeviceId || installOwner(botId) !== 'mine') return { ok: false, code: 'HOME_CONFLICT' };
          if (hasData === false) return { ok: true };
        } catch { /* Unknown local state is not proof that the cloud is complete. */ }
        return { ok: false, code: 'FAILED' };
      }
      return flushOwn(botId);
    }
    const link = input.host.homeLink;
    if (!link?.flush) return { ok: true };
    const version = await link.version(home).catch(() => 0);
    if (version < COMPANION_CLOUD_REMOTE_HAND_OVER_VERSION) return { ok: true };
    try { return await link.flush(home, actor.externalId); }
    catch (error) { return actionFailure(error, 'OFFLINE'); }
  }

  /** True once the companion has no running or queued turn; `wait` / `stop` give it time to get there. */
  async function settleBusy(
    botId: string,
    whenBusy: CompanionSwitchOptions['whenBusy'],
    isExpectedActor?: () => boolean,
  ): Promise<'ready' | 'busy' | 'changed'> {
    const busy = async () => !!(await input.host.isBotBusy?.(botId));
    if (isExpectedActor && !isExpectedActor()) return 'changed';
    const initiallyBusy = await busy();
    if (isExpectedActor && !isExpectedActor()) return 'changed';
    if (!initiallyBusy) return 'ready';
    if (!whenBusy) return 'busy';
    if (whenBusy === 'stop') {
      if (isExpectedActor && !isExpectedActor()) return 'changed';
      const stopCall = isExpectedActor
        ? input.host.stopBotTurns?.(botId, isExpectedActor)
        : input.host.stopBotTurns?.(botId);
      await stopCall?.catch(error => {
        input.log?.warn('Companion turns could not be stopped before a move', { code: errorCode(error) });
      });
      if (isExpectedActor && !isExpectedActor()) return 'changed';
    }
    const deadline = Date.now() + (whenBusy === 'stop' ? COMPANION_STOP_SETTLE_MS : COMPANION_BUSY_WAIT_MS);
    while (Date.now() < deadline) {
      await new Promise(resolve => setTimeout(resolve, BUSY_POLL_MS));
      if (!live()) return 'busy';
      if (isExpectedActor && !isExpectedActor()) return 'changed';
      const stillBusy = await busy();
      if (isExpectedActor && !isExpectedActor()) return 'changed';
      if (!stillBusy) return 'ready';
    }
    return isExpectedActor && !isExpectedActor() ? 'changed' : 'busy';
  }

  // Legacy hosts assume v4 when the probe is absent or succeeds, and 0 when it fails.
  async function targetVersion(deviceId: string): Promise<number> {
    if (input.host.receiveCompanionVersion) return input.host.receiveCompanionVersion(deviceId).catch(() => 0);
    if (input.host.homeLink) return (input.host.homeLink.receiveVersion ?? input.host.homeLink.version)(deviceId).catch(() => 0);
    const probe = input.host.probeCompanionCloud;
    if (!probe) return COMPANION_CLOUD_TEAMMATE_PROJECT_VERSION;
    return (await probe(deviceId).catch(() => false)) ? COMPANION_CLOUD_TEAMMATE_PROJECT_VERSION : 0;
  }

  /** The home check of a decision; overlapping checks of one home and mode share the call in flight. */
  const homeStatus = coalesceHomeStatus((deviceId, mode) => input.host.homeLink!.homeStatus(deviceId, mode));

  /**
   * One home decision for a move (cloud-companions.md §3.1), in three states: the home can hand over
   * (`remote`, or `unavailable` when too old to be asked), it is explicitly gone (`no-home`, a fresh
   * directory row saying offline, or the home's own refusal), or it is `unconfirmed` (anything else:
   * a directory that failed, is stale or partial, a probe without an explicit answer). Every read that
   * could not confirm stays unconfirmed; nothing here falls back to a default that reads as «offline».
   */
  async function decideHome(botId: string, forcedHome?: string, includeProjectNotice = true): Promise<HomeDecision> {
    const self = input.selfDeviceId;
    const actor = actorOf(botId);
    const home = actor?.homeDeviceId ?? null;
    // Only a force the owner confirmed for this very home shortens the check; anything else asks in full.
    const probeMode: CompanionHomeProbeMode = forcedHome !== undefined && forcedHome === home ? 'brief' : 'full';
    if (!self || !live()) return { basis: { kind: 'unavailable' }, choices: { homeDeviceId: home, mode: 'unavailable', reason: 'NOT_ENABLED', targets: [] } };
    if (!actor) return { basis: { kind: 'unavailable' }, choices: { homeDeviceId: null, mode: 'unavailable', reason: 'NOT_FOUND', targets: [] } };
    // Read failure is kept (null), not turned into an empty directory: an empty one would read as «home not listed».
    const directory = input.host.readDeviceDirectory ? await input.host.readDeviceDirectory().catch(() => null) : null;
    const devices = directory?.devices ?? [];
    const homeRow = home ? devices.find(device => device.deviceId === home) : undefined;
    const homeName = homeRow?.name || '';
    const noticeBotId = includeProjectNotice ? botId : undefined;
    if (home === self) return { basis: { kind: 'local' }, choices: { homeDeviceId: home, homeName, mode: 'local', targets: await runtime.transferTargets(noticeBotId) } };
    const selfDevice = devices.find(device => device.deviceId === self);
    const here: CompanionTransferTarget = { deviceId: self, name: selfDevice?.name ?? '', online: true, isSelf: true };
    const takeOver = (basis: HomeDecision['basis'], reason?: 'HOME_UNRESPONSIVE'): HomeDecision =>
      ({ basis, choices: { homeDeviceId: home, homeName, mode: 'takeOver', ...(reason ? { reason } : {}), targets: [here] } });
    if (!home) return takeOver({ kind: 'no-home' });
    // The directory confirms the home offline only with its own row in a complete, fresh read. A failed
    // read, a stale snapshot (it marks rows offline), a partial one (it keeps rows of an earlier complete
    // read, an old offline row included) or a missing row confirms nothing: the home is asked by its id.
    const fresh = freshDirectory(directory);
    if (fresh && homeRow?.online === false) return takeOver({ kind: 'offline', directory: fresh });
    const link = input.host.homeLink;
    const answer: CompanionHomeAnswer = link ? await homeStatus(home, probeMode).catch((): CompanionHomeAnswer => ({ kind: 'unconfirmed' }))
      : { kind: 'unconfirmed' };
    if (answer.kind === 'refused') return takeOver({ kind: 'refused', reply: answer });
    if (answer.kind === 'unconfirmed') return takeOver({ kind: 'unconfirmed' }, 'HOME_UNRESPONSIVE');
    if (answer.version < COMPANION_CLOUD_REMOTE_HAND_OVER_VERSION)
      return { basis: { kind: 'unavailable' }, choices: { homeDeviceId: home, homeName, mode: 'unavailable', reason: 'HOME_OUTDATED', targets: [] } };
    // The home's own view: it decides which computers can receive the companion (this one included).
    const targets = await link!.targets(home, noticeBotId);
    return { basis: { kind: 'remote', version: answer.version }, choices: { homeDeviceId: home, homeName, mode: 'remote',
      targets: targets.filter(target => target.deviceId !== home).map(target => target.deviceId === self
        ? { ...target, name: target.name || here.name, isSelf: true } : { ...target, isSelf: false }),
      // The home only lists computers that allow its control, so this one is missing for that reason.
      ...(selfDevice?.remoteControlEnabled === false && !targets.some(target => target.deviceId === self)
        ? { thisComputer: 'REMOTE_CONTROL_OFF' as const } : {}) } };
  }

  /**
   * The take-over of a move, only with an explicit basis or the owner's force (type-checked), bound
   * to the home the decision saw (null: none): a different current home is refused, and the final
   * write compares against it.
   */
  function takeOverDecided(botId: string, _basis: TakeOverBasis, decidedHome: string | null, options?: CompanionSwitchOptions) {
    return runtime.takeOver(botId, { ...(options?.allowMissingProfile ? { allowMissingProfile: true } : {}), expectedHomeDeviceId: decidedHome });
  }

  /** Active hand-overs by local botId -> original actorId so concurrent refreshes stay read-only for the target. */
  const handingOverActors = new Map<string, string>();
  /** Everything the new home needs reaches the server, then the home moves and this copy is demoted. */
  async function handOver(
    actor: CompanionRuntimeActor,
    targetDeviceId: string,
    targetVersion: number,
    profileCorrection?: ProfileCorrection,
  ): Promise<CompanionCloudActionResult> {
    const expectedRepairActorId = profileCorrection
      ? (typeof profileCorrection.actorId === 'string' && profileCorrection.actorId.trim()
        ? profileCorrection.actorId.trim()
        : null)
      : undefined;
    const repairActorMatches = () => {
      if (expectedRepairActorId === undefined) return true;
      if (expectedRepairActorId === null) return false;
      const current = actorOf(actor.externalId);
      const entry = state.bot(actor.externalId);
      return live() && !!current && !current.disabled && current.id === expectedRepairActorId
        && actor.id === expectedRepairActorId && current.homeDeviceId === input.selfDeviceId
        && (!entry || entry.actorId === expectedRepairActorId);
    };
    const assertFlushActor = expectedRepairActorId !== undefined
      ? () => { if (!repairActorMatches()) throw new CompanionProfileRepairError('changed'); }
      : assertCurrentActor(actor.externalId, actor.id);
    if (!repairActorMatches()) return { ok: false, code: 'FAILED', profileRepairError: 'changed' };
    handingOverActors.set(actor.externalId, actor.id);
    try {
      // A running turn would keep working here (tools, files, replies) after the target took over.
      const turnActive = async () => !!(await input.host.isBotBusy?.(actor.externalId));
      const activeBeforeFlush = await turnActive();
      if (!repairActorMatches()) return { ok: false, code: 'FAILED', profileRepairError: 'changed' };
      if (activeBeforeFlush) return { ok: false, code: 'BUSY' };
      // An older target reads only the preferences: what only the store holds would not arrive, so
      // such a value still refuses the move, as before the store existed.
      try {
        await flush(actor.externalId, {
          preferencesOnly: targetVersion < COMPANION_CLOUD_STORE_READ_VERSION,
          validateValues: targetVersion < COMPANION_CLOUD_SKILL_SOURCE_VERSION ? checkLegacySkillSizes : undefined,
          expectedActorId: expectedRepairActorId ?? actor.id,
          assertActor: assertFlushActor,
        });
        if (!repairActorMatches()) return { ok: false, code: 'FAILED', profileRepairError: 'changed' };
        await checkProfileSources(actor, profileCorrection);
      }
      catch (error) {
        input.log?.warn('Companion hand-over stopped: sync did not finish', { actorId: actor.id, code: errorCode(error) });
        if (error instanceof MissingRunnableCopy && actorOf(actor.externalId)?.homeDeviceId === input.selfDeviceId) {
          return { ok: false, code: 'FAILED', handOverFailure: 'HOME_NOT_READY' };
        }
        if (error instanceof SkillTargetOutdated) return { ok: false, code: 'SKILL_TARGET_OUTDATED', oversizedSkill: error.skill };
        return error instanceof BotProfileSourceTooLong || error instanceof CompanionProfileRepairError
          ? actionFailure(error) : syncFailure(error);
      }
      // Checked again right before the move: a turn may have started during the flush.
      const activeAfterFlush = await turnActive();
      if (!repairActorMatches()) return { ok: false, code: 'FAILED', profileRepairError: 'changed' };
      if (activeAfterFlush) return { ok: false, code: 'BUSY' };
      try {
        await input.api(`/actors/${actor.id}`, 'PATCH', { homeDeviceId: targetDeviceId, expectedHomeDeviceId: input.selfDeviceId }, undefined, { assertCurrent: assertFlushActor });
      } catch (error) {
        const failure = homeActionFailure('transfer', actor.externalId, error);
        // The compare-and-set might have committed even when no reply was received.
        // Keep the recovery reread read-only for this bot so an unowned replacement or missing
        // target is never created, claimed, or published while confirming cloud ownership.
        await refreshForeground?.({ readOnlyForBotId: actor.externalId, expectedActorId: actor.id }).catch(() => undefined);
        return failure;
      }
      actor.homeDeviceId = targetDeviceId;
      // Recheck local actor/state ownership before writing demotion: if reconcile replaced botId with
      // another actor while PATCH was in flight, preserve the replacement actor's local sync record
      // and visibility while still reporting the old actor's cloud hand-over success (#11999 review).
      const currentActorNow = actorOf(actor.externalId);
      const currentStateNow = state.bot(actor.externalId);
      const stillOwnsLocalSlot = live()
        && (!currentActorNow || currentActorNow.id === actor.id)
        && (!currentStateNow || currentStateNow.actorId === actor.id);
      if (stillOwnsLocalSlot) {
        state.update(actor.externalId, actor.id, entry => { entry.demoted = true; });
      }
      publish();
      return { ok: true };
    } finally {
      if (handingOverActors.get(actor.externalId) === actor.id) handingOverActors.delete(actor.externalId);
    }
  }

  let reconcileSeq = 0;
  const runtime: CompanionCloudRuntime = {
    state,
    kickUploads: botId => uploads.kick(botId),
    kickMirror: botId => mirrors.kick(botId),
    roomIdFor: botId => state.bot(botId)?.roomId ?? null,
    isDirectRoom: roomId => state.botForRoom(roomId) !== null,
    handOverActorId: botId => handingOverActors.get(botId),
    syncNow: async () => { await uploads.run(); await mirrors.run(); },

    async reconcile(localProfiles, options) {
      const self = input.selfDeviceId;
      const seq = ++reconcileSeq;
      const stillCurrent = () => live() && seq === reconcileSeq && (options?.isCurrent ? options.isCurrent() : true);
      if (!self || !stillCurrent()) return;
      const actorsSnapshot = [...(input.actors?.() ?? [])];
      for (const actor of actorsSnapshot) {
        if (!stillCurrent()) return;
        if (actor.kind !== 'bot' || actor.externalId === options?.skipBotId || options?.skipBotIds?.has(actor.externalId)) continue;
        const onlyActorId = options?.onlyActorForBot?.get(actor.externalId);
        if (onlyActorId && (actor.disabled || actor.id !== onlyActorId)) continue;
        const botId = actor.externalId;
        const waitingActor = missingModelActors.get(botId);
        if (waitingActor && (waitingActor !== actor.id || actor.disabled || actor.homeDeviceId !== self)) {
          missingModelActors.delete(botId);
          autoRetryAt.delete(botId);
        }
        const failure = profileFailures.get(botId);
        if (failure && (failure.actorId !== actor.id || actor.disabled || actor.homeDeviceId !== self)) {
          profileFailures.delete(botId);
          autoRetryAt.delete(botId);
        }
        const local = localProfiles.find(profile => profile.id === botId);
        let entry = state.bot(botId);
        // On Host a disabled actor may only claim its known local copy. Never
        // rebind that profile to a disabled actor that reused its external ID.
        if (actor.disabled && input.onRetiredCopy && (entry?.actorId !== actor.id || actorOf(botId)
          || autoPending.has(botId) || materializing.has(botId) || repairing.has(botId))) continue;
        // A local id may now refer to a different cloud actor. In particular, an old
        // retirement must never disable that replacement (state.update uses the same boundary).
        if (entry && entry.actorId !== actor.id) entry = state.update(botId, actor.id, () => undefined);
        const pendingCorrection = entry?.profileCorrection;
        const keepCorrection = !!pendingCorrection && !actor.disabled && (
          actor.homeDeviceId === pendingCorrection.homeDeviceId
          || (pendingCorrection.fromHomeDeviceId !== undefined && actor.homeDeviceId === pendingCorrection.fromHomeDeviceId)
        );
        if (pendingCorrection && !keepCorrection) {
          entry = state.update(botId, actor.id, next => { delete next.profileCorrection; });
        }
        if (actor.disabled) {
          identityConflicts.delete(botId);
          if (entry?.retirePending) state.update(botId, actor.id, next => { delete next.retirePending; });
          // A deleted or merged companion is hidden and stopped here, and the
          // local profile is archived even when there is no proof of deletion.
          if (local && local.status !== 'deleting' && !entry?.demoted) {
            state.update(botId, actor.id, next => { next.demoted = true; });
            input.log?.info?.('Companion was disabled in the cloud; local copy demoted', { actorId: actor.id });
          }
          // Also handle already-demoted copies from older clients. A live remote home alone
          // is never evidence of deletion. Failed writes are retried on the next reconcile.
          if (local && local.status !== 'deleting' && local.status !== 'archived' && input.host.retireLocalCopy) {
            const warning = `archive:${actor.id}`;
            try {
              await input.host.retireLocalCopy(botId, stillCurrent);
              if (!stillCurrent()) return;
              autoRetryAt.delete(warning);
            } catch (error) {
              if (!stillCurrent()) return;
              const now = Date.now();
              if (now >= (autoRetryAt.get(warning) ?? 0)) {
                autoRetryAt.set(warning, now + AUTO_RETRY_MS);
                input.log?.warn('Retired companion copy will retry', { code: errorCode(error) });
              }
            }
            if (!stillCurrent()) return;
          }
          if (actor.homeDeviceId === null && local && local.status !== 'deleting') input.onRetiredCopy?.(actor);
          continue;
        }
        if (entry?.retirePending && actor.homeDeviceId !== self) {
          // Another computer took the companion over before the retry: the deletion here only
          // removed a copy (as with HOME_DEVICE_CONFLICT), and must not retire it if handed back.
          state.update(botId, actor.id, next => { delete next.retirePending; });
        } else if (entry?.retirePending) {
          if (Date.now() >= (autoRetryAt.get(`retire:${botId}`) ?? 0)) {
            autoRetryAt.set(`retire:${botId}`, Date.now() + AUTO_RETRY_MS);
            void retireOwned(actor, 'background').catch(error => input.log?.warn('Companion retire will retry', { actorId: actor.id, code: errorCode(error) }));
          }
          continue;
        }
        if (actor.homeDeviceId === self && local && !profileFailures.has(botId)) checkInstall(actor);
        if (actor.homeDeviceId && actor.homeDeviceId !== self) {
          identityConflicts.delete(botId);
          if (local && local.status !== 'deleting' && !entry?.demoted) {
            state.update(botId, actor.id, next => { next.demoted = true; });
            input.log?.info?.('Companion now runs on another computer; local copy demoted', { actorId: actor.id });
          }
        } else if (actor.homeDeviceId === self && input.host.materializer) {
          // Handed here: the local copy was demoted, or this computer never ran it. A companion
          // deleted on its own home keeps its sync history and is not revived.
          const ranHere = !!entry?.mirror || entry?.prefsSeeded === true;
          if (installOwner(botId) !== 'other' && (entry?.demoted === true || (!local && !ranHere))) scheduleAuto(actor);
        }
      }
    },

    async repairProfile(botId, request) {
      if (!live() || !input.selfDeviceId || !input.host.materializer) return { ok: false, code: 'NOT_ENABLED' };
      if (await input.host.isBotBusy?.(botId)) return { ok: false, code: 'BUSY' };
      const actor = actorOf(botId);
      if (!actor || actor.disabled) return { ok: false, code: 'FAILED', profileRepairError: 'changed' };
      // Recheck after the asynchronous busy probe so simultaneous saves cannot both enter.
      if (repairing.has(botId) || autoPending.has(botId) || materializing.has(botId)) return { ok: false, code: 'BUSY' };
      // Reads also own this guard: an older pending read must not release a newer save's guard.
      const repairLock = Symbol('repair');
      repairing.set(botId, { token: repairLock, actorId: actor.id });
      const releaseRepairLock = () => {
        if (repairing.get(botId)?.token === repairLock) repairing.delete(botId);
      };
      try {
        fence.assertCurrent();
        if (request?.action === 'read') {
          const row = await readCompanionRestoreValue(input.api, store, actor.id, COMPANION_PROFILE_KEY);
          fence.assertCurrent();
          if (!row || actorOf(botId)?.id !== actor.id) throw new CompanionProfileRepairError('changed');
          const fields = profileRepairFields(row);
          if (!fields.length) throw new CompanionProfileRepairError('changed');
          const token = randomUUID();
          repairDrafts.set(botId, { token, actorId: actor.id, home: actor.homeDeviceId ?? null, version: profileRepairVersion(row) });
          return { ok: true, draft: { token, fields } };
        }
        const draft = repairDrafts.get(botId);
        if (request?.action !== 'save' || !draft || request.token !== draft.token || actor.id !== draft.actorId
          || (actor.homeDeviceId ?? null) !== draft.home) throw new CompanionProfileRepairError('changed');
        const correction = { version: draft.version, values: request.values, actorId: draft.actorId, home: draft.home };
        if (draft.home === input.selfDeviceId) {
          const result = await mirrors.exclusive(() => uploads.exclusive(async () => {
            const local = await input.host.materializer!.readProfile(botId);
            fence.assertCurrent();
            if (local && local.status !== 'deleting' && !state.isDemoted(botId) && installOwner(botId) === 'mine') {
              return repairOwnProfile(actor, correction);
            }
            return runtime.takeOver(botId, correction);
          }));
          if (result.ok) repairDrafts.delete(botId);
          return result;
        }
        // Remote home: obey the same three-state check and bound force / busy confirmations before
        // any ownership write, keeping the draft on unconfirmed/busy so the owner's edits survive (#11999 review).
        const forcedHome = request.force && request.forceHomeDeviceId ? request.forceHomeDeviceId : undefined;
        const decision = await decideHome(botId, forcedHome);
        fence.assertCurrent();
        const { choices } = decision;
        const currentActor = actorOf(botId);
        if (!currentActor || currentActor.disabled || currentActor.id !== draft.actorId
          || (currentActor.homeDeviceId ?? null) !== draft.home) throw new CompanionProfileRepairError('changed');
        if (choices.mode === 'unavailable' && choices.reason !== 'HOME_OUTDATED')
          return { ok: false, code: 'FAILED' };
        if (request.force && request.forceHomeDeviceId !== choices.homeDeviceId)
          return { ok: false, code: 'HOME_CONFLICT', homeDeviceId: choices.homeDeviceId, homeName: choices.homeName ?? '' };
        if (request.whenBusy && request.busyHomeDeviceId !== undefined && request.busyHomeDeviceId !== choices.homeDeviceId)
          return { ok: false, code: 'HOME_CONFLICT', homeDeviceId: choices.homeDeviceId, homeName: choices.homeName ?? '' };
        if (choices.mode === 'unavailable')
          return { ok: false, code: 'HOME_OUTDATED' };
        if (decision.basis.kind === 'unconfirmed' && !request.force)
          return { ok: false, code: 'HOME_UNRESPONSIVE', homeDeviceId: choices.homeDeviceId, homeName: choices.homeName ?? '' };
        if (choices.mode === 'remote') {
          const homeVersion = decision.basis.kind === 'remote' ? decision.basis.version : 0;
          if (homeVersion < COMPANION_CLOUD_PROFILE_REPAIR_HAND_OVER_VERSION) {
            return {
              ok: false,
              code: 'HOME_OUTDATED',
              profileRepairError: 'home_repair_required',
              homeDeviceId: choices.homeDeviceId,
              homeName: choices.homeName ?? '',
            };
          }
          const chosen = choices.targets.find(target => target.deviceId === input.selfDeviceId);
          if (!chosen) return { ok: false, code: 'TARGET_UNAVAILABLE' };
          try {
            const profile = await checkProfileSources(currentActor, correction);
            await assertCompanionIdentity(input.host.materializer, currentActor.externalId, (profile as { templateId?: unknown }).templateId, fence);
            identityConflicts.delete(currentActor.externalId);
          } catch (error) {
            recordProfileFailure(currentActor, currentActor.id, error);
            return homeActionFailure('takeOver', botId, error, { stage: 'profile-check' });
          }
          const acceptedValues = Object.fromEntries(
            Object.entries(correction.values).map(([key, value]) => [key, value.trim()]),
          ) as ProfileCorrection['values'];
          const accepted = {
            homeDeviceId: input.selfDeviceId,
            fromHomeDeviceId: choices.homeDeviceId ?? undefined,
            version: correction.version,
            values: acceptedValues,
          };
          // Guard all state mutations and post-await transitions against actor replacement:
          // `state.update(botId, oldActorId, ...)` would reset a replacement actor's entry (#11999 review).
          const actorReplaced = (): boolean => {
            const latest = actorOf(botId);
            const entry = state.bot(botId);
            return (!!latest && latest.id !== currentActor.id)
              || (!!entry && entry.actorId !== currentActor.id);
          };
          const ownsStateEntry = (): boolean => {
            if (!live()) return false;
            const latest = actorOf(botId);
            if (latest && latest.id !== currentActor.id) return false;
            return state.bot(botId)?.actorId === currentActor.id;
          };
          const deleteOwnDraft = () => {
            if (repairDrafts.get(botId)?.token === draft.token) repairDrafts.delete(botId);
          };
          fence.assertCurrent();
          const prePersistActor = actorOf(botId);
          if (!prePersistActor || prePersistActor.disabled || prePersistActor.id !== currentActor.id
            || (prePersistActor.homeDeviceId ?? null) !== draft.home
            || actorReplaced()) {
            deleteOwnDraft();
            return { ok: false, code: 'FAILED', profileRepairError: 'changed' };
          }
          // Snapshot any prior unresolved correction for this actor/home/version before overwriting,
          // so a definitive pre-commit refusal on a retry rolls back to the prior still-in-flight
          // hand-over's correction instead of deleting it (#11999 review).
          const existingEntry = state.bot(botId);
          const existingCorrection = existingEntry?.actorId === currentActor.id ? existingEntry.profileCorrection : undefined;
          const priorCorrection = existingCorrection
            && !existingCorrection.restored
            && existingCorrection.homeDeviceId === input.selfDeviceId
            && existingCorrection.fromHomeDeviceId === (choices.homeDeviceId ?? undefined)
            && existingCorrection.version === accepted.version
            ? { ...existingCorrection, values: { ...existingCorrection.values } }
            : undefined;
          // Persist before asking the remote home to hand over so a lost reply or an intervening stale
          // reconcile never drops the owner-approved correction once ownership commits (#11999 review).
          state.update(botId, currentActor.id, entry => {
            const previous = entry.profileCorrection;
            entry.profileCorrection = {
              ...accepted,
              ...(previous?.version === accepted.version
                && canonicalJson(previous.values) === canonicalJson(accepted.values)
                && previous.backedUp ? { backedUp: true } : {}),
            };
          });
          const clearPendingCorrection = () => {
            if (!ownsStateEntry()) return;
            state.update(botId, currentActor.id, entry => {
              const current = entry.profileCorrection;
              if (current && !current.restored && current.homeDeviceId === input.selfDeviceId
                && current.fromHomeDeviceId === (choices.homeDeviceId ?? undefined)
                && current.version === accepted.version) {
                delete entry.profileCorrection;
              }
            });
          };
          const rollbackAttemptCorrection = () => {
            if (!ownsStateEntry()) return;
            state.update(botId, currentActor.id, entry => {
              const current = entry.profileCorrection;
              if (current && !current.restored && current.homeDeviceId === input.selfDeviceId
                && current.fromHomeDeviceId === (choices.homeDeviceId ?? undefined)
                && current.version === accepted.version
                && canonicalJson(current.values) === canonicalJson(accepted.values)) {
                if (priorCorrection) entry.profileCorrection = priorCorrection;
                else delete entry.profileCorrection;
              }
            });
          };
          const reconcileUnknownHandOverOutcome = async (
            fallback: CompanionCloudActionResult,
          ): Promise<CompanionProfileRepairResult> => {
            fence.assertCurrent();
            if (actorReplaced()) {
              deleteOwnDraft();
              return { ok: false, code: 'FAILED', profileRepairError: 'changed' };
            }
            const freshActors = await input.api<CompanionRuntimeActor[]>('/actors').catch(() => null);
            fence.assertCurrent();
            const replacement = Array.isArray(freshActors)
              ? freshActors.find(candidate => candidate.externalId === botId && candidate.kind === 'bot'
                && !candidate.disabled && candidate.id !== draft.actorId)
              : undefined;
            if (actorReplaced() || replacement) {
              deleteOwnDraft();
              releaseRepairLock();
              await refreshForeground?.().catch(() => undefined);
              publish();
              return { ok: false, code: 'FAILED', profileRepairError: 'changed' };
            }
            const fresh = Array.isArray(freshActors)
              ? freshActors.find(candidate => candidate.id === draft.actorId && candidate.externalId === botId && candidate.kind === 'bot')
              : undefined;
            if (fresh && !fresh.disabled && fresh.homeDeviceId === input.selfDeviceId) {
              currentActor.homeDeviceId = input.selfDeviceId;
              deleteOwnDraft();
              releaseRepairLock();
              await refreshForeground?.().catch(() => undefined);
              publish();
              return { ok: true, handedOver: true };
            }
            if (fresh && (fresh.disabled || fresh.homeDeviceId !== draft.home)) {
              clearPendingCorrection();
              deleteOwnDraft();
              await refreshForeground?.().catch(() => undefined);
              publish();
              return fresh.disabled
                ? { ok: false, code: 'FAILED', profileRepairError: 'changed' }
                : { ok: false, code: 'HOME_CONFLICT', homeDeviceId: fresh.homeDeviceId ?? null };
            }
            // Outcome is still unknown: even if `/actors` reads A right now, A may still be flushing
            // or its PATCH may commit moments later. Keep the bound correction until ownership resolves.
            await refreshForeground?.().catch(() => undefined);
            fence.assertCurrent();
            if (actorReplaced()) {
              deleteOwnDraft();
              publish();
              return { ok: false, code: 'FAILED', profileRepairError: 'changed' };
            }
            const refreshed = actorOf(botId);
            if (refreshed && refreshed.id === draft.actorId && !refreshed.disabled
              && refreshed.homeDeviceId === input.selfDeviceId) {
              // Ownership committed between our initial `/actors` check and `refreshForeground`.
              // `reconcile` saw `repairing` for this actor and deferred `scheduleAuto`; release the lock
              // and schedule arrival only if already demoted or we confirmed no local copy exists (#11999 review).
              let local: Awaited<ReturnType<CompanionMaterializeHost['readProfile']>> | undefined;
              let localReadFailed = false;
              try {
                local = await input.host.materializer!.readProfile(botId);
              } catch (error) {
                localReadFailed = true;
                input.log?.warn('Companion arrival check skipped: local profile read failed', {
                  actorId: refreshed.id,
                  code: errorCode(error),
                });
              }
              fence.assertCurrent();
              const latestAfterRead = actorOf(botId);
              if (actorReplaced() || latestAfterRead?.id !== draft.actorId || latestAfterRead.disabled
                || latestAfterRead.homeDeviceId !== input.selfDeviceId) {
                deleteOwnDraft();
                publish();
                return { ok: false, code: 'FAILED', profileRepairError: 'changed' };
              }
              deleteOwnDraft();
              releaseRepairLock();
              const refreshedEntry = state.bot(botId);
              const ranHere = !!refreshedEntry?.mirror || refreshedEntry?.prefsSeeded === true;
              const missingLocalCopy = !localReadFailed && local === null && !ranHere;
              if (installOwner(botId) !== 'other' && (refreshedEntry?.demoted === true || missingLocalCopy)) {
                autoRetryAt.delete(botId);
                scheduleAuto(latestAfterRead);
              }
              publish();
              return { ok: true, handedOver: true };
            }
            if (refreshed && refreshed.id === draft.actorId
              && (refreshed.disabled || refreshed.homeDeviceId !== draft.home)) {
              clearPendingCorrection();
              deleteOwnDraft();
              publish();
              return refreshed.disabled
                ? { ok: false, code: 'FAILED', profileRepairError: 'changed' }
                : { ok: false, code: 'HOME_CONFLICT', homeDeviceId: refreshed.homeDeviceId ?? null };
            }
            publish();
            return fallback;
          };
          let handOverResult: CompanionCloudActionResult;
          try {
            handOverResult = await input.host.homeLink!.handOver(choices.homeDeviceId!, botId, input.selfDeviceId, {
              ...(request.whenBusy ? { whenBusy: request.whenBusy } : {}),
              profileCorrection: { actorId: draft.actorId, version: correction.version, values: acceptedValues },
            });
          } catch (error) {
            return await reconcileUnknownHandOverOutcome(homeActionFailure('switchHome', botId, error, { fallback: 'OFFLINE' }));
          }
          fence.assertCurrent();
          if (actorReplaced()) {
            deleteOwnDraft();
            return { ok: false, code: 'FAILED', profileRepairError: 'changed' };
          }
          if (!handOverResult.ok) {
            const definitivePreCommitRefusal =
              handOverResult.code === 'BUSY'
              || handOverResult.code === 'PAUSED'
              || handOverResult.code === 'NOT_ENABLED'
              || handOverResult.code === 'TARGET_UNAVAILABLE'
              || handOverResult.code === 'TARGET_OUTDATED'
              || handOverResult.code === 'SKILL_TARGET_OUTDATED'
              || handOverResult.code === 'HOME_OUTDATED'
              || handOverResult.handOverFailure === 'HOME_NOT_READY'
              || handOverResult.profileRepairError === 'changed'
              || handOverResult.profileRepairError === 'invalid'
              || !!handOverResult.profileFailure;
            if (!definitivePreCommitRefusal) {
              // OFFLINE, FAILED without a pre-commit reason, or HOME_CONFLICT: A's PATCH may have
              // committed with a lost response. Check authoritative ownership and keep the bound
              // correction whenever the commit outcome remains unknown (#11999 review).
              homeActionFailure('switchHome', botId, new Error(handOverResult.code));
              return await reconcileUnknownHandOverOutcome(handOverResult);
            }
            if (handOverResult.profileRepairError === 'changed') {
              clearPendingCorrection();
              deleteOwnDraft();
            } else {
              rollbackAttemptCorrection();
            }
            homeActionFailure('switchHome', botId, new Error(handOverResult.code));
            publish();
            if (handOverResult.profileFailure) {
              return {
                ok: false,
                code: 'HOME_OUTDATED',
                profileRepairError: 'home_repair_required',
                homeDeviceId: choices.homeDeviceId,
                homeName: choices.homeName ?? '',
              };
            }
            return handOverResult.code === 'BUSY'
              ? { ...handOverResult, homeDeviceId: choices.homeDeviceId, homeName: choices.homeName ?? '' }
              : handOverResult;
          }
          deleteOwnDraft();
          // Clear the repair guard before refreshForeground so reconcile can schedule arrival immediately.
          releaseRepairLock();
          await refreshForeground?.().catch(() => undefined);
          publish();
          return { ok: true, handedOver: true };
        }
        const basis: TakeOverBasis | null = decision.basis.kind === 'unconfirmed'
          ? (request.force && choices.homeDeviceId ? { kind: 'forced', home: choices.homeDeviceId } : null)
          : decision.basis.kind === 'no-home' || decision.basis.kind === 'offline' || decision.basis.kind === 'refused' ? decision.basis : null;
        if (!basis) return { ok: false, code: 'HOME_UNRESPONSIVE', homeDeviceId: choices.homeDeviceId, homeName: choices.homeName ?? '' };
        const result = await mirrors.exclusive(() => uploads.exclusive(() => runtime.takeOver(botId, correction)));
        if (result.ok) repairDrafts.delete(botId);
        return result;
      } catch (error) { return actionFailure(error); }
      finally { releaseRepairLock(); }
    },

    async takeOver(botId, optionsOrCorrection) {
      type TakeOverCorrection = ProfileCorrection & { actorId: string; home: string | null };
      let correction: TakeOverCorrection | undefined = optionsOrCorrection && 'actorId' in optionsOrCorrection && 'values' in optionsOrCorrection
        ? optionsOrCorrection : undefined;
      const allowMissingProfileOption = !correction && !!optionsOrCorrection
        && 'allowMissingProfile' in optionsOrCorrection && optionsOrCorrection.allowMissingProfile === true;
      // A forced take-over is bound to the home the owner confirmed: a different home is not taken over.
      const expectedHome = !correction && optionsOrCorrection && 'expectedHomeDeviceId' in optionsOrCorrection
        ? optionsOrCorrection.expectedHomeDeviceId : undefined;
      if (repairing.has(botId) && !correction) return { ok: false, code: 'BUSY' };
      const self = input.selfDeviceId;
      if (!self || !live() || !input.host.materializer) return { ok: false, code: 'NOT_ENABLED' };
      let actor = actorOf(botId);
      if (!actor) {
        try { await refreshForeground?.(); } catch (error) {
          return homeActionFailure('takeOver', botId, error, { stage: 'actor-lookup' });
        }
        actor = actorOf(botId);
      }
      if (!actor) return homeActionFailure('takeOver', botId, new Error('COMPANION_NOT_FOUND'), { stage: 'actor-lookup' });
      if (expectedHome !== undefined && (actor.homeDeviceId ?? null) !== expectedHome)
        return { ok: false, code: 'HOME_CONFLICT', homeDeviceId: actor.homeDeviceId ?? null };
      const actorId = actor.id;
      const startRosterEpoch = input.actorsState?.().epoch;
      const assertPrePatchActor = () => {
        fence.assertCurrent();
        const roster = input.actorsState?.();
        if (roster && (!roster.valid || (startRosterEpoch !== undefined && roster.epoch !== startRosterEpoch))) {
          throw new Error('COMPANION_CHANGED');
        }
        if (!stillActorFor(botId, actorId)) {
          throw new Error('COMPANION_CHANGED');
        }
      };
      const pendingCorrection = state.bot(botId);
      if (!correction && pendingCorrection?.actorId === actorId && pendingCorrection.profileCorrection
        && !pendingCorrection.profileCorrection.restored && actor.homeDeviceId === input.selfDeviceId
        && pendingCorrection.profileCorrection.homeDeviceId === actor.homeDeviceId) {
        correction = { ...pendingCorrection.profileCorrection, actorId, home: actor.homeDeviceId };
      }
      const assertRepairHome = () => {
        if (!correction) return;
        const current = actorOf(botId);
        if (!current || current.disabled || current.id !== correction.actorId
          || (current.homeDeviceId ?? null) !== correction.home) throw new CompanionProfileRepairError('changed');
      };
      // Never move another computer's home before the profile snapshot is in the cloud unless the
      // owner explicitly confirmed continuing from default profile data; on the same device
      // (e.g. OS reinstall), recover immediately so a wiped home never deadlocks.
      let missingProfileFallback = false;
      try {
        assertRepairHome();
        let templateId: unknown;
        try {
          const profile = await checkProfileSources(actor, correction);
          templateId = (profile as { templateId?: unknown }).templateId;
        } catch (error) {
          if (!correction && error instanceof Error && error.message === 'PROFILE_SNAPSHOT_MISSING'
            && (actor.homeDeviceId === self || allowMissingProfileOption)) {
            missingProfileFallback = true;
            templateId = isCindyCompanion(actor.externalId, null) ? 'cindy' : undefined;
          } else {
            throw error;
          }
        }
        await assertCompanionIdentity(input.host.materializer, actor.externalId, templateId, fence);
        assertRepairHome();
        identityConflicts.delete(actor.externalId);
      } catch (error) {
        recordProfileFailure(actor, actorId, error);
        return homeActionFailure('takeOver', botId, error, { stage: 'profile-check' });
      }
      // Always compare-and-set, even when the cached home already says "here": the cache may be
      // stale (another computer took over while this one was offline). Unchanged homes are a no-op.
      try {
        assertPrePatchActor();
        await input.api(`/actors/${actor.id}`, 'PATCH', { homeDeviceId: self,
          expectedHomeDeviceId: correction ? correction.home : expectedHome !== undefined ? expectedHome : actor.homeDeviceId ?? null },
          undefined, { assertCurrent: assertPrePatchActor });
      } catch (error) {
        const failure = homeActionFailure('takeOver', botId, error, { stage: 'home-cas' });
        if (!failure.ok && failure.code === 'HOME_CONFLICT') {
          if (stillActorFor(botId, actorId)) actor.homeDeviceId = failure.homeDeviceId ?? null;
          await refreshForeground?.().catch(() => undefined);
          publish();
        }
        return failure;
      }
      // Verify identity & roster before any local state mutation (demoteNow / profileCorrection).
      // Our own PATCH may trigger a WS actor.changed refresh notice; if the roster invalidated
      // while PATCH was in flight and local state has not rebound to another actor, re-read
      // read-only to confirm this exact actor is now homed here before continuing.
      let stage: TakeOverFailureStage = 'home-cas';
      let takeOverRosterEpoch = startRosterEpoch;
      try {
        fence.assertCurrent();
        const stateEntryAfterPatch = state.bot(botId);
        if (stateEntryAfterPatch && stateEntryAfterPatch.actorId !== actorId) {
          throw new Error('COMPANION_CHANGED');
        }
        const rosterAfterPatch = input.actorsState?.();
        const rosterChanged = rosterAfterPatch !== undefined
          && (!rosterAfterPatch.valid || (startRosterEpoch !== undefined && rosterAfterPatch.epoch !== startRosterEpoch));
        if (rosterChanged) {
          await refreshForeground?.({ readOnlyForBotId: botId, expectedActorId: actorId });
          fence.assertCurrent();
          const confirmedRoster = input.actorsState?.();
          const confirmedActor = input.actors ? actorOf(botId) : actor;
          if ((confirmedRoster && !confirmedRoster.valid)
            || !stillActorFor(botId, actorId)
            || (input.actors && confirmedActor?.homeDeviceId !== self)) {
            throw new Error('COMPANION_CHANGED');
          }
          if (confirmedActor) actor = confirmedActor;
          takeOverRosterEpoch = confirmedRoster?.epoch;
        } else if (!stillActorFor(botId, actorId)) {
          throw new Error('COMPANION_CHANGED');
        }
        actor.homeDeviceId = self;
        const assertTakeOverActor = () => {
          fence.assertCurrent();
          const roster = input.actorsState?.();
          if (roster && (!roster.valid || (takeOverRosterEpoch !== undefined && roster.epoch !== takeOverRosterEpoch))) {
            throw new Error('COMPANION_CHANGED');
          }
          if (!stillActorFor(botId, actorId) || (input.actors && actorOf(botId)?.homeDeviceId !== self)) {
            throw new Error('COMPANION_CHANGED');
          }
        };
        assertTakeOverActor();
        stage = 'local-demotion';
        // Taking over from this installation also takes it from another install on the same device.
        demoteNow(actor);
        stage = 'install-claim';
        if (await claimInstall(actor, 'takeover', input.api, assertTakeOverActor) !== 'mine') {
          return homeActionFailure('takeOver', botId, new Error('INSTALL_CLAIM_LOST'), { stage });
        }
        assertTakeOverActor();
        stage = 'local-restore';
        if (correction) {
          const accepted = { homeDeviceId: self, version: correction.version,
            values: Object.fromEntries(Object.entries(correction.values).map(([key, value]) => [key, value.trim()])) };
          state.update(botId, actorId, entry => {
            const previous = entry.profileCorrection;
            entry.profileCorrection = { ...accepted, ...(previous?.version === accepted.version
              && canonicalJson(previous.values) === canonicalJson(accepted.values) && previous.backedUp ? { backedUp: true } : {}) };
          });
        }
        await materialize(actor, correction, { allowMissingProfile: missingProfileFallback, resilient: true });
        identityConflicts.delete(actor.externalId);
        profileFailures.delete(actor.externalId);
        missingModelActors.delete(actor.externalId);
        autoRetryAt.delete(actor.externalId);
      } catch (error) {
        recordProfileFailure(actor, actorId, error);
        if (stillActorFor(botId, actorId)) publish();
        return homeActionFailure('takeOver', botId, error, { stage });
      }
      publish(); mirrors.kick(actor.externalId);
      uploads.kick(actor.externalId, missingProfileFallback && input.initialKick !== false ? 0 : undefined);
      return { ok: true };
    },

    async transferTargets(botId) {
      const devices = (await input.host.listDevices?.().catch(() => []) ?? []).filter(isCompanionTransferTarget);
      // Older Cindy versions cannot take a companion over: never strand one there. One that takes
      // companions but not V2 teammates is listed as outdated, so the owner knows what moving there means.
      const versions = await Promise.all(devices.map(device => targetVersion(device.deviceId)));
      const homeHere = () => !!input.selfDeviceId && live() && botId !== undefined && actorOf(botId)?.homeDeviceId === input.selfDeviceId;
      const cloudCanRunPlans = (deviceId: string, index: number) => isCloudDeviceId(deviceId)
        && versions[index]! >= COMPANION_CLOUD_TEAMMATE_PROJECT_VERSION;
      const hasProjectAutomations = botId !== undefined && homeHere()
        && devices.some((device, index) => cloudCanRunPlans(device.deviceId, index))
        && await input.host.hasProjectAutomations?.(botId).catch(() => false);
      const showNotice = hasProjectAutomations && homeHere();
      return devices.flatMap((device, index) => versions[index]! < 1 ? [] : [{ deviceId: device.deviceId, name: device.name, online: device.online,
        ...(versions[index]! < COMPANION_CLOUD_TEAMMATE_PROJECT_VERSION ? { outdated: true } : {}),
        ...(showNotice && cloudCanRunPlans(device.deviceId, index) ? { projectAutomationNotice: true as const } : {}) }]);
    },

    async transfer(botId, targetDeviceId, options) {
      const self = input.selfDeviceId;
      if (!self || !live()) return { ok: false, code: 'NOT_ENABLED' };
      const expectedRepairActorId = options?.profileCorrection
        ? (typeof options.profileCorrection.actorId === 'string' && options.profileCorrection.actorId.trim()
          ? options.profileCorrection.actorId.trim()
          : null)
        : undefined;
      if (expectedRepairActorId === null) {
        return { ok: false, code: 'FAILED', profileRepairError: 'changed' };
      }
      const actor = actorOf(botId);
      if (!actor || actor.homeDeviceId !== self) {
        homeActionFailure('transfer', botId, new Error(actor ? 'NOT_HOME' : 'COMPANION_NOT_FOUND'));
        return { ok: false, code: 'FAILED', homeDeviceId: actor?.homeDeviceId ?? null };
      }
      const checkRepairActor = () => {
        if (expectedRepairActorId === undefined) return true;
        const current = actorOf(botId);
        return !!current && !current.disabled && current.id === expectedRepairActorId && current.homeDeviceId === self;
      };
      if (!checkRepairActor()) {
        return { ok: false, code: 'FAILED', profileRepairError: 'changed' };
      }
      const devices = await input.host.listDevices?.().catch(() => []) ?? [];
      const target = devices.find(device => device.deviceId === targetDeviceId && isCompanionTransferTarget(device));
      const targetVersionNow = target ? await targetVersion(targetDeviceId) : 0;
      if (!target || targetVersionNow < 1) return { ok: false, code: 'TARGET_UNAVAILABLE' };
      if (!checkRepairActor()) {
        return { ok: false, code: 'FAILED', profileRepairError: 'changed' };
      }
      // No background cycle may write in between: one already in flight could carry older values
      // past the flush, or past the move. Background sync resumes after the copy is demoted.
      // Still working: wait for (or stop) the turn first, outside the sync lock so its reply keeps syncing.
      const settled = await settleBusy(actor.externalId, options?.whenBusy, expectedRepairActorId ? checkRepairActor : undefined);
      if (settled === 'changed') return { ok: false, code: 'FAILED', profileRepairError: 'changed' };
      if (settled === 'busy') return { ok: false, code: 'BUSY' };
      return mirrors.exclusive(() => uploads.exclusive(async () => {
        if (!checkRepairActor()) return { ok: false, code: 'FAILED', profileRepairError: 'changed' };
        return handOver(actor, targetDeviceId, targetVersionNow, options?.profileCorrection);
      }));
    },

    async homeChoices(botId, includeProjectNotice = true) {
      return (await decideHome(botId, undefined, includeProjectNotice)).choices;
    },

    async recoverHere(botId, options) {
      const self = input.selfDeviceId;
      if (!self || !live()) return { ok: false, code: 'NOT_ENABLED' };
      let actor = actorOf(botId);
      if (!actor) {
        try { await refreshForeground?.(); } catch (error) {
          return homeActionFailure('takeOver', botId, error, { stage: 'actor-lookup' });
        }
        actor = actorOf(botId);
      }
      if (!actor) return homeActionFailure('takeOver', botId, new Error('COMPANION_NOT_FOUND'), { stage: 'actor-lookup' });
      // Same-device recovery (install shadow or rejected local restore) runs directly, bound to this device.
      // Any other home goes through switchHome so no entry can bypass the three-state check or force gate.
      if (actor.homeDeviceId === self) {
        return runtime.takeOver(botId, { ...(options?.allowMissingProfile ? { allowMissingProfile: true } : {}), expectedHomeDeviceId: self });
      }
      return runtime.switchHome(botId, self, options);
    },

    async switchHome(botId, targetDeviceId, options) {
      const self = input.selfDeviceId;
      if (!self || !live()) return { ok: false, code: 'NOT_ENABLED' };
      // A force bound to the home it was confirmed for, moving it here: the home is asked once, briefly.
      const forcedHome = options?.force && options.forceHomeDeviceId && targetDeviceId === self ? options.forceHomeDeviceId : undefined;
      const decision = await decideHome(botId, forcedHome, false);
      const { choices } = decision;
      if (choices.homeDeviceId === targetDeviceId) return { ok: true };
      if (choices.mode === 'unavailable' && choices.reason !== 'HOME_OUTDATED') return { ok: false, code: 'FAILED' };
      // A force was confirmed for one home: if the home changed meanwhile, nothing is written and the
      // owner confirms again for the new home (the result names it).
      if (options?.force && options.forceHomeDeviceId !== choices.homeDeviceId)
        return { ok: false, code: 'HOME_CONFLICT', homeDeviceId: choices.homeDeviceId, homeName: choices.homeName ?? '' };
      // A wait/stop choice was confirmed for the home that returned BUSY: if the companion moved to
      // another computer meanwhile, never wait on or stop work running on that new home.
      if (options?.whenBusy && options.busyHomeDeviceId !== undefined && options.busyHomeDeviceId !== choices.homeDeviceId)
        return { ok: false, code: 'HOME_CONFLICT', homeDeviceId: choices.homeDeviceId, homeName: choices.homeName ?? '' };
      if (choices.mode === 'unavailable') return { ok: false, code: 'HOME_OUTDATED' };
      // Never a silent take-over of a home that may still be running and syncing: only on the owner's explicit choice.
      if (decision.basis.kind === 'unconfirmed' && !(options?.force && targetDeviceId === self))
        return { ok: false, code: 'HOME_UNRESPONSIVE', homeDeviceId: choices.homeDeviceId, homeName: choices.homeName ?? '' };
      const chosen = choices.targets.find(target => target.deviceId === targetDeviceId);
      if (!chosen) return { ok: false, code: 'TARGET_UNAVAILABLE' };
      if (choices.mode === 'local') {
        const result = await runtime.transfer(botId, targetDeviceId, options);
        return !result.ok && result.code === 'BUSY'
          ? { ...result, homeDeviceId: choices.homeDeviceId, homeName: choices.homeName ?? '' }
          : result;
      }
      if (choices.mode === 'takeOver') {
        // Only an explicit basis, or the owner's force for this very home (checked above), takes it over.
        const { basis: decided } = decision;
        const basis: TakeOverBasis | null = decided.kind === 'unconfirmed'
          ? (options?.force && choices.homeDeviceId ? { kind: 'forced', home: choices.homeDeviceId } : null)
          : decided.kind === 'no-home' || decided.kind === 'offline' || decided.kind === 'refused' ? decided : null;
        if (!basis) return { ok: false, code: 'HOME_UNRESPONSIVE', homeDeviceId: choices.homeDeviceId, homeName: choices.homeName ?? '' };
        return takeOverDecided(botId, basis, choices.homeDeviceId, options);
      }
      // The home hands it over itself (flush, busy check, compare-and-set), exactly as from its own settings.
      let result: CompanionCloudActionResult;
      try { result = await input.host.homeLink!.handOver(choices.homeDeviceId!, botId, targetDeviceId, options); }
      catch (error) {
        // A lost answer may still have moved it: show where it runs now.
        await refreshForeground?.().catch(() => undefined);
        publish();
        return homeActionFailure('switchHome', botId, error, { fallback: 'OFFLINE' });
      }
      // Moved here: re-read homes now so the automatic take-over starts without waiting for the push.
      if (result.ok || result.code === 'HOME_CONFLICT') await refreshForeground?.().catch(() => undefined);
      if (!result.ok) homeActionFailure('switchHome', botId, new Error(result.code));
      publish();
      return !result.ok && result.code === 'BUSY'
        ? { ...result, homeDeviceId: choices.homeDeviceId, homeName: choices.homeName ?? '' }
        : result;
    },

    async receivePrivateReport(botId) {
      const actor = actorOf(botId), host = input.host.materializer;
      if (!actor || !host || !live() || actor.homeDeviceId !== input.selfDeviceId || runtime.isShadowed(botId)) return false;
      const sessionId = await input.host.canonicalSession(botId);
      if (!sessionId) throw new Error('COMPANION_TASK_UNAVAILABLE');
      const roomId = await mirror.ensureRoom(botId,actor.id,actor.name);
      const inserted = await importCloudHistory({api:input.api,host,sessionId,botActorId:actor.id,roomId,fence,
        ...(input.media ? {download:input.media.download} : {})});
      if (inserted > 0) state.update(botId,actor.id,entry => {entry.pendingRebuild=true;});
      transcripts.delete(roomId);
      publish();
      return true;
    },

    searchOtherRooms(query, { teammateId, filter }) {
      const others = (input.actors?.() ?? []).filter(actor => actor.kind === 'bot' && !actor.disabled && actor.homeDeviceId
        && actor.homeDeviceId !== input.selfDeviceId && (!teammateId || actor.externalId === teammateId));
      return searchCompanionRooms(input.api, others.map(actor => ({ id: actor.id, externalId: actor.externalId, name: actor.name,
        room: () => mirror.ensureRoom(actor.externalId, actor.id, actor.name) })), query, filter);
    },

    async transcript(botId, before) {
      const actor = actorOf(botId);
      if (!actor) throw new Error('COMPANION_NOT_FOUND');
      const roomId = await mirror.ensureRoom(actor.externalId, actor.id, actor.name);
      // The room orders by arrival (older history may be uploaded later): read it whole, show it
      // by message time. The durable reader validates its cached scan against room
      // changes; the legacy reader reuses a recent scan for older pages.
      const cached = transcripts.get(roomId);
      const messages = input.transcript ? await input.transcript(roomId, actor.id, !before)
        : before && cached && Date.now() - cached.at < TRANSCRIPT_CACHE_MS ? cached.messages
        : await readAllRoomMessages(input.api, roomId, actor.id);
      transcripts.set(roomId, { at: Date.now(), messages });
      return transcriptPageOf(messages, before ? Number(before) : undefined);
    },


    async cindyCopies() {
      if (!live()) return [];
      const copies: CompanionCindyCopy[] = [];
      for (const actor of input.actors?.() ?? []) {
        if (actor.kind !== 'bot' || actor.disabled) continue;
        const profile = await profileOf(actor.id).catch(() => null);
        if (isCindyCompanion(actor.externalId, profile)) copies.push({ botId: actor.externalId, name: actor.name, homeDeviceId: actor.homeDeviceId ?? null });
      }
      return copies;
    },

    async mergeCindy(keepBotId, fromBotIds) {
      const self = input.selfDeviceId;
      if (!self || !live()) return { ok: false, code: 'NOT_ENABLED' };
      const keep = actorOf(keepBotId);
      if (!keep?.homeDeviceId) return { ok: false, code: 'FAILED' };
      if (keep.homeDeviceId === self) return mergeHere(keepBotId, fromBotIds);
      // The kept copy runs elsewhere: its home merges (it writes the companion's files).
      const link = input.host.homeLink;
      if (!link?.merge) return { ok: false, code: 'HOME_OUTDATED' };
      const version = await link.version(keep.homeDeviceId).catch(() => 0);
      if (version === 0) return { ok: false, code: 'OFFLINE' };
      if (version < COMPANION_CLOUD_REMOTE_HAND_OVER_VERSION) return { ok: false, code: 'HOME_OUTDATED' };
      try {
        const result = await link.merge(keep.homeDeviceId, keepBotId, fromBotIds);
        await refreshForeground?.().catch(() => undefined);
        publish();
        return result;
      } catch (error) {
        await refreshForeground?.().catch(() => undefined);
        return actionFailure(error, 'OFFLINE') as CompanionMergeResult;
      }
    },

    async mergeCindyHere(keepBotId, fromBotIds) {
      if (!input.selfDeviceId || !live()) return { ok: false, code: 'NOT_ENABLED' };
      if (actorOf(keepBotId)?.homeDeviceId !== input.selfDeviceId) return { ok: false, code: 'HOME_CONFLICT' };
      return mergeHere(keepBotId, fromBotIds);
    },

    async flushHere(botId) {
      if (!input.selfDeviceId || !live()) return { ok: false, code: 'NOT_ENABLED' };
      // Asked by another computer merging Cindy: it may be an older version that reads only the
      // preferences (the request does not say), so a value only the store holds still refuses.
      return mirrors.exclusive(() => uploads.exclusive(() => flushOwn(botId, { preferencesOnly: true })));
    },

    arrivalNotices: botId => state.bot(botId)?.arrivalNotices ?? [],
    needsModelSetup: botId => {
      const actor = actorOf(botId);
      return !!actor && live() && !actor.disabled && actor.homeDeviceId === input.selfDeviceId
        && state.isDemoted(botId) && installOwner(botId) === 'mine' && missingModelActors.get(botId) === actor.id;
    },
    profileFailure: botId => {
      if (!live()) return undefined;
      const actor = actorOf(botId);
      const failure = profileFailures.get(botId);
      return actor && actor.homeDeviceId === input.selfDeviceId && failure?.actorId === actor.id ? failure.failure : undefined;
    },
    dismissArrivalNotices(botId) {
      const entry = state.bot(botId);
      if (!entry?.arrivalNotices) return;
      state.update(botId, entry.actorId, next => { delete next.arrivalNotices; });
    },

    async attachment(botId, mediaId) {
      const actor = actorOf(botId);
      if (!actor || !input.media) throw new Error('COMPANION_NOT_FOUND');
      const roomId = await mirror.ensureRoom(actor.externalId, actor.id, actor.name);
      return input.media.download(roomId, mediaId);
    },

    async retire(botId) {
      const self = input.selfDeviceId;
      // A demoted copy is not the companion: deleting it never touches the cloud.
      if (!self || !live() || runtime.isShadowed(botId)) return;
      const actor = actorOf(botId);
      if (!actor) {
        // The local deletion has already committed. Keep its intent for a previously
        // known actor even when the registry cannot resolve it yet; reconcile checks the
        // actor identity, current home and installation before sending any cloud mutation.
        const entry = state.bot(botId);
        if (entry) state.update(botId, entry.actorId, next => { next.retirePending = true; });
        return;
      }
      if (actor.homeDeviceId !== self) return;
      state.update(botId, actor.id, entry => { entry.retirePending = true; });
      await retireOwned(actor, 'foreground');
    },

    async retireHere(botId, expectedActorId) {
      const actor = actorOf(botId);
      if (!live() || !input.selfDeviceId || !actor || actor.id !== expectedActorId
        || actor.homeDeviceId !== input.selfDeviceId || !runtime.installConfirmed(botId) || runtime.isShadowed(botId)
        || autoPending.has(botId) || materializing.has(botId) || repairing.has(botId)) return false;
      return retireActor(actor, 'foreground', true);
    },

    isShadowed: botId => state.isDemoted(botId) || installOwner(botId) === 'other',
    installConfirmed: botId => installOwner(botId) === 'mine',
    shadowIds: () => [...new Set([...state.demotedBotIds(),
      ...[...installs].flatMap(([botId, value]) => value.owner === 'other' ? [botId] : [])])].sort(),

    dispose() {
      handingOverActors.clear();
      repairDrafts.clear();
      disposed = true;
      aborts.abort();
      uploads.dispose(); mirrors.dispose(); unsubscribe?.();
      if (active === runtime) active = null;
    },
  };
  active = runtime;
  // First pass soon after start; later passes follow the intervals and local changes.
  if (input.initialKick !== false) { uploads.kick(); mirrors.kick(); }
  return runtime;
}
