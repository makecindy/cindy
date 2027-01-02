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

function hostScriptFlags(command) {
  if (!/^pnpm(?:\.(?:cmd|exe))?$/i.test(path.basename(command[0]))) return;
  let index = 1;
  if (command[index] === "--filter" && command[index + 1] === "@cindy/host") index += 2;
  else if (command[index] === "--filter=@cindy/host") index++;
  else return;
  if (command[index] === "run") index++;
  const script = command[index++];
  if (script === "test:shard") {
    if (!command[index]) return;
    index++;
  } else if (script !== "test" && script !== "test:files") return;
  return command[index] === "--" ? index + 1 : index;
}

function testOptions(command, hostRunner = false) {
  if (!command?.length) return;
  const flags = hostScriptFlags(command);
  if (flags === undefined && !/^node(?:\.exe)?$/i.test(path.basename(command[0]))) return;
  const host = hostRunner || flags !== undefined;
  let insertAt = flags, concurrencyIndex, concurrencyLength;
  let requested = Math.max(1, os.availableParallelism() - 1);
  let i = flags ?? 1;
  for (; i < command.length; i++) {
    const arg = command[i];
    if (arg === "--" || !arg.startsWith("-")) break;
    if (arg === "--test") insertAt = i + 1;
    if (["-e", "-p", "--watch"].includes(arg) || /^--(?:eval|print)(?:=|$)/.test(arg)) return;
    if (/^--watch-path(?:=|$)/.test(arg)) return;
    if (/^--(?:experimental-)?test-isolation(?:=none|$)/.test(arg)) return;
    if (valueFlags.has(arg)) {
      i++;
    } else if (arg === "--test-concurrency" || arg.startsWith("--test-concurrency=")) {
      if (concurrencyIndex !== undefined && !host) return;
      concurrencyIndex = i;
      concurrencyLength = arg === "--test-concurrency" ? 2 : 1;
      const value = concurrencyLength === 2 ? command[++i] : arg.slice(arg.indexOf("=") + 1);
      if (!/^[1-9]\d*$/.test(value) || !Number.isSafeInteger(Number(value))) return;
      requested = Number(value);
    }
  }
  if (insertAt === undefined) return;
  const files = command.slice(command[i] === "--" ? i + 1 : i);
  const countable = files.length > 0 && files.every(file => /\.[cm]?[jt]s$/.test(file) && !globPattern.test(file));
  if (countable) requested = Math.min(requested, files.length);
  return {
    host,
    requested,
    fileCount: countable ? files.length : undefined,
    index: concurrencyIndex ?? insertAt,
    count: concurrencyLength ?? 0,
  };
}

function startsInBatches(command, plan, workers) {
  if (plan) return plan.fileCount === undefined || plan.fileCount > workers;
  return packageManager.test(path.basename(command[0])) && !command.some(arg => namedTest.test(arg));
}

export function withHostTestBudget(command, env, run) {
  return runWithBudget(command, env, run, acquireLocalWorkBudget, testOptions(command, true));
}

export function withNodeTestBudget(command, env, run, acquire = acquireLocalWorkBudget) {
  return runWithBudget(command, env, run, acquire, testOptions(command));
}

async function runWithBudget(command, env, run, acquire, plan) {
  if (!plan || isWorkBudgetCI(env) || env.NODE_TEST_CONTEXT || env.VITEST_WORKER_ID) {
    return run(command, { batched: startsInBatches(command, plan, plan?.requested) });
  }
  const lease = await acquire({
    label: plan.host ? "@cindy/host test" : "node --test",
    requested: plan.host ? Math.min(3, plan.requested) : plan.requested,
    env,
    onWait: () => console.error(plan.host ? "[@cindy/host]" : "[test:isolated]", "正在等待本机其他测试或编译释放并发额度…"),
  });
  try {
    const args = [...command];
    args.splice(plan.index, plan.count, "--test-concurrency=" + lease.workers);
    return await run(args, { batched: startsInBatches(command, plan, lease.workers) });
  } finally {
    await lease.release();
  }
}
