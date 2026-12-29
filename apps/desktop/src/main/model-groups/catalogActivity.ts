import { normalizeTurnUsageDetails } from '../../shared/turnUsageDetails.js';
import { activeOwnerScopeKey } from '../appSessionState.js';
import { getDbClient } from '../localDb/client/current.js';
import { getSelectedAppDefaultOverlay, getSelectedAppDefaultRoute } from '../maker-host/newMakerDefaultsCache.js';
import { peekSessionRouteChange } from '../maker-ipc/sessionRuntimeControl.js';
import { readModelGroupAlignmentBindings, targetMatchesPickedKey, type ModelGroupSessionBinding } from './sessionBindings.js';
import { safeProviderId, sourceRef, type CatalogQuery, type Facts } from './modelCatalog.js';

export async function catalogDefaults(sessionId: string) {
  const task = await getDbClient().queryOne<{ agentKind: string; model: string; providerId: string | null; agentDeviceId: string | null }>(
    'SELECT agent_kind AS agentKind, model, provider_id AS providerId, agent_device_id AS agentDeviceId FROM sessions WHERE id = ?', [sessionId]);
  const binding = (await readModelGroupAlignmentBindings()).get(sessionId);
  return { app: appDefault(), task: task ? { model: task.model, provider_id: safeProviderId(task.providerId),
    agent_kind: task.agentKind === 'cc' ? 'claude-code' : task.agentKind, provider_device_id: task.agentDeviceId ?? 'local',
    model_group: binding && targetMatchesPickedKey(binding.pickedKey, task) ? binding.selection.id : undefined } : null };
}

function appDefault() {
  const owner = activeOwnerScopeKey();
  const overlay = getSelectedAppDefaultOverlay(owner);
  const route = getSelectedAppDefaultRoute(owner);
  const group = overlay.modelGroupId ?? route?.modelGroup;
  if (group) return { model_group: group };
  if (overlay.pluginModel) return { plugin_model: overlay.pluginModel.modelId };
  return route ? { agent_kind: route.harness === 'claude' ? 'claude-code' : route.harness, model: route.model, provider_id: safeProviderId(route.providerId),
    provider_device_id: route.agentDeviceId ?? 'local', effort: route.effort } : { reason: 'default_unavailable' };
}

interface ActivityRow {
  id: string;
  agentKind: string;
  providerId: string | null;
  agentDeviceId: string | null;
  model: string;
  automated: number;
  at: number;
  details: string;
}

const MAX_ROWS = 600;

function summarizeActivity(rows: ActivityRow[], bindings: ReadonlyMap<string, ModelGroupSessionBinding>, since: number, now: number, scenario: CatalogQuery['scenario']) {
  const counts = new Map<string, { count: number; last_at: number; facts: Facts }>();
  const count = (facts: Facts, at: number) => {
    const key = JSON.stringify(facts);
    const item = counts.get(key) ?? { count: 0, last_at: at, facts };
    item.count++;
    item.last_at = Math.max(item.last_at, at);
    counts.set(key, item);
  };
  const seen = new Set<string>();
  const costs = new Map<string, number>();
  let tokens = 0;
  let samples = 0;
  let unattributedSamples = 0;
  for (const row of rows.slice(0, MAX_ROWS)) {
    const details = normalizeTurnUsageDetails(JSON.parse(row.details));
    if (!details) continue;
    samples++;
    const origin = row.automated ? 'automation' : 'unknown';
    if (!row.automated) unattributedSamples++;
    const agent = row.agentKind === 'cc' ? 'claude-code' : row.agentKind;
    const usage = details.perModelTokens?.length ? details.perModelTokens : [details];
    for (const part of usage) {
      const provider = part.providerId ?? details.providerId;
      const billing = part.billingSource ?? details.billingSource;
      if (billing === 'cindy-ai') tokens += part.inputTokens + part.outputTokens + part.cacheReadTokens + part.cacheCreateTokens;
      count({ evidence: 'metered', origin, agent_kind: agent, model: part.model ?? null,
        provider_id: safeProviderId(provider), billing }, row.at);
    }
    const actual = details.perModelCost?.length
      ? details.perModelCost.filter(c => (c.billingSource ?? details.billingSource) === 'cindy-ai').map(c => c.money)
      : details.billingSource === 'cindy-ai' ? details.actualAmounts ?? [] : [];
    for (const money of actual) {
      if (money.kind !== 'actual-cost' || money.approximate || money.amount <= 0) continue;
      costs.set(money.currency, (costs.get(money.currency) ?? 0) + money.amount);
    }
    if (seen.has(row.id)) continue;
    seen.add(row.id);
    const binding = bindings.get(row.id);
    const change = peekSessionRouteChange(row.id);
    const source = row.providerId ? sourceRef(row.agentDeviceId ?? 'local', row.providerId) : undefined;
    if (binding && binding.at >= since && binding.at <= now && targetMatchesPickedKey(binding.pickedKey, row)) {
      count({ evidence: 'route_binding', model_group: binding.selection.id, source, agent_kind: agent, model: row.model }, binding.at);
    }
    if (change?.by === 'user' && change.to.agentKind === agent && change.to.providerId === row.providerId && change.to.model === row.model
      && change.to.agentDeviceId === row.agentDeviceId && Date.parse(change.at) >= since && Date.parse(change.at) <= now) {
      count({ evidence: 'explicit_switch', source, model: row.model, agent_kind: agent }, Date.parse(change.at));
    }
  }
  const entries = [...counts.values()].sort((a, b) => b.count - a.count || b.last_at - a.last_at);
  const recent = [...entries].sort((a, b) => b.last_at - a.last_at)[0];
  const selected = new Set([recent, ...['explicit_switch', 'route_binding'].map(kind => entries.find(e => e.facts.evidence === kind)), ...entries]);
  return { from: since, to: now, scenario, scope: 'local_desktop_and_scheduler_excluding_shared', samples,
    unattributed_samples: unattributedSamples, incomplete: rows.length > MAX_ROWS || entries.length > 10, sparse: samples < 5,
    evidence: 'assistant_usage_rows_and_latest_confirmed_bindings_or_switches_only',
    frequent: [...selected].filter(e => e !== undefined).slice(0, 10).map(e => ({ ...e.facts, count: e.count, last_at: e.last_at })),
    cindy_ai_local: { tokens: tokens || null, actual_cost: costs.size ? Object.fromEntries(costs) : null,
      coverage: 'attributed_only_excludes_estimates' } };
}

const cachedActivity = new WeakMap<ReturnType<typeof getDbClient>, Map<string, { at: number; result: Facts }>>();

export async function catalogActivity(query: CatalogQuery, now: number): Promise<Facts> {
  const db = getDbClient();
  const cache = cachedActivity.get(db) ?? new Map<string, { at: number; result: Facts }>();
  const key = [query.scenario, query.days].join(':');
  const prior = cache.get(key);
  if (prior && prior.at <= now && now - prior.at < 30_000) return prior.result;
  const since = now - query.days * 86_400_000;
  const rows = await db.query<ActivityRow>(
    `SELECT s.id, s.provider_id AS providerId, s.agent_device_id AS agentDeviceId, s.model,
      COALESCE(m.agent_kind, 'unknown') AS agentKind,
      CASE WHEN json_extract(m.agent_meta, '$.origin.kind') IN ('scheduler','goal') THEN 1 ELSE 0 END AS automated,
      m.created_at AS at, json_extract(m.agent_meta, '$.turnUsageDetails') AS details
      FROM messages m INDEXED BY idx_messages_created_at JOIN sessions s ON s.id = m.session_id
      WHERE m.created_at BETWEEN ? AND ? AND m.role = 'assistant' AND m.rewind_at IS NULL
      AND CASE WHEN json_valid(m.agent_meta) THEN json_type(m.agent_meta, '$.turnUsageDetails') = 'object' ELSE 0 END
      AND s.status <> 'deleted' AND s.source IN ('desktop','scheduler') AND s.orca_role IS NOT 'worker'
      AND s.orca_remote_lead IS NULL AND s.remote_host_id IS NULL AND s.im_user_id IS NULL
      AND (? = 'all' OR s.workspace_kind = 'project')
      AND NOT EXISTS (SELECT 1 FROM shared_task_events e WHERE e.session_id = s.id)
      ORDER BY m.created_at DESC LIMIT ?`, [since, now, query.scenario, MAX_ROWS + 1]);
  const result = summarizeActivity(rows, await readModelGroupAlignmentBindings(), since, now, query.scenario);
  cache.set(key, { at: now, result });
  cachedActivity.set(db, cache);
  return result;
}
