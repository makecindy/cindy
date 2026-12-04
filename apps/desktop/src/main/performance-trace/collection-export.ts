import { mkdir, open, readFile, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { createHash } from 'node:crypto';

/** Host-only explicit export. No renderer-selected source/path or automatic upload.
 * Close the recorder first for a stable snapshot; a live export declares concurrent
 * mutation and an incomplete tail instead of presenting it as a complete window. */
export async function exportCollectionWindow(directory: string, destination: string, context: { observerLifecycle?: {excludedRecorderExits:number;boundary:string}; rendererCoverage?: unknown; windowMemoryCoverage?: unknown; rendererDrain?: unknown; effectiveRetention?: {maxBytes:number;slots:number}; retentionSource?: 'suite-request'|'default'; sdkRejections?: unknown; engineSdkDiagnostics?: unknown; sdkCompatibility?: string; effectivePolicy?: import('@cindy/maker-shared/performance-sdk').EffectiveCollectionPolicy; sdkDiagnostics?: Record<string,number>; transitionDropped?: number; captureWindowId?: string; frozen?: boolean; rendererDrained?: boolean; runId?: string; scenarioId?: string; buildId?: string; dropped?: number; invalid?: number; droppedRanges?: number[][]; droppedRangesTruncated?: number; sinkId?: string } = {}) {
  await mkdir(destination, { recursive: true, mode: 0o700 });
  const files: Array<{ file: string; bytes: number; sha256: string; partial: boolean }> = [];
  let sourceReadBytes=0;
  const scopes = new Map<string, {scenarioId: string|null; operationWindowId: string|null; count:number}>();
  const producers = new Map<string, { producerId: string; clockDomain: string; values: Set<number> }>();
  for (let slot = 0; slot < 16; slot++) {
    const file = `window-${slot}.jsonl`;
    let handle;
    try { handle = await open(path.join(directory, file), 'r'); }
    catch (error) { if ((error as NodeJS.ErrnoException).code === 'ENOENT') continue; throw error; }
    try {
      const before = await handle.stat();
      const buffer = Buffer.alloc(Math.min(before.size, 8 * 1024 * 1024));
      let read = 0;
      while (read < buffer.length) {
        const next = await handle.read(buffer, read, buffer.length - read, read);
        if (!next.bytesRead) break;
        read += next.bytesRead;
        sourceReadBytes += next.bytesRead;
      }
      const after = await handle.stat();
      const end = buffer.subarray(0, read).lastIndexOf(10) + 1;
      const content = buffer.subarray(0, end);
      await writeFile(path.join(destination, file), content, { mode: 0o600, flag: 'wx' });
      for (const line of content.toString('utf8').split('\n')) {
        try {
          const event = JSON.parse(line);
          const scope={scenarioId:event.scenarioId??null,operationWindowId:event.attributes?.operationWindowId??null};
          const scopeKey=JSON.stringify(scope);const previous=scopes.get(scopeKey);if(previous)previous.count++;else if(scopes.size<512)scopes.set(scopeKey,{...scope,count:1});
          if (!Number.isSafeInteger(event.sequence) || event.sequence < 1) continue;
          const producerId = event.attributes?.producerId ?? `${event.source}:${event.processInstanceId}:${event.clockDomain}`;
          const key = JSON.stringify([producerId, event.clockDomain]);
          let producer = producers.get(key);
          if (!producer) { producer = { producerId, clockDomain: event.clockDomain, values: new Set() }; producers.set(key, producer); }
          producer.values.add(event.sequence);
        } catch { /* Partial/legacy records do not invent continuity. */ }
      }
      files.push({ file, bytes: content.length, sha256: createHash('sha256').update(content).digest('hex'),
        partial: end !== before.size || before.size !== after.size || before.mtimeMs !== after.mtimeMs });
    } finally { await handle.close(); }
  }
  const continuity = [...producers.values()].map(({ producerId, clockDomain, values }) => {
    const sorted = [...values].sort((a,b) => a-b);
    const sequenceRanges: Array<[number,number]> = [];
    for (const value of sorted) {
      const last = sequenceRanges.at(-1);
      if (last && value === last[1]+1) last[1] = value;
      else sequenceRanges.push([value,value]);
    }
    return { producerId, clockDomain, first: sorted[0], last: sorted.at(-1), count: sorted.length,
      sequenceRanges, internalGaps: sequenceRanges.slice(1).map((range,i) => [sequenceRanges[i][1]+1, range[0]-1]),
      prefix: sorted[0] === 1 ? 'starts-at-one' : 'not-retained-or-not-observed',
      gapMeaning: 'absent-in-retained-window-not-proof-of-producer-loss' };
  });
  for (const file of ['collector-manifest.json', 'retention.json']) {
    try {
      const content = await readFile(path.join(directory, file));
      sourceReadBytes += content.length;
      await writeFile(path.join(destination, file), content, { mode: 0o600, flag: 'wx' });
      files.push({file,bytes:content.length,sha256:createHash('sha256').update(content).digest('hex'),partial:false});
    } catch (error) { if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error; }
  }
  const copiedBytes=files.reduce((sum,file)=>sum+file.bytes,0);
  const manifest = { ...context, observerExportAccounting:{boundary:'export-members-only-excludes-self-manifest',sourceReadBytes,destinationWrittenBytes:copiedBytes,
    physicalDiskBytes:null,missingReason:'filesystem-cache-and-device-write-amplification-not-exposed'},frozen: context.frozen === true, continuity, eventScopes:[...scopes.values()], lateEventsMayFollow:true,
    order: 'attributes.writerId/writeSequence; producerId/sequence; never cross-clock timestamps',
    retention: 'rolling-window; missing prefix and gaps may be evicted; counters in collector heartbeat/stop',
    schemaVersion: 'collection-export-v1', exportedAt: Date.now(), completenessScope: 'byte-window-not-lifecycle', files, partial: (context.transitionDropped??0)>0 || context.frozen !== true || context.rendererDrained === false || files.some(f => f.partial) };
  await writeFile(path.join(destination, 'export-manifest.json'), JSON.stringify(manifest, null, 2), { mode: 0o600, flag: 'wx' });
  return manifest;
}
