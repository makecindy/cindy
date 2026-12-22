import type { AgentKind } from '@cindy/model-providers';

export const MODEL_HARNESS_COLOR: Readonly<Record<AgentKind, string>> = {
  'claude-code': 'var(--engine-badge-cc)',
  codex: 'var(--engine-badge-codex)',
  pi: 'var(--engine-badge-pi)',
};
