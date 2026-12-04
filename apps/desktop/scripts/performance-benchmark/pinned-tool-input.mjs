import path from 'node:path';
import { realpath } from 'node:fs/promises';
import { readBoundedJson } from './analyze.mjs';

const nativeScenes = new Set(['pi-mcp-chain', 'codex-native-stdio', 'claude-native-stdio']);
export async function pinnedToolInput(file, sha, scene) {
  if (!nativeScenes.has(scene)) return;
  const actual = await realpath(file);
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
    (scene === 'pi-mcp-chain' && s.args.at(-1) !== 'diagnostic') ||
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
  if (scene === 'pi-mcp-chain') {
    if (
      report.kind !== 'diagnostic' ||
      report.callerHarness !== 'pi' ||
      report.actualAgentExecution !== true ||
      relative === 'report.json'
    )
      return;
  } else if (
    relative !== 'report.json' ||
    report.engine + '-native-stdio' !== scene ||
    report.passed !== true ||
    report.actualAgentExecution !== true ||
    report.cleanupSucceeded !== true ||
    report.nativeProcessesExited !== true
  )
    return;
  return { scene };
}
