import { readFileSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { analyzeMetroLog, logcheckExitCode } from "./lib/sim-logcheck.mjs";
import {
  classifySimMetroListener,
  extractSimMetroPortArgs,
} from "./lib/sim-whoami.mjs";
import { probeMetroOwnership, readMetroOwner } from "./sim-metro.mjs";

const scriptsDir = dirname(fileURLToPath(import.meta.url));
const mobileDir = resolve(scriptsDir, "..");
const worktreeRoot = resolve(mobileDir, "../..");
const { port } = extractSimMetroPortArgs(process.argv.slice(2), 8081);

function inconclusive(message) {
  console.error(`✗ 无法判定:${message}`);
  process.exit(2);
}

const ownership = probeMetroOwnership(port);
const listener = classifySimMetroListener({
  cwd: ownership?.cwd ?? null,
  source: ownership?.source ?? null,
  targetWorktree: worktreeRoot,
});
if (!listener.isTarget) {
  inconclusive(
    `端口 ${port} 上没有本 worktree 的 Metro,这份日志可能已经过期。`,
  );
}

const owner = readMetroOwner(port);
const logPath =
  owner && resolve(owner.worktreeRoot ?? "") === worktreeRoot
    ? owner.metroLogPath
    : null;
const NO_LOG =
  "这次启动的 Metro 没有可用的日志(没能建出日志,或日志已丢失)。请用 pnpm mobile:sim:start 重新启动 Metro 后再检查。";
if (!logPath) inconclusive(NO_LOG);
let logText;
try {
  logText = readFileSync(logPath, "utf8");
} catch {
  inconclusive(NO_LOG);
}

const known = JSON.parse(
  readFileSync(resolve(scriptsDir, "sim-logcheck-known-warnings.json"), "utf8"),
);
const result = analyzeMetroLog(logText, known);
const print = ({ line, message, count }) =>
  console.log(
    `  L${line}${count > 1 ? ` ×${count}` : ""}  ${message.slice(0, 300)}`,
  );

console.log(`日志:${logPath}`);
console.log(
  result.bundled
    ? `检查范围:第 ${result.bundleLine} 行的打包之后`
    : "检查范围:整份日志(还没有打包记录)",
);
if (result.errors.length > 0) {
  console.log(
    `\n✗ ERROR ${result.errors.length} 种:修复,或在汇报中说明为什么与本次改动无关`,
  );
  result.errors.forEach(print);
}
if (result.newWarnings.length > 0) {
  console.log(
    `\n⚠ 新 WARN ${result.newWarnings.length} 种:不算失败,但必须写进汇报`,
  );
  result.newWarnings.forEach(print);
}
console.log(
  `\n已知 WARN ${result.knownWarningCount} 条(sim-logcheck-known-warnings.json)`,
);

const exitCode = logcheckExitCode(result);
if (exitCode === 2) inconclusive("还没有打包记录,先启动或重新加载 App。");
console.log(exitCode === 0 ? "✓ logcheck 通过" : "✗ logcheck 失败");
process.exit(exitCode);
