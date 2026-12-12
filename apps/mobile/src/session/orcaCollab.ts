import { i18n } from '@/i18n';
import { orcaMessageTitle } from '@/session/messageSourceLabels';

export interface OrcaCollabCard {
  variant: 'dispatch' | 'report' | 'lead';
  title: string;
  body: string;
}

function normalizeToolName(toolName: string): string {
  return toolName.replace(/^mcp__/, 'mcp:').replace(/__/g, ':');
}

export function classifyOrcaDispatchTool(toolName: string): 'create' | 'create-batch' | 'send' | null {
  const normalized = normalizeToolName(toolName);
  if (normalized === 'create_worker' || normalized.endsWith(':create_worker')) return 'create';
  if (normalized === 'create_workers' || normalized.endsWith(':create_workers')) return 'create-batch';
  if (normalized === 'send_to_worker' || normalized.endsWith(':send_to_worker')) return 'send';
  return null;
}

export function buildOrcaDispatchCard(toolName: string, input: unknown): OrcaCollabCard | null {
  const kind = classifyOrcaDispatchTool(toolName);
  if (!kind) return null;
  const record = readRecord(input);

  if (kind === 'create-batch') {
    const workers = Array.isArray(record?.workers) ? record.workers : [];
    const summaries = workers.map((value, index) => {
      const worker = readRecord(value);
      const label = readString(worker?.label) ?? readString(worker?.role) ?? `worker ${index + 1}`;
      const task = readString(worker?.initial_task);
      return task ? i18n.t('interaction.collab.dispatchSummaryItem', { label, task }) : label;
    });
    return {
      variant: 'dispatch',
      title: workers.length > 0
        ? i18n.t('interaction.collab.batchTitle', { count: workers.length })
        : i18n.t('interaction.collab.batchTitleGeneric'),
      body: summaries.length > 0 ? summaries.join('\n') : i18n.t('interaction.collab.batchBodyFallback'),
    };
  }

  if (kind === 'create') {
    const label = readString(record?.label);
    const role = readString(record?.role);
    const agent = readString(record?.agent);
    const task = readString(record?.initial_task);
    const who = label ?? role ?? 'worker';
    const meta = [role, agent].filter(Boolean).join(' · ');
    return {
      variant: 'dispatch',
      title: i18n.t('interaction.collab.dispatchTitle', { who }),
      body: task ?? (meta ? i18n.t('interaction.collab.dispatchRole', { meta }) : i18n.t('interaction.collab.dispatchBodyFallback')),
    };
  }

  const message = readString(record?.message);
  const target = readString(record?.target_session_id);
  return {
    variant: 'dispatch',
    title: i18n.t('interaction.collab.sendTitle'),
    body: message ?? (target ? `→ ${target}` : i18n.t('interaction.collab.sendBodyFallback')),
  };
}

export function parseOrcaPersistedMessage(
  content: unknown,
  senderLabel?: string,
  autoBridgeBatchCount?: number,
): OrcaCollabCard | null {
  const record = parseMaybeJsonObject(content);
  if (!record || (record.orcaSource !== 'worker' && record.orcaSource !== 'lead')) return null;
  const body = readString(record.content);
  return {
    variant: record.orcaSource === 'lead' ? 'lead' : 'report',
    title: orcaMessageTitle(record.orcaSource, senderLabel, autoBridgeBatchCount),
    body: body ?? i18n.t('interaction.collab.emptyMessageBody'),
  };
}

export function readOrcaPersistedSource(content: unknown): 'lead' | 'worker' | null {
  const record = parseMaybeJsonObject(content);
  return record?.orcaSource === 'lead' || record?.orcaSource === 'worker' ? record.orcaSource : null;
}

function readRecord(value: unknown): Record<string, unknown> | null {
  return value && typeof value === 'object' && !Array.isArray(value)
    ? value as Record<string, unknown>
    : null;
}

function parseMaybeJsonObject(value: unknown): Record<string, unknown> | null {
  if (typeof value === 'string') {
    try {
      return readRecord(JSON.parse(value));
    } catch {
      return null;
    }
  }
  return readRecord(value);
}

function readString(value: unknown): string | null {
  return typeof value === 'string' && value.trim().length > 0 ? value.trim() : null;
}
