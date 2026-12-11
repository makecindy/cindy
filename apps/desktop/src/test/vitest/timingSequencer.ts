import fs from 'node:fs';
import path from 'node:path';
import { BaseSequencer, type TestSpecification } from 'vitest/node';
import { assignByDuration, medianWeight } from '../../../../../scripts/shared/duration-shards.mjs';

export function createTimingSequencer(timingsFile: string) {
  let cached: Map<string, number> | null | undefined;
  const loadTimings = () => {
    if (cached !== undefined) return cached;
    try {
      const parsed = JSON.parse(fs.readFileSync(timingsFile, 'utf8')) as { files?: Record<string, number> };
      cached = new Map(Object.entries(parsed.files ?? {}));
    } catch (error) {
      console.warn(`[timing-sequencer] ${timingsFile} unavailable, using Vitest hash shards: ${error instanceof Error ? error.message : String(error)}`);
      cached = null;
    }
    return cached;
  };

  return class TimingSequencer extends BaseSequencer {
    override async shard(files: TestSpecification[]): Promise<TestSpecification[]> {
      const timings = loadTimings();
      const shard = this.ctx.config.shard;
      if (!timings || !shard) return super.shard(files);
      const fallback = medianWeight(timings.values());
      const items = files.map((spec) => {
        const file = path.relative(this.ctx.config.root, spec.moduleId).replace(/\\/g, '/');
        return { spec, key: `${spec.project.name}:${file}`, weight: timings.get(file) ?? fallback };
      });
      return assignByDuration(items, shard.count)[shard.index - 1].map((item) => item.spec);
    }
  };
}
