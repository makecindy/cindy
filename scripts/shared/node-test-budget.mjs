import os from "node:os";
import path from "node:path";
import { acquireLocalWorkBudget, isWorkBudgetCI } from "./local-work-budget.mjs";

const valueFlags = new Set([
  "-r", "--require", "--import", "--loader", "--experimental-loader", "--conditions", "-C",
  "--test-name-pattern", "--test-skip-pattern", "--test-reporter", "--test-reporter-destination",
  "--test-timeout", "--test-shard", "--env-file", "--env-file-if-exists",
  "--test-coverage-include", "--test-coverage-exclude", "--test-coverage-branches",
  "--test-coverage-functions", "--test-coverage-lines", "--test-rerun-failures",
  "--test-global-setup", "--experimental-test-coverage-include",
]);
const globPattern = /[*?\[{}]/;
const namedTest = /(?:^|[\s"'])[^\s"'*?\[{}]+\.(?:test|spec)\.[cm]?[jt]sx?\b/;
const packageManager = /^(?:npm|pnpm|yarn)(?:\.(?:cmd|exe))?$/i;

function testOptions(command) {
  if (!command?.length || !/^node(?:\.exe)?$/i.test(path.basename(command[0]))) return;
  let testIndex, concurrencyIndex, concurrencyLength;
  let requested = Math.max(1, os.availableParallelism() - 1);
  let i = 1;
  for (; i < command.length; i++) {
    const arg = command[i];
    if (arg === "--" || !arg.startsWith("-")) break;
    if (arg === "--test") testIndex = i;
    if (["-e", "-p", "--watch"].includes(arg) || /^--(?:eval|print)(?:=|$)/.test(arg)) return;
    if (/^--watch-path(?:=|$)/.test(arg)) return;
    if (/^--(?:experimental-)?test-isolation(?:=none|$)/.test(arg)) return;
    if (valueFlags.has(arg)) {
      i++;
    } else if (arg === "--test-concurrency" || arg.startsWith("--test-concurrency=")) {
      if (concurrencyIndex !== undefined) return;
      concurrencyIndex = i;
      concurrencyLength = arg === "--test-concurrency" ? 2 : 1;
      const value = concurrencyLength === 2 ? command[++i] : arg.slice(arg.indexOf("=") + 1);
      if (!/^[1-9]\d*$/.test(value) || !Number.isSafeInteger(Number(value))) return;
      requested = Number(value);
    }
  }
  if (testIndex === undefined) return;
  const files = command.slice(command[i] === "--" ? i + 1 : i);
  const countable = files.length > 0 && files.every(file => /\.[cm]?[jt]s$/.test(file) && !globPattern.test(file));
  if (countable) requested = Math.min(requested, files.length);
  return {
    requested,
    fileCount: countable ? files.length : undefined,
    index: concurrencyIndex ?? testIndex + 1,
    count: concurrencyLength ?? 0,
  };
}

function startsInBatches(command, plan, workers) {
  if (plan) return plan.fileCount === undefined || plan.fileCount > workers;
  return packageManager.test(path.basename(command[0])) && !command.some(arg => namedTest.test(arg));
}

export async function withNodeTestBudget(command, env, run, acquire = acquireLocalWorkBudget) {
  const plan = testOptions(command);
  if (!plan || isWorkBudgetCI(env) || env.NODE_TEST_CONTEXT || env.VITEST_WORKER_ID) {
    return run(command, { batched: startsInBatches(command, plan, plan?.requested) });
  }
  const lease = await acquire({
    label: "node --test",
    requested: plan.requested,
    env,
    onWait: () => console.error("[test:isolated] 正在等待本机其他测试或编译释放并发额度…"),
  });
  try {
    const args = [...command];
    args.splice(plan.index, plan.count, "--test-concurrency=" + lease.workers);
    return await run(args, { batched: startsInBatches(command, plan, lease.workers) });
  } finally {
    await lease.release();
  }
}
