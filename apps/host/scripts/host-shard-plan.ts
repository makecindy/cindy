export type HostPlatform = 'ubuntu' | 'macos' | 'windows';

export const hostPlatforms: HostPlatform[] = ['ubuntu', 'macos', 'windows'];
export const hostTestWorkers: Record<HostPlatform, number> = { ubuntu: 3, macos: 2, windows: 3 };
export const windowsLiveTermination = ['src/assembly/agent-termination-executor.test.ts', 'src/assembly/wave4-worker-lifecycle.test.ts'];
export const shardFileMarker = 'Host shard file: ';

export function hostPlatformOf(nodePlatform: string): HostPlatform {
  if (nodePlatform === 'win32') return 'windows';
  if (nodePlatform === 'darwin') return 'macos';
  return 'ubuntu';
}

export function serialOn(platform: HostPlatform, startupMutex: ReadonlySet<string>) {
  return (file: string) => platform === 'windows' && (startupMutex.has(file) || windowsLiveTermination.includes(file));
}

export function readShardSteps(text: string, platform: HostPlatform) {
  const column = 2 + hostPlatforms.indexOf(platform);
  const steps = new Map<number, number>();
  for (const line of text.split(/\r?\n/).filter(line => line && !line.startsWith('#'))) {
    const cells = line.split('\t');
    const shard = Number(cells[1]);
    steps.set(shard, (steps.get(shard) ?? 0) + Number(cells[column]));
  }
  return (shard: number) => steps.get(shard) ?? 0;
}

function parallelWall(files: string[], weight: (file: string) => number, platform: HostPlatform) {
  const lanes = Array.from({ length: hostTestWorkers[platform] }, () => 0);
  for (const file of [...files].sort()) lanes[lanes.indexOf(Math.min(...lanes))] += weight(file);
  return Math.max(...lanes);
}

export function planHostShards(files: string[], weight: (file: string) => number, count: number, platform: HostPlatform, startupMutex: ReadonlySet<string>, stepMs: (shard: number) => number) {
  const serial = serialOn(platform, startupMutex);
  const shards = Array.from({ length: count }, (_, index) => ({ files: [] as string[], ms: 0, parallel: [] as string[], parallelMs: 0, serialMs: stepMs(index + 1) }));
  for (const file of [...files].sort((a, b) => weight(b) - weight(a) || (a < b ? -1 : a > b ? 1 : 0))) {
    const ms = weight(file);
    const walls = shards.map(shard => serial(file)
      ? shard.parallelMs + shard.serialMs + ms
      : parallelWall([...shard.parallel, file], weight, platform) + shard.serialMs);
    const target = shards[walls.indexOf(Math.min(...walls))];
    target.files.push(file);
    target.ms += ms;
    if (serial(file)) {
      target.serialMs += ms;
    } else {
      target.parallel.push(file);
      target.parallelMs = parallelWall(target.parallel, weight, platform);
    }
  }
  return shards;
}

export function predictedWall(files: string[], weight: (file: string) => number, platform: HostPlatform, serial: (file: string) => boolean) {
  return parallelWall(files.filter(file => !serial(file)), weight, platform) + files.filter(serial).reduce((sum, file) => sum + weight(file), 0);
}
