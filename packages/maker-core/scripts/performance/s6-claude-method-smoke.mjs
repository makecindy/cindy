/** S6 functional production Claude fork, explicit synthetic selected-profile capability. */
import assert from "node:assert/strict";
import { createHash, randomUUID } from "node:crypto";
import { mkdir, readFile, writeFile } from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { createServer } from "vite";

const root = path.resolve(fileURLToPath(new URL("../../../..", import.meta.url)));
assert(process.argv[2], "Pass a NEW output directory");
const out = path.resolve(process.argv[2]);
await mkdir(out);
const configDir = path.join(out, "synthetic-profile");
const projects = path.join(configDir, "projects");
const sourceWork = path.join(out, "source-work");
const targetWork = path.join(out, "target-work");
await mkdir(sourceWork);
await mkdir(targetWork);
const sha = bytes => createHash("sha256").update(bytes).digest("hex");
const sourceFiles = [fileURLToPath(import.meta.url), "index.ts", "profile-session-store.ts",
  "fork-jsonl-repair.ts", "transcript-relocation.ts"].map(file =>
  path.isAbsolute(file) ? file : path.join(root, "packages/maker-core/src/agents/claude-code", file));
async function fingerprint() { return sha(Buffer.concat(await Promise.all(sourceFiles.map(file => readFile(file))))); }
const report = { schema: "cindy-s6-claude-method-functional", passed: false,
  sourceBefore: await fingerprint(), authReads: 0, processRegistrations: 0, accountAssertions: 0 };
const vite = await createServer({ root: path.join(root, "packages/maker-core"), configFile: false,
  optimizeDeps: { noDiscovery: true, include: [] }, server: { middlewareMode: true }, appType: "custom" });
let agent;
try {
  const { ClaudeCodeAgent } = await vite.ssrLoadModule("/src/agents/claude-code/index.ts");
  const { NATIVE_SUBSCRIPTION_ACCOUNT } = await vite.ssrLoadModule("/src/interfaces/auth-adapter.ts");
  const { sanitizeClaudeProjectKey } = await vite.ssrLoadModule("/src/agents/claude-code/claude-projects-fs.ts");
  const sourceProject = path.join(projects, sanitizeClaudeProjectKey(sourceWork));
  const targetProject = path.join(projects, sanitizeClaudeProjectKey(targetWork));
  await mkdir(sourceProject, { recursive: true });
  const sourceId = randomUUID();
  let parentUuid = null;
  const records = Array.from({ length: 10 }, (_, i) => {
    const row = { type: "user", uuid: randomUUID(), parentUuid, sessionId: sourceId, cwd: sourceWork,
      message: { role: "user", content: "synthetic-s6-" + i }, timestamp: new Date(1700000000000 + i).toISOString() };
    parentUuid = row.uuid;
    return row;
  });
  const sourceFile = path.join(sourceProject, sourceId + ".jsonl");
  const sourceText = records.map(row => JSON.stringify(row)).join("\n") + "\n";
  await writeFile(sourceFile, sourceText, { flag: "wx" });
  const relocation = [];
  const logger = { trace() {}, debug() {}, warn() {}, error() {}, fatal() {}, child: () => logger,
    info(message, data) { if (message === "forkSdkSession transcript relocation") relocation.push({ outcome: data.outcome }); } };
  const rejectAuth = async () => { report.authReads++; throw new Error("Unexpected auth read in offline fork"); };
  agent = new ClaudeCodeAgent({ binaryPath: process.execPath, logger, runtimeConfig: { endpoint: "http://127.0.0.1:1" },
    auth: { getState: rejectAuth, getAuthEnv: rejectAuth, triggerLogin: rejectAuth, logout: rejectAuth },
    registerLocalAgentProcess: () => { report.processRegistrations++; },
  });
  const result = await agent.forkSdkSession({
    providerId: "anthropic", sourceSdkSessionId: sourceId, upToMessageId: records.at(-1).uuid,
    workingDir: targetWork, [NATIVE_SUBSCRIPTION_ACCOUNT]: {
      id: "synthetic-s6-account", configDir, assertCurrent() { report.accountAssertions++; }, readState: rejectAuth,
    },
  });
  const targetFile = path.join(targetProject, result.newSdkSessionId + ".jsonl");
  const childBytes = await readFile(targetFile);
  const child = childBytes.toString("utf8").trimEnd().split("\n").map(JSON.parse);
  const users = child.filter(row => row.type === "user");
  assert.equal(users.length, 10);
  assert.notEqual(result.newSdkSessionId, sourceId);
  assert.equal(result.uuidMap.size, 10);
  for (const [index, row] of users.entries()) {
    assert.deepEqual(row.message, records[index].message);
    assert.equal(result.uuidMap.get(records[index].uuid), row.uuid);
    assert.equal(row.sessionId, result.newSdkSessionId);
    assert.equal(row.parentUuid, index ? users[index - 1].uuid : null);
  }
  assert.equal(await readFile(sourceFile, "utf8"), sourceText);
  assert.equal(report.authReads, 0);
  assert.equal(report.processRegistrations, 0);
  assert(report.accountAssertions > 0);
  report.identity = { sourceSdkSessionId: sourceId, childSdkSessionId: result.newSdkSessionId,
    appTaskId: null, traceId: null, binding: "native-session-files-and-uuid-map" };
  report.sourceFile = sourceFile;
  report.targetFile = targetFile;
  report.sourceJsonlSha256 = sha(Buffer.from(sourceText));
  report.childJsonlSha256 = sha(childBytes);
  report.uuidMap = [...result.uuidMap];
  report.childUserRows = users.length;
  report.childTypes = child.map(row => row.type);
  report.sourceUnchanged = true;
  report.targetReadable = true;
  report.relocation = relocation;
  report.firstModelTurn = null;
  report.passed = true;
} catch (error) {
  report.error = { name: error.name, message: error.message };
} finally {
  await agent?.dispose();
  await vite.close();
  report.sourceAfter = await fingerprint();
  if (report.sourceBefore !== report.sourceAfter) report.passed = false;
  await writeFile(path.join(out, "report.json"), JSON.stringify(report, null, 2), { flag: "wx" });
}
console.log(JSON.stringify({ passed: report.passed, users: report.childUserRows, authReads: report.authReads,
  childReadable: report.targetReadable, relocation: report.relocation, error: report.error }));
if (!report.passed) process.exitCode = 1;
