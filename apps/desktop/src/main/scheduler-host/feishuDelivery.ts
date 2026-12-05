import { readChannelToolScope } from '../im/shared/channelToolScope.js';
import { bindingStore } from '../im/binding.js';
import type { SessionRowSnapshot } from '../localDb/sessionDispatchSnapshot.js';
import { createLogger } from '../logger.js';
import { projectOutboundImText } from '../im/shared/outboundRichAnswer.js';
import { imText } from '../im/shared/imText.js';
import { createHash, randomUUID } from 'node:crypto';
import { and, desc, eq, gte, isNull, sql } from 'drizzle-orm';
import type { Schedule } from '@cindy/maker-scheduler';
import { getCurrentDbClientSnapshot } from '../localDb/client/current.js';
import { botProfiles, botSessionLinks, imBindings, messages, schedules, sessions } from '../localDb/schema.js';
import { activeOwnerScopeKey, isAppSessionBoundaryPending } from '../appSessionState.js';
import { isCompanionShadowed } from '../companion-cloud/homes.js';
import { hasOfficialBoundTask, scheduledOfficialChannel, type ScheduledFeishuChannel } from '../hook-control/taskCards.js';
import { hasPersonalScheduledTarget, scheduledPersonalChannel } from '../im/feishu/personalCards.js';
import { operateTaskCard } from '../im/feishu/taskCards.js';
import { ownScheduledFeishuRun } from '../im/feishu/scheduledCardTurn.js';
import { deliveryFingerprint, deliverySummary, grantForTarget, readScheduleGrant, reasonOf, readRunDeliveries, saveRunDelivery, writeScheduleGrant, type DeliveryReason, type RunDelivery } from './feishuDeliveryStore.js';

export type FeishuPlanActor = 'desktop' | { sessionId: string; conversation: string; channel: 'official' | 'personal'; check(): boolean };
function currentAccount() {
  const owner = getCurrentDbClientSnapshot();
  if (!owner || isAppSessionBoundaryPending()) throw new Error('CARD_ACCOUNT_CHANGED');
  const check = () => {
    if (owner !== getCurrentDbClientSnapshot() || isAppSessionBoundaryPending()) throw new Error('CARD_ACCOUNT_CHANGED');
  };
  return { db: owner.client.drizzle, check };
}
/** One indexed lookup for the task, companion and plan versions. Re-check these small
 * facts before sending; reconstruct the destination only at admission or reconnection. */
function officialTarget(schedule: Schedule, account: ReturnType<typeof currentAccount>) {
  const { db, check } = account;
  const id = schedule.targetSessionId!;
  const read = async () => {
    const rows = await db.select({ dir: sessions.workingDir, status: sessions.status, botId: botSessionLinks.botId,
      routeKey: botSessionLinks.routeKey, linkedAt: botSessionLinks.createdAt, profile: botProfiles.status,
      personal: imBindings.botContextId, target: schedules.targetSessionId,
      revision: schedules.scheduleRevision, updatedAt: schedules.updatedAt,
    }).from(sessions)
      .leftJoin(botSessionLinks, and(eq(botSessionLinks.sessionId, sessions.id), isNull(botSessionLinks.archivedAt)))
      .leftJoin(botProfiles, eq(botProfiles.id, botSessionLinks.botId))
      .leftJoin(imBindings, and(eq(imBindings.targetSessionId, sessions.id), eq(imBindings.channel, 'feishu')))
      .leftJoin(schedules, eq(schedules.id, schedule.id))
      .where(eq(sessions.id, id)).limit(2);
    check();
    const row = rows.length === 1 && rows[0];
    if (!row || !row.dir || row.status === 'deleted' || row.personal || row.botId &&
        (row.profile !== 'active' || isCompanionShadowed(row.botId))) throw new Error('CARD_ROUTE_CHANGED');
    return row;
  };
  return read().then(row => ({
    channel: () => scheduledOfficialChannel(id, row.dir!, row.botId ? { botId: row.botId, routeKey: row.routeKey } : undefined),
    async version() {
      const now = await read();
      if (now.target !== id || now.dir !== row.dir || now.botId !== row.botId ||
          now.routeKey !== row.routeKey || now.linkedAt !== row.linkedAt) throw new Error('CARD_ROUTE_CHANGED');
      return [now.revision, now.updatedAt].join('/');
    },
    check,
  }));
}
async function destinationName(id: string, channel: ScheduledFeishuChannel) {
  const { group, conversation } = channel.route;
  if (!group) return [imText('scheduler.feishuDelivery.owner'), channel.botName?.slice(0, 128)].filter(Boolean).join(' · ');
  const { db, check } = currentAccount();
  const name = sql<string>`json_extract(${messages.agentMeta}, '$.hookSource.channelName')`;
  const source = sql`json_extract(${messages.agentMeta}, '$.hookSource.im')`;
  const [last] = await db.select({ name }).from(messages).where(and(eq(messages.sessionId, id), eq(messages.role, 'user'),
    sql`json_valid(${messages.agentMeta})`, sql`${source} in ('feishu','lark')`, sql`length(${name}) > 0`,
    channel.bindingGeneration ? gte(messages.createdAt, channel.bindingGeneration) : undefined)).orderBy(desc(messages.createdAt)).limit(1);
  check();
  const parts = conversation.split(':');
  const topic = parts[1] === 'topic' && parts[3] !== parts[4] && parts[4];
  return last?.name ? last.name.slice(0, 128) + (topic ? ' · ' + imText('scheduler.feishuDelivery.topic') + ' …' + topic.slice(-6) : '') : undefined;
}
const log = createLogger('scheduled-feishu-delivery');
function confirmationToken(fingerprint: string) {
  return createHash('sha256').update(JSON.stringify([activeOwnerScopeKey(), fingerprint])).digest('hex');
}
export async function feishuDeliveryPreview(schedule: Schedule) {
  const grant = grantForTarget(schedule);
  if (!schedule.targetSessionId || !hasOfficialBoundTask(schedule.targetSessionId)) return grant ? { state: 'unavailable' as const } : null;
  const target = await officialTarget(schedule, currentAccount());
  const channel = target.channel();
  if (!channel) return { state: 'unavailable' as const };
  const fingerprint = deliveryFingerprint(schedule, channel.route, channel.bindingGeneration);
  const name = await destinationName(schedule.targetSessionId, channel) ??
    imText('scheduler.feishuDelivery.boundConversation', { name: schedule.name });
  target.check();
  return { state: grant?.fingerprint === fingerprint ? 'authorized' as const : 'confirm' as const, name, token: confirmationToken(fingerprint) };
}
export async function confirmFeishuDelivery(schedule: Schedule, token: string) {
  if (!schedule.targetSessionId || !hasOfficialBoundTask(schedule.targetSessionId)) throw new Error('CARD_ROUTE_CHANGED');
  const target = await officialTarget(schedule, currentAccount());
  const channel = target.channel();
  if (!channel) throw new Error('CARD_ROUTE_CHANGED');
  const fingerprint = deliveryFingerprint(schedule, channel.route, channel.bindingGeneration);
  if (confirmationToken(fingerprint) !== token) throw new Error('CARD_ROUTE_CHANGED');
  channel.assertCurrent();
  await writeScheduleGrant(schedule.id, fingerprint, () => { target.check(); channel.assertCurrent(); }, schedule.targetSessionId);
}
export function captureFeishuPlanOwner(context: { sessionId?: string; sessionInstanceId?: string }, current = () => true) {
  const { sessionId, sessionInstanceId } = context;
  const scope = readChannelToolScope({ sessionId, sessionInstanceId });
  if (!current() || !sessionId || !scope?.requesterIsOwner ||
      !(scope.channel === 'feishu' || scope.channel === 'hook' && scope.hookSource === 'feishu')) return;
  const actor = { sessionId, conversation: scope.laneUserId,
    channel: scope.channel === 'feishu' ? 'personal' as const : 'official' as const,
    check: () => current() && readChannelToolScope({ sessionId, sessionInstanceId }) === scope };
  return (plan: Schedule) => authorizeSavedSchedule(plan, actor);
}

/** Invoked only around an explicit local UI or a verified owner mutation; engine bookkeeping never grants access. */
export async function authorizeSavedSchedule(schedule: Schedule, actor: FeishuPlanActor) {
  if (!actor || !schedule.targetSessionId || actor !== 'desktop' && (!actor.check() || actor.sessionId !== schedule.targetSessionId)) return;
  try {
    if (!hasOfficialBoundTask(schedule.targetSessionId)) return;
    const target = await officialTarget(schedule, currentAccount());
    const channel = target.channel();
    if (!channel) return;
    const { route } = channel;
    if (actor !== 'desktop' && (actor.channel !== route.channel || actor.conversation !== route.conversation)) return;
    await writeScheduleGrant(schedule.id, deliveryFingerprint(schedule, route, channel.bindingGeneration), () => {
      target.check(); channel.assertCurrent();
      if (actor !== 'desktop' && !actor.check()) throw new Error('CARD_ROUTE_CHANGED');
    }, schedule.targetSessionId);
  } catch {
    // The plan has already been saved. A grant failure must not invite creating the plan twice.
    log.warn('Scheduled Feishu delivery could not be authorized; confirmation remains available in plan details.');
  }
}
export function scheduledFeishuTarget(schedule: Schedule, row: SessionRowSnapshot | null): 'official' | 'personal' | undefined {
  const id = schedule.targetSessionId;
  if (!id) return;
  if (hasOfficialBoundTask(id)) return 'official';
  if (row?.source === 'feishu' || row?.companion?.channel === 'feishu' ||
      bindingStore.findByTarget(id)?.channel === 'feishu' || hasPersonalScheduledTarget(id)) return 'personal';
  if (grantForTarget(schedule)) return 'official';
}
export async function beginScheduledFeishuDelivery(schedule: Schedule, runId: string, signal: AbortSignal,
  load: () => Promise<Schedule | null>, kind: 'official' | 'personal', assertLauncher?: () => void) {
  const id = schedule.targetSessionId!;
  const snapshot = getCurrentDbClientSnapshot();
  const owner = () => {
    if (!snapshot || snapshot !== getCurrentDbClientSnapshot() || isAppSessionBoundaryPending()) throw new Error('CARD_ACCOUNT_CHANGED');
    assertLauncher?.();
  };
  const official = kind === 'official';
  const grant = official && snapshot ? grantForTarget(schedule) : undefined;
  const personalBinding = official ? undefined : bindingStore.findByTarget(id);
  let target: Awaited<ReturnType<typeof officialTarget>> | undefined;
  let prepareError: unknown;
  if (official) {
    try { owner(); target = await officialTarget(schedule, currentAccount()); }
    catch (err) { prepareError = err; }
  }
  let channel: ScheduledFeishuChannel | undefined;
  let version: string | undefined;
  let expectedFingerprint: string | undefined;
  // A takeover replaced while a run is queued no longer owns this run's destination.
  const checkPersonalBinding = () => {
    if (bindingStore.findByTarget(id) !== personalBinding || hasOfficialBoundTask(id)) throw new Error('CARD_ROUTE_CHANGED');
  };
  let personal: ReturnType<typeof scheduledPersonalChannel>;
  if (!official) {
    try { personal = scheduledPersonalChannel(id); } catch (err) { prepareError = err; }
  }
  let initialChannel: ScheduledFeishuChannel | undefined;
  try { initialChannel = target?.channel(); } catch (err) { prepareError = err; }
  // An ungranted plan whose target cannot be resolved stays local.
  // Keep the card entry scoped to this run so the model receives the authorization error.
  if (official && !grant && prepareError) {
    return {
      release: ownScheduledFeishuRun(runId, {
        sessionId: id,
        async card() { throw new Error('CARD_SCHEDULE_NEEDS_CONFIRMATION'); },
      }),
      finish: async () => undefined,
    };
  }
  const report: RunDelivery = snapshot ? { ...readRunDeliveries()(runId) } : {};
  // A resumed run may have a recorded refusal without an operation ID. A new
  // operation cannot establish that the earlier card was delivered.
  const failures = new Map<string | undefined, DeliveryReason>();
  if (report.card && report.card !== 'sent' && report.card !== 'UNKNOWN') failures.set(undefined, report.card);
  function cardOutcome() {
    let fallback: DeliveryReason | 'sent' = 'sent';
    for (const reason of failures.values()) {
      if (reason !== 'UNSUPPORTED' && reason !== 'CARD_SCHEDULE_UNSUPPORTED') return reason;
      fallback = reason;
    }
    return fallback;
  }
  let cardInFlight = false;
  const approved = !!grant && (!initialChannel ||
    grant.fingerprint === deliveryFingerprint(schedule, initialChannel.route, initialChannel.bindingGeneration));
  async function check() {
    if (prepareError) throw new Error('CARD_CONNECTION_UNAVAILABLE');
    owner();
    if (signal.aborted) throw new Error('CARD_ROUTE_CHANGED');
    if (!official) {
      checkPersonalBinding();
      const [current] = await snapshot!.client.drizzle.select({ target: schedules.targetSessionId }).from(schedules)
        .where(eq(schedules.id, schedule.id)).limit(1);
      owner();
      checkPersonalBinding();
      if (signal.aborted || current?.target !== id) throw new Error('CARD_ROUTE_CHANGED');
      return;
    }
    if (!approved || !grant || readScheduleGrant(schedule.id)?.generation !== grant.generation) throw new Error('CARD_SCHEDULE_NEEDS_CONFIRMATION');
    channel ??= target?.channel();
    if (!channel || !target) throw new Error('CARD_CONNECTION_UNAVAILABLE');
    channel.assertCurrent();
    const latestVersion = await target.version();
    if (version !== latestVersion) {
      expectedFingerprint ??= deliveryFingerprint(schedule, channel.route, channel.bindingGeneration);
      const current = await load();
      if (!current || current.targetSessionId !== id || grant.fingerprint !== expectedFingerprint ||
          deliveryFingerprint(current, channel.route, channel.bindingGeneration) !== expectedFingerprint)
        throw new Error('CARD_SCHEDULE_NEEDS_CONFIRMATION');
      version = latestVersion;
    }
    owner();
    if (signal.aborted) throw new Error('CARD_ROUTE_CHANGED');
    channel.assertCurrent();
  }
  async function record() {
    try { await saveRunDelivery(runId, report, owner); }
    catch { log.warn('Could not record the scheduled Feishu delivery outcome.'); }
  }
  const release = ownScheduledFeishuRun(runId, { sessionId: schedule.targetSessionId!, async card(input, checkTurn) {
    // Serialize admission to a logical create; never replay an ambiguous send with a fresh card ID.
    if (cardInFlight) throw new Error('CARD_OPERATION_PENDING');
    cardInFlight = true;
    const operationId = createHash('sha256').update(JSON.stringify([runId, input.operationId])).digest('hex');
    const pending = report.pending;
    const replay = report.card === 'UNKNOWN';
    const requestId = replay && pending ? pending.requestId : 'bound:' + randomUUID();
    try {
      if (replay && pending?.operationId !== operationId) throw new Error('CARD_DELIVERY_UNKNOWN');
      await check(); checkTurn();
      if (!official) personal ??= scheduledPersonalChannel(id);
      const active = official ? channel : personal?.();
      if (!active) throw new Error('CARD_SCOPE_UNAVAILABLE');
      const caller = active.caller(requestId, async () => { await check(); checkTurn(); });
      const output = await operateTaskCard(schedule.targetSessionId!, { ...caller, assertCurrent() {
        owner(); checkTurn();
        if (!official) checkPersonalBinding();
        caller.assertCurrent();
      }, async apply(state, request, save) {
        await check(); checkTurn();
        // Save the logical operation before touching the transport. Its card ledger checks the exact payload on replay.
        report.pending = { operationId, requestId: request.requestId };
        await saveRunDelivery(runId, { ...report, card: 'UNKNOWN' }, owner);
        await check(); checkTurn();
        await caller.apply(state, request, save);
      } }, { ...input, operationId });
      delete report.pending;
      failures.delete(operationId);
      report.card = cardOutcome();
      await record();
      return output;
    } catch (err) {
      // A rejected retry cannot establish the result of the previous attempt.
      const reason = reasonOf(err);
      // The official service can lose the binding after Feishu has accepted the create.
      if (replay || reason === 'UNKNOWN' || (official && report.pending && reason === 'CARD_UNAVAILABLE')) {
        report.card = 'UNKNOWN';
      } else {
        delete report.pending;
        failures.set(operationId, reason);
        report.card = cardOutcome();
      }
      await record();
      throw err;
    } finally { cardInFlight = false; }
  } });
  return { release, async finish(text: string, silent = false) {
    // The personal IM listener already forwards text, errors and files, including older plans.
    if (!official) return report.card && report.card !== 'sent' ? deliverySummary(report) : undefined;
    if (silent) {
      report.text = 'SILENT'; await record();
      return report.card && report.card !== 'sent' ? deliverySummary(report) : undefined;
    }
    if (text.trim() && report.text !== 'sent' && report.text !== 'UNKNOWN') {
      try {
        await check();
        const outbound = projectOutboundImText(text, { final: true, hideLocalImages: true });
        const message = outbound.trim() ? outbound : imText('richAnswer.incomplete');
        await saveRunDelivery(runId, { ...report, text: 'UNKNOWN' }, owner);
        await check();
        await channel!.sendText(message, 'schedule-' + runId, check);
        report.text = 'sent';
      } catch (err) { report.text = reasonOf(err); }
    } else if (prepareError && !report.text) report.text = 'CONNECTION';
    else if (!approved && !report.text && !report.card) report.text = 'CONFIRM';
    if (!report.text && !report.card) return;
    await record();
    // The runner retains its own execution error. An acknowledged text fallback adds no delivery error.
    if (report.text === 'sent' && (report.card === 'CARD_SCHEDULE_UNSUPPORTED' || report.card === 'UNSUPPORTED')) return;
    if (approved && Object.values(report).some(code => code !== 'sent')) return deliverySummary(report);
  } };
}
