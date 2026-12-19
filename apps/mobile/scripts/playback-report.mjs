import { createReadStream } from 'node:fs';
import { createInterface } from 'node:readline';
import { pathToFileURL } from 'node:url';

function distribution(input) {
  const values = input.filter(x => Number.isFinite(x) && x >= 0).sort((a, b) => a - b);
  const n = values.length;
  const rank = fraction => values[Math.ceil(n * fraction) - 1];
  return n ? { n, p50: rank(0.5), p95: rank(0.95), max: rank(1) } : { n: 0 };
}

function metrics(samples) {
  const played = samples.filter(x => Number.isFinite(x.playMs));
  return {
    taps: samples.length, playing: played.length,
    leftBeforePlaying: samples.filter(x => x.left && x.playMs === undefined).length,
    noPlayingRecord: samples.length - played.length,
    tapToFrameMs: distribution(samples.map(x => x.frameMs)),
    tapToPlayingMs: distribution(played.map(x => x.playMs)),
    playbackOver3s: played.filter(x => x.playMs >= 3000).length,
  };
}

export async function playbackReport(lines) {
  const items = new Map(), transfers = new Map(), images = new Map(), builds = new Set();
  let epoch = 0, runtime = 'unknown';
  const key = n => epoch + '-' + n;
  for await (const line of lines) {
    let row;
    try { row = JSON.parse(line); } catch { continue; }
    if (!Array.isArray(row?.args) || !Number.isFinite(row.at)) continue;
    const [event, data] = row.args;
    if (event === 'app started') { epoch++; runtime = 'unknown'; continue; }
    if (!data || typeof data !== 'object') continue;
    if (event === 'runtime identity') {
      const build = /^\d{1,16}$/.test(String(data.build)) ? String(data.build) : 'unknown';
      if (build !== 'unknown') builds.add(build);
      const commit = typeof data.commit === 'string' && /^[a-f0-9]{7,40}$/i.test(data.commit) ? data.commit : 'unknown';
      const update = typeof data.updateId === 'string' && /^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/i.test(data.updateId)
        ? data.updateId : data.embedded === true ? 'embedded' : 'unknown';
      runtime = [build, commit, update].join('/');
      continue;
    }
    if (event === 'playback block' && Number.isSafeInteger(data.trace) && Number.isSafeInteger(data.offset)
        && data.offset >= 0 && Number.isSafeInteger(data.size) && data.size > 0) {
      const transfer = transfers.get(key(data.trace)) ?? { paths: new Set(), offsets: new Set(), count: 0, duplicates: 0 };
      transfer.paths.add(['direct', 'relay'].includes(data.path) ? data.path : 'unknown');
      if (transfer.offsets.has(data.offset)) transfer.duplicates++;
      transfer.offsets.add(data.offset);
      transfer.count++;
      if (['mobile', 'compact', 'original'].includes(data.quality)) transfer.quality = data.quality;
      transfers.set(key(data.trace), transfer);
      continue;
    }
    if (!Number.isSafeInteger(data.openId)) continue;
    if (event === 'message image open' && data.stage === 'full') images.set(key(data.openId), data.elapsedMs);
    if (event !== 'message video open') continue;
    const id = key(data.openId);
    const item = items.get(id) ?? {};
    if (data.stage === 'tap') {
      item.tapped = true;
      item.runtime = runtime;
      if (data.frameBeforeTap) item.frameMs = 0;
    }
    if (data.stage === 'firstFrame' && Number.isFinite(data.tapToFrameMs) && data.tapToFrameMs >= 0)
      item.frameMs = data.tapToFrameMs;
    if (data.stage === 'playing' && Number.isFinite(data.tapToPlayingMs) && data.tapToPlayingMs >= 0)
      item.playMs = data.tapToPlayingMs;
    if (data.stage === 'left') item.left = true;
    if (Number.isSafeInteger(data.trace)) item.transfer = key(data.trace);
    items.set(id, item);
  }
  const tapped = [...items.values()].filter(item => item.tapped);
  const groups = new Map(), versions = new Map();
  for (const item of tapped) {
    const transfer = transfers.get(item.transfer);
    const path = !transfer ? 'unknown' : transfer.paths.size === 1 ? [...transfer.paths][0] : 'mixed';
    const group = path + '/' + (transfer?.quality ?? 'unreported');
    const members = groups.get(group) ?? [];
    members.push(item);
    groups.set(group, members);
    const version = versions.get(item.runtime) ?? [];
    version.push(item);
    versions.set(item.runtime, version);
  }
  const all = [...transfers.values()];
  return {
    builds: [...builds], video: metrics(tapped),
    videoByBuildCommitUpdate: Object.fromEntries([...versions].map(([id, members]) => [id, metrics(members)])),
    byObservedPathAndQuality: Object.fromEntries([...groups].map(([group, members]) => [group, metrics(members)])),
    playbackBlocks: all.reduce((n, x) => n + x.count, 0),
    duplicateBlocks: all.reduce((n, x) => n + x.duplicates, 0),
    imageOpenToFullMs: distribution([...images.values()]),
  };
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const paths = process.argv.slice(2);
  if (!paths.length) throw new Error('请指定一份或多份独立的手机 NDJSON 诊断导出');
  for (const [index, path] of paths.entries()) {
    const lines = createInterface({ input: createReadStream(path, 'utf8'), crlfDelay: Infinity });
    process.stdout.write(JSON.stringify({ sample: index + 1, ...await playbackReport(lines) }) + '\n');
  }
}
