export type HostPlatform = 'ubuntu' | 'macos' | 'windows';

export const hostPlatforms: HostPlatform[] = ['ubuntu', 'macos', 'windows'];
export const hostTestWorkers: Record<HostPlatform, number> = { ubuntu: 3, macos: 2, windows: 3 };
export const windowsIsolatedSuites = [
  'src/archived-input.test.mjs',
  'src/startup-account.test.mjs',
  'src/assembly/agent-termination-executor.test.ts',
  'src/assembly/wave4-worker-lifecycle.test.ts',
];
export const shardFileMarker = 'Host shard file: ';

export function hostPlatformOf(nodePlatform: string): HostPlatform {
  if (nodePlatform === 'win32') return 'windows';
  if (nodePlatform === 'darwin') return 'macos';
  return 'ubuntu';
}

export function serialOn(platform: HostPlatform, startupMutex: ReadonlySet<string>) {
  return (file: string) => platform === 'windows' && (startupMutex.has(file) || windowsIsolatedSuites.includes(file));
}

export function planHostShards(files: string[], weight: (file: string) => number, count: number, platform: HostPlatform, startupMutex: ReadonlySet<string>) {
  const workers = hostTestWorkers[platform];
  const serial = serialOn(platform, startupMutex);
  const shards = Array.from({ length: count }, () => ({ files: [] as string[], ms: 0, parallelMs: 0, longestMs: 0, serialMs: 0 }));
  const wallWith = (shard: typeof shards[number], file: string) => {
    const ms = weight(file);
    return serial(file)
      ? Math.max(shard.longestMs, shard.parallelMs / workers) + shard.serialMs + ms
      : Math.max(shard.longestMs, ms, (shard.parallelMs + ms) / workers) + shard.serialMs;
  };
  for (const file of [...files].sort((a, b) => weight(b) - weight(a) || (a < b ? -1 : a > b ? 1 : 0))) {
    const target = shards.reduce((best, candidate) => wallWith(candidate, file) < wallWith(best, file) ? candidate : best);
    const ms = weight(file);
    target.files.push(file);
    target.ms += ms;
    if (serial(file)) {
      target.serialMs += ms;
    } else {
      target.parallelMs += ms;
      target.longestMs = Math.max(target.longestMs, ms);
    }
  }
  return shards;
}

export function predictedWall(files: string[], weight: (file: string) => number, platform: HostPlatform, serial: (file: string) => boolean) {
  const lanes = Array.from({ length: hostTestWorkers[platform] }, () => 0);
  for (const file of files.filter(file => !serial(file))) {
    const lane = lanes.indexOf(Math.min(...lanes));
    lanes[lane] += weight(file);
  }
  return Math.max(0, ...lanes) + files.filter(serial).reduce((sum, file) => sum + weight(file), 0);
}
