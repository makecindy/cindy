import { createLogger } from '../logger.js';
import { imText } from '../im/shared/imText.js';
import { createHash, randomUUID } from 'node:crypto';
import { and, desc, eq, gte, isNull, sql } from 'drizzle-orm';
import type { Schedule } from '@cindy/maker-scheduler';
import { getCurrentDbClientSnapshot } from '../localDb/client/current.js';
import { botProfiles, botSessionLinks, imBindings, messages, sessions } from '../localDb/schema.js';
import { activeOwnerScopeKey, isAppSessionBoundaryPending } from '../appSessionState.js';
import { isCompanionShadowed } from '../companion-cloud/homes.js';
import { scheduledOfficialChannel, type ScheduledFeishuChannel } from '../hook-control/taskCards.js';
import { scheduledPersonalChannel } from '../im/feishu/personalCards.js';
import { operateTaskCard } from '../im/feishu/taskCards.js';
import { ownScheduledFeishuRun } from '../im/feishu/scheduledCardTurn.js';
import { deliveryFingerprint, deliverySummary, readScheduleGrant, reasonOf, readRunDeliveries, saveRunDelivery, writeScheduleGrant, type RunDelivery } from './feishuDeliveryStore.js';

export type FeishuPlanActor = 'desktop' | { sessionId: string; conversation: string; channel: 'official' | 'personal'; check(): boolean };
function currentAccount() {
  const owner = getCurrentDbClientSnapshot();
  if (!owner || isAppSessionBoundaryPending()) throw new Error('CARD_ACCOUNT_CHANGED');
  const check = () => {
    if (owner !== getCurrentDbClientSnapshot() || isAppSessionBoundaryPending()) throw new Error('CARD_ACCOUNT_CHANGED');
  };
  return { db: owner.client.drizzle, check };
}
async function resolveTarget(schedule: Schedule) {
  const id = schedule.targetSessionId;
  if (!id) return;
  const { db, check } = currentAccount();
  const [row] = await db.select({ source: sessions.source, channel: sessions.imChannel,
    appId: sessions.feishuBotAppId, lane: sessions.feishuOpenId, dir: sessions.workingDir, status: sessions.status,
    linkedAt: botSessionLinks.createdAt, role: botSessionLinks.role, botId: botSessionLinks.botId, routeKey: botSessionLinks.routeKey,
  }).from(sessions).leftJoin(botSessionLinks, and(eq(botSessionLinks.sessionId, sessions.id), isNull(botSessionLinks.archivedAt)))
    .where(eq(sessions.id, id)).limit(1);
  check();
  if (!row || row.status === 'deleted') return;
  const feishuTask = row.source === 'feishu' || row.channel === 'feishu' || row.routeKey?.startsWith('im:feishu:');
  if (row.botId) {
    const [profile] = await db.select({ status: botProfiles.status }).from(botProfiles).where(eq(botProfiles.id, row.botId)).limit(1);
    check();
    if (profile?.status !== 'active' || isCompanionShadowed(row.botId)) return feishuTask ? { channel: undefined, check } : undefined;
  }
  const link = row.botId && row.role ? { botId: row.botId, role: row.role, routeKey: row.routeKey } : undefined;
  const official = row.dir ? scheduledOfficialChannel(id, row.dir, link) : undefined;
  const attached = await db.select({ app: imBindings.botContextId, lane: imBindings.userId, attachedAt: imBindings.attachedAt })
    .from(imBindings).where(and(eq(imBindings.targetSessionId, id), eq(imBindings.channel, 'feishu'))).limit(2);
  check();
  const personal = scheduledPersonalChannel(attached[0]?.app ?? row.appId, attached[0]?.lane ?? row.lane,
    link);
  if (!attached.length && row.appId && row.lane && !row.botId) {
    const [takeover] = await db.select({ target: imBindings.targetSessionId }).from(imBindings)
      .where(and(eq(imBindings.channel, 'feishu'), eq(imBindings.botContextId, row.appId), eq(imBindings.userId, row.lane))).limit(1);
    check();
    if (takeover && takeover.target !== id) return { channel: undefined, check };
  }
  if (personal) Object.assign(personal, { bindingGeneration: attached[0]?.attachedAt ?? row.linkedAt ?? undefined });
  const channel = attached.length > 1 || (official && personal) ? undefined : official ?? personal;
  if (channel || attached.length || feishuTask)
    return { channel, check };
}
async function destinationName(id: string, channel: ScheduledFeishuChannel) {
  const { group, conversation } = channel.route;
  if (!group) return [imText('scheduler.feishuDelivery.owner'), channel.botName?.slice(0, 128)].filter(Boolean).join(' · ');
  const { db, check } = currentAccount();
  const official = channel.route.channel === 'official';
  const name = official ? sql<string>`json_extract(${messages.agentMeta}, '$.hookSource.channelName')`
    : sql<string>`json_extract(${messages.agentMeta}, '$.imSource.origin.chat.name')`;
  const source = official ? sql`json_extract(${messages.agentMeta}, '$.hookSource.im')`
    : sql`json_extract(${messages.agentMeta}, '$.imSource.im')`;
  const [last] = await db.select({ name }).from(messages).where(and(eq(messages.sessionId, id), eq(messages.role, 'user'),
    sql`json_valid(${messages.agentMeta})`, sql`${source} in ('feishu','lark')`, sql`length(${name}) > 0`,
    channel.bindingGeneration ? gte(messages.createdAt, channel.bindingGeneration) : undefined)).orderBy(desc(messages.createdAt)).limit(1);
  check();
  const parts = conversation.split(':');
  const topic = parts[1] === 'topic' ? (parts[3] !== parts[4] && parts[4]) : conversation.split('/')[2];
  return last?.name ? last.name.slice(0, 128) + (topic ? ' · ' + imText('scheduler.feishuDelivery.topic') + ' …' + topic.slice(-6) : '') : undefined;
}
const log = createLogger('scheduled-feishu-delivery');
function confirmationToken(fingerprint: string) {
  return createHash('sha256').update(JSON.stringify([activeOwnerScopeKey(), fingerprint])).digest('hex');
}
export async function feishuDeliveryPreview(schedule: Schedule) {
  const target = await resolveTarget(schedule);
  const grant = readScheduleGrant(schedule.id);
  if (!target?.channel) return target || grant ? { state: 'unavailable' as const } : null;
  const { route } = target.channel;
  const fingerprint = deliveryFingerprint(schedule, route, target.channel.bindingGeneration);
  const name = await destinationName(schedule.targetSessionId!, target.channel);
  target.check();
  return { state: grant?.fingerprint === fingerprint ? 'authorized' as const : 'confirm' as const, name, token: name ? confirmationToken(fingerprint) : undefined };
}
export async function confirmFeishuDelivery(schedule: Schedule, token: string) {
  const target = await resolveTarget(schedule);
  if (!target?.channel) throw new Error('CARD_ROUTE_CHANGED');
  const fingerprint = deliveryFingerprint(schedule, target.channel.route, target.channel.bindingGeneration);
  if (confirmationToken(fingerprint) !== token) throw new Error('CARD_ROUTE_CHANGED');
  await writeScheduleGrant(schedule.id, fingerprint, target.check);
}
/** Invoked only around an explicit local UI or a verified owner mutation; engine bookkeeping never grants access. */
export async function authorizeSavedSchedule(schedule: Schedule, actor: FeishuPlanActor) {
  if (!actor || !schedule.targetSessionId || actor !== 'desktop' && (!actor.check() || actor.sessionId !== schedule.targetSessionId)) return;
  try {
    const target = await resolveTarget(schedule);
    if (!target?.channel) return;
    const { route } = target.channel;
    if (actor !== 'desktop' && (actor.channel !== route.channel || actor.conversation !== route.conversation)) return;
    await writeScheduleGrant(schedule.id, deliveryFingerprint(schedule, route, target.channel.bindingGeneration), () => {
      target.check();
      if (actor !== 'desktop' && !actor.check()) throw new Error('CARD_ROUTE_CHANGED');
    });
  } catch {
    // The plan has already been saved. A grant failure must not invite creating the plan twice.
    log.warn('Scheduled Feishu delivery could not be authorized; confirmation remains available in plan details.');
  }
}
export async function beginScheduledFeishuDelivery(schedule: Schedule, runId: string, signal: AbortSignal,
  load: () => Promise<Schedule | null>, assertLauncher?: () => void) {
  // Startup/shutdown can have no database owner. The scheduler retains its own
  // lifecycle errors; there is no authenticated transport to consult here.
  function desktopOnly() {
    const release = ownScheduledFeishuRun(runId, { sessionId: schedule.targetSessionId!, async card() {
      throw new Error('CARD_SCOPE_UNAVAILABLE');
    } });
    return { release, finish: async () => undefined };
  }
  if (!getCurrentDbClientSnapshot()) return desktopOnly();
  const account = currentAccount();
  function owner() { account.check(); assertLauncher?.(); }
  owner();
  const initial = await resolveTarget(schedule);
  owner();
  const grant = readScheduleGrant(schedule.id);
  if (!initial && !grant) {
    // A stale personal-channel listener must not forward a desktop-only run after detach.
    return desktopOnly();
  }
  const channel = initial?.channel;
  const fingerprint = channel && deliveryFingerprint(schedule, channel.route, channel.bindingGeneration);
  const approved = !!grant && !!fingerprint && grant.fingerprint === fingerprint;
  const report: RunDelivery = { ...readRunDeliveries()(runId) };
  let cardInFlight = false;
  async function check() {
    owner();
    if (signal.aborted) throw new Error('CARD_ROUTE_CHANGED');
    if (!approved || !channel) throw new Error('CARD_SCHEDULE_NEEDS_CONFIRMATION');
    const current = await load();
    if (!current || current.targetSessionId !== schedule.targetSessionId) throw new Error('CARD_SCHEDULE_NEEDS_CONFIRMATION');
    const live = await resolveTarget(current);
    owner();
    if (signal.aborted || !live?.channel || deliveryFingerprint(current, live.channel.route, live.channel.bindingGeneration) !== fingerprint ||
        readScheduleGrant(schedule.id)?.generation !== grant?.generation) throw new Error('CARD_SCHEDULE_NEEDS_CONFIRMATION');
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
      const caller = channel!.caller(requestId, async () => { await check(); checkTurn(); });
      const output = await operateTaskCard(schedule.targetSessionId!, { ...caller, assertCurrent() {
        owner(); checkTurn(); caller.assertCurrent();
      }, async apply(state, request, save) {
        await check(); checkTurn();
        // Save the logical operation before touching the transport. Its card ledger checks the exact payload on replay.
        report.pending = { operationId, requestId: request.requestId };
        await saveRunDelivery(runId, { ...report, card: 'UNKNOWN' }, owner);
        await check(); checkTurn();
        await caller.apply(state, request, save);
      } }, { ...input, operationId });
      delete report.pending;
      if (replay || !report.card) report.card = 'sent';
      await saveRunDelivery(runId, report, owner);
      return output;
    } catch (err) {
      // A rejected retry cannot establish the result of the previous attempt.
      report.card = replay ? 'UNKNOWN' : reasonOf(err);
      if (report.card !== 'UNKNOWN') delete report.pending;
      await saveRunDelivery(runId, report, owner);
      throw err;
    } finally { cardInFlight = false; }
  } });
  return { release, async finish(text: string) {
    if (text.trim() && report.text !== 'sent' && report.text !== 'UNKNOWN') {
      try {
        await check();
        await saveRunDelivery(runId, { ...report, text: 'UNKNOWN' }, owner);
        await check();
        await channel!.sendText(text, 'schedule-' + runId, check);
        report.text = 'sent';
      } catch (err) { report.text = reasonOf(err); }
    } else if (!approved && !report.text && !report.card) report.text = 'CONFIRM';
    if (!report.text && !report.card) return;
    await saveRunDelivery(runId, report, owner);
    // The runner retains its own execution error. An acknowledged text fallback adds no delivery error.
    if (report.text === 'sent' && (report.card === 'CARD_SCHEDULE_UNSUPPORTED' || report.card === 'UNSUPPORTED')) return;
    if (approved && Object.values(report).some(code => code !== 'sent')) return deliverySummary(report);
  } };
}
