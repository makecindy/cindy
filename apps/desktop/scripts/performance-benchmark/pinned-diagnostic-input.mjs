import path from 'node:path';
import { realpath } from 'node:fs/promises';
import { readBoundedJson } from './analyze.mjs';
import { verifyFinalLayout } from './verify-final-layout-smoke.mjs';

const pinned = new Set([
  'host-stdio',
  'sdk-next-turn',
  'sdk-preparation',
  'sdk-result-append',
  'native-compaction',
  'native-compaction-sequence',
  'pi-mcp-chain',
]);

export async function pinnedDiagnosticInput(file, sha, scene) {
  if (scene === 'renderer-final-layout') {
    const actual = await realpath(file), dir = path.dirname(actual);
    if (path.basename(actual) !== 'stable-row.json' || path.basename(dir) !== scene) return;
    const verification = await verifyFinalLayout(dir,true);
    if (verification.hashes['stable-row'] === sha) return {scene, verifiedFinalLayout:true};
    return;
  }
  if (!pinned.has(scene) && scene !== 'input-composition') return;
  const actual = await realpath(file);
  if (scene === 'input-composition') {
    const dir = path.dirname(actual),
      sample = path.basename(dir),
      root = path.dirname(dir);
    if (
      !/^sample[1-9]\d*$/.test(sample) ||
      path.basename(root) !== scene ||
      path.basename(actual) !== 'report.json'
    )
      return;
    const { value: index } = await readBoundedJson(path.join(root, 'index.json'));
    if (
      index.kind === 'cindy-composer-input-benchmark' &&
      index.status === 'passed' &&
      index.sourceFingerprint?.stable &&
      index.sourceFingerprint.beforeDigest === index.sourceFingerprint.afterDigest &&
      index.samples?.some((s) => s.sample === sample)
    )
      return { scene };
    return;
  }
  let result = path.dirname(actual);
  if (path.basename(result) !== 'result') result = path.dirname(result);
  const launch = path.dirname(result),
    family = path.dirname(launch),
    root = path.dirname(family),
    role = path.basename(launch);
  if (
    path.basename(result) !== 'result' ||
    path.basename(family) !== scene ||
    path.basename(root) !== scene ||
    !/^measured-[1-9]\d*$/.test(role)
  )
    return;
  const { value: batch } = await readBoundedJson(path.join(root, 'batch.json'));
  const { value: plan, sha256: planSha } = await readBoundedJson(path.join(root, 'plan.json'));
  if (
    batch.schema !== 'cindy-cde-pinned-batch-result-v1' ||
    batch.planSha256 !== planSha ||
    !batch.sourceUnchanged ||
    JSON.stringify(batch.sourceBefore) !== JSON.stringify(batch.sourceAfter) ||
    batch.status !== 'collected-not-accepted'
  )
    return;
  const runs = batch.runs.filter((s) => s.role === role && s.family === scene),
    slots = plan.slots.filter((s) => s.role === role && s.family === scene);
  const r = runs[0],
    s = slots[0];
  if (
    runs.length !== 1 ||
    slots.length !== 1 ||
    r.id !== s.id ||
    r.state !== 'collected' ||
    r.process?.code !== 0 ||
    s.args.at(-1) !== (scene === 'host-stdio' ? 'stdio-diagnostic' : 'diagnostic') ||
    path.resolve(s.resultDirectory) !== result ||
    path.resolve(r.resultDirectory) !== result
  )
    return;
  const relative = path.relative(result, actual).split(path.sep).join('/');
  if (r.artifacts.filter((a) => a.path === relative && a.sha256 === sha).length !== 1) return;
  const { value: report, sha256: reportSha } = await readBoundedJson(
    path.join(result, 'report.json'),
  );
  if (reportSha !== r.reportSha256) return;
  if (scene.startsWith('sdk-') || scene.startsWith('native-compaction')) {
    if (report.kind !== 'diagnostic') return;
    if (
      relative !== 'report.json' &&
      report.samples.filter(
        (i) => i.path === relative && i.role === 'diagnostic' && i.index === 0 && i.code === 0,
      ).length !== 1
    )
      return;
  }
  return { scene };
}
