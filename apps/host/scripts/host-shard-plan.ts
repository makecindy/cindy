import { hostShardSteps } from './host-shard-steps.ts';

export type HostPlatform = 'ubuntu' | 'macos' | 'windows';

export const hostPlatforms: HostPlatform[] = ['ubuntu', 'macos', 'windows'];
export const hostTestWorkers: Record<HostPlatform, number> = { ubuntu: 3, macos: 2, windows: 3 };
export const windowsLiveTermination = ['src/assembly/agent-termination-executor.test.ts', 'src/assembly/wave4-worker-lifecycle.test.ts'];
export const shardFileMarker = 'Host shard file: ';
export const shardFileTimeMarker = 'Host shard file ms: ';
const heavyShare = 1 / 5;
const heavyReview = /\/private-review-(cards|run|settlement)\.test\.ts$/;

export function hostPlatformOf(nodePlatform: string): HostPlatform {
  if (nodePlatform === 'win32') return 'windows';
  if (nodePlatform === 'darwin') return 'macos';
  return 'ubuntu';
}

export function serialOn(platform: HostPlatform, startupMutex: ReadonlySet<string>) {
  return (file: string) => platform === 'windows' && (startupMutex.has(file) || windowsLiveTermination.includes(file));
}

export function readFileTimes(lines: string[]) {
  const times = new Map<string, number>();
  for (const line of lines) {
    const match = /^([^\t]+)\t(\d+)$/.exec(line);
    if (match) times.set(match[1], Math.max(times.get(match[1]) ?? 0, Number(match[2])));
  }
  return times;
}

export function stepMsOn(platform: HostPlatform, shard: number) {
  return hostShardSteps.reduce((sum, step) => sum + (step.shard === shard ? step.ms[platform] ?? 0 : 0), 0);
}

export function weightOf(measured: ReadonlyMap<string, number>) {
  const sorted = [...measured.values()].sort((a, b) => a - b);
  const typical = sorted[sorted.length >> 1] ?? 1000;
  return (file: string) => measured.get(file) ?? typical;
}

function wallInRunOrder(sortedFiles: string[], weight: (file: string) => number, platform: HostPlatform) {
  const lanes = Array.from({ length: hostTestWorkers[platform] }, () => 0);
  for (const file of sortedFiles) lanes[lanes.indexOf(Math.min(...lanes))] += weight(file);
  return Math.max(0, ...lanes);
}

function insertSorted(files: string[], file: string) {
  const at = files.findIndex(other => other > file);
  return at < 0 ? [...files, file] : [...files.slice(0, at), file, ...files.slice(at)];
}

export function heaviestApart(sortedFiles: string[], weight: (file: string) => number, count: number, platform: HostPlatform) {
  const steps = Array.from({ length: count }, (_, index) => stepMsOn(platform, index + 1));
  const total = sortedFiles.reduce((sum, file) => sum + weight(file), 0) / hostTestWorkers[platform] + steps.reduce((sum, ms) => sum + ms, 0);
  const heavyMs = total / count * heavyShare;
  const shards = steps.flatMap((ms, index) => ms < heavyMs ? [index] : []);
  return { shards, files: sortedFiles.filter(file => weight(file) >= heavyMs).slice(0, shards.length) };
}

export function planHostShards(files: string[], weight: (file: string) => number, count: number, platform: HostPlatform, startupMutex: ReadonlySet<string>) {
  const serial = serialOn(platform, startupMutex);
  const shards = Array.from({ length: count }, (_, index) => ({ files: [] as string[], ms: 0, parallel: [] as string[], serialMs: stepMsOn(platform, index + 1) }));
  const sorted = [...files].sort((a, b) => weight(b) - weight(a) || (a < b ? -1 : a > b ? 1 : 0));
  const heaviest = heaviestApart(sorted, weight, count, platform);
  for (const [index, file] of sorted.entries()) {
    const ms = weight(file);
    const open = index < heaviest.files.length ? heaviest.shards.map(shard => shards[shard]).filter(shard => shard.files.length === 0) : shards;
    const apart = heavyReview.test(file) ? open.filter(shard => !shard.files.some(other => heavyReview.test(other))) : open;
    const { shard: target } = (apart.length > 0 ? apart : open).map(shard => ({ shard, wall: shard.serialMs + (serial(file)
      ? wallInRunOrder(shard.parallel, weight, platform) + ms
      : wallInRunOrder(insertSorted(shard.parallel, file), weight, platform)) }))
      .reduce((best, next) => next.wall < best.wall || (next.wall === best.wall && next.shard.ms < best.shard.ms) ? next : best);
    target.files.push(file);
    target.ms += ms;
    if (serial(file)) target.serialMs += ms;
    else target.parallel = insertSorted(target.parallel, file);
  }
  return shards;
}

export function predictedWall(files: string[], weight: (file: string) => number, platform: HostPlatform, serial: (file: string) => boolean) {
  return wallInRunOrder(files.filter(file => !serial(file)).sort(), weight, platform)
    + files.filter(serial).reduce((sum, file) => sum + weight(file), 0);
}
