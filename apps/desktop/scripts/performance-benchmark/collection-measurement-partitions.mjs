import { createHash } from 'node:crypto';
import { mkdtemp, readFile, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { gzipSync, gunzipSync } from 'node:zlib';

const MiB = 1024 * 1024;

function merge(a, b, exampleLimit) {
  for (const k of ['samples','missing','errorSamples','attributedSamples']) a[k] += b[k];
  if (b.first && (!a.first || b.first.monotonicMs < a.first.monotonicMs)) a.first = b.first;
  if (b.last && (!a.last || b.last.monotonicMs >= a.last.monotonicMs)) a.last = b.last;
  if (b.min && (!a.min || b.min.value < a.min.value)) a.min = b.min;
  if (b.max && (!a.max || b.max.value > a.max.value)) a.max = b.max;
  a.examples.push(...b.examples.slice(0, exampleLimit - a.examples.length));
}

// Separate the scanner's live Map limit from the bounded compact report.
// Fragments preserve the complete existing scope key. Never merge across windows.
export function measurementPartitions(out, maxSeries, exampleLimit, maxDiskBytes = 64 * MiB) {
  if (!Number.isSafeInteger(maxDiskBytes) || maxDiskBytes < 1 || maxDiskBytes > 64 * MiB)
    throw Error('measurement-partition-budget');
  const cost = {mode:'bounded-gzip-fragments', maxHotSeries:maxSeries,
    maxReportSeries:Math.min(maxSeries * 4,16_384), maxReportBytes:64 * MiB,
    maxDiskBytes, maxReadBytes:maxDiskBytes, maxFragmentBytes:24 * MiB,
    bytesWritten:0, bytesRead:0, reportBytes:0, omittedMeasurements:0, parts:[]};
  let unavailable = false, directory;
  return {cost, async spill(map) {
    if (unavailable || cost.parts.length >= 256) return false;
    const pieces = [];
    let length = 0;
    for (const pair of map) {
      const line = JSON.stringify(pair) + '\n';
      length += Buffer.byteLength(line);
      if (length > cost.maxFragmentBytes) { unavailable = true; return false; }
      pieces.push(line);
    }
    const payload = gzipSync(pieces.join(''), {level:1});
    if (cost.bytesWritten + payload.length > maxDiskBytes) { unavailable = true; return false; }
    directory ??= await mkdtemp(path.join(out,'collection-measurements-'));
    const file = path.basename(directory) + '/part-' + String(cost.parts.length).padStart(4,'0') + '.jsonl.gz';
    await writeFile(path.join(out,file),payload,{flag:'wx'});
    cost.parts.push({file, bytes:payload.length, decodedBytes:length, rows:map.size,
      sha256:createHash('sha256').update(payload).digest('hex')});
    cost.bytesWritten += payload.length;
    return true;
  }, async finish(tail) {
    if (!cost.parts.length) return [...tail.values()];
    const rows = new Map();
    const add = ([key, row]) => {
      const old = rows.get(key);
      const candidate = old ? {...old.row, examples:[...old.row.examples]} : row;
      if (old) merge(candidate,row,exampleLimit);
      // Charge both the composite key and the final expanded row. No unchecked
      // expansion of gzip input into the in-memory presentation index.
      const bytes = Buffer.byteLength(key) + Buffer.byteLength(JSON.stringify(candidate));
      const total = cost.reportBytes - (old?.bytes ?? 0) + bytes;
      if ((!old && rows.size >= cost.maxReportSeries) || total > cost.maxReportBytes) {
        cost.omittedMeasurements += row.samples + row.missing;
        return;
      }
      rows.set(key,{row:candidate,bytes}); cost.reportBytes = total;
    };
    for (const part of cost.parts) {
      const payload = await readFile(path.join(out,part.file));
      cost.bytesRead += payload.length;
      if (cost.bytesRead > cost.maxReadBytes || payload.length !== part.bytes ||
        createHash('sha256').update(payload).digest('hex') !== part.sha256) throw Error('measurement-partition-integrity');
      const text = gunzipSync(payload,{maxOutputLength:cost.maxFragmentBytes});
      if (text.length !== part.decodedBytes) throw Error('measurement-partition-length');
      for (const line of text.toString('utf8').trimEnd().split('\n')) add(JSON.parse(line));
    }
    for (const pair of tail) add(pair);
    return Array.from(rows.values(), item => item.row);
  }};
}
