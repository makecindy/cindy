import type { Message, Session } from '../../../src/renderer/lib/ccAgent.types';

const context = JSON.parse(document.getElementById('ui-page-context')!.textContent!);
const historyRows = context.data?.historyRows ?? 300;
if (!Number.isInteger(historyRows) || historyRows < 300 || historyRows > 10000) throw Error('Invalid benchmark history size');
export const workload = { historyRows: Number(historyRows), scrollSteps: 24, scrollStepPx: 1400, increments: 24, intervalMs: 16 };
export const targets = ['alpha', 'beta'] as const;

export function sessionId(target: string) {
  return `fixture-session-${target}`;
}

export function firstLine(target: string, index: number) {
  return `Fixture ${target} record ${index}.`;
}

export const profiles = targets.map(target => ({
  id: target, name: `Fixture ${target}`, status: 'active', enabled: true, unreadCount: 0,
  sessions: [{ id: sessionId(target), kind: 'chat', role: 'canonical', status: 'active' }],
}));

export const sessions = targets.map((target): Session => ({
  id: sessionId(target), userId: 'synthetic-owner', title: `Fixture ${target}`,
  workingDir: null, workspaceKind: 'dialogue', status: 'active', agentKind: 'codex', source: 'desktop',
  model: 'fixture-chat', providerId: 'openai', effort: 'medium', permissionMode: 'auto',
  sdkSessionId: null, totalCostUsd: 0, totalTokenUsage: 0, contextTokens: 0, contextWindow: 0,
  fastMode: false, clearedAt: null, pinnedAt: null, userSendAt: null, extraDirs: [],
  createdAt: '2026-01-01T00:00:00.000Z', updatedAt: '2026-01-01T00:00:00.000Z',
}));

export const histories = new Map(targets.map(target => [sessionId(target),
  Array.from({ length: workload.historyRows }, (_, i): Message => ({
    id: `fixture-${target}-${i + 1}`, clientId: `fixture-${target}-${i + 1}`,
    sessionId: sessionId(target), role: i % 2 ? 'assistant' : 'user', toolUseId: null, agentMeta: null,
    content: `${firstLine(target, i + 1)}\n\n**Fixed content** with \`inline code\` and a second paragraph for the transcript.`,
    createdAt: new Date(1767225600000 + i * 1000).toISOString(),
  })),
]));
