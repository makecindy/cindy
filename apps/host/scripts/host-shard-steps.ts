import type { HostPlatform } from './host-shard-plan.ts';

export const hostShardSteps: { step: string; shard: number; ms: Partial<Record<HostPlatform, number>> }[] = [
  { step: 'Host acceptance - lifecycle', shard: 1, ms: { ubuntu: 87_000, macos: 93_000 } },
  { step: 'Typecheck Host', shard: 1, ms: { ubuntu: 41_000 } },
  { step: 'Prepare channel comparison and report directory', shard: 2, ms: { ubuntu: 1_000 } },
  { step: 'Check Host channel coverage invariants', shard: 2, ms: { ubuntu: 98_000 } },
  { step: 'Upload current Host channel inventory', shard: 2, ms: { ubuntu: 1_000 } },
  { step: 'Link current Host channel inventory', shard: 2, ms: { ubuntu: 1_000 } },
  { step: 'Host acceptance - provider configuration', shard: 3, ms: { ubuntu: 4_000, macos: 5_000, windows: 6_000 } },
  { step: 'Host acceptance - IPC route', shard: 4, ms: { ubuntu: 34_000, macos: 52_000, windows: 42_000 } },
  { step: 'Run Host companion integration', shard: 5, ms: { ubuntu: 32_000, macos: 38_500, windows: 47_000 } },
  { step: 'Load Host acceptance scripts (imports only)', shard: 6, ms: { ubuntu: 74_000 } },
  { step: 'Host acceptance - scheduler runtime', shard: 6, ms: { ubuntu: 65_000, macos: 71_000, windows: 83_000 } },
];
