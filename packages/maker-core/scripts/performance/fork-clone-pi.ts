/** Offline Pi fork probe through Cindy's production PiAgent.forkSdkSession. */
import { isDeepStrictEqual } from "node:util";
import { createHash, randomUUID } from "node:crypto";
import { execFileSync } from "node:child_process";
import { mkdir, readFile, stat, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { performance } from "node:perf_hooks";
import { createServer as createViteServer } from "vite";
import type { PiAgent as PiAgentType } from "../../src/agents/pi/index.js";
import type { AgentDeps } from "../../src/agents/base-agent.js";

type Options = { rows: number; bodyBytes: number; runs: number; tailDrop: number; out: string };
type Sample = {
  kind: "warmup" | "measured";
  sourceRows: number;
  sourceBytes: number;
  childRows: number;
  childBytes: number;
  sourceFile: string;
  childFile: string;
  forkCallMs: number;
  childReadMs: number;
  sourceHistoryUnchanged: boolean;
  sourceAppendedEntryTypes: string[];
  childHistoryValid: boolean;
};

const root = path.resolve(fileURLToPath(new URL("../../../..", import.meta.url)));
const piBinary = path.join(root, "apps", "pi-bin", `${process.platform}-${process.arch}`, process.platform === "win32" ? "pi.exe" : "pi");
const ripgrepBinary = path.join(root, "apps", "ripgrep-bin", `${process.platform}-${process.arch}`, process.platform === "win32" ? "rg.exe" : "rg");

export function parseOptions(args: string[]): Options {
  const values = new Map<string, string>();
  for (let i = 0; i < args.length; i += 2) {
    if (!["--rows", "--body-bytes", "--runs", "--tail-drop", "--out"].includes(args[i]) ||
      !args[i + 1] || args[i + 1].startsWith("--") || values.has(args[i])) {
      throw new Error("Expected --rows 10..5000 --body-bytes 64..4096 --runs 1..20 --tail-drop 0..10 --out NEW_DIRECTORY");
    }
    values.set(args[i], args[i + 1]);
  }
  const integer = (name: string, min: number, max: number) => {
    const value = Number(values.get(name));
    if (!Number.isInteger(value) || value < min || value > max) throw new Error(`Invalid ${name}`);
    return value;
  };
  if (values.size !== 5 || !values.get("--out")) throw new Error("Missing Pi fork benchmark option");
  return {
    rows: integer("--rows", 10, 5000),
    bodyBytes: integer("--body-bytes", 64, 4096),
    runs: integer("--runs", 1, 20),
    tailDrop: integer("--tail-drop", 0, 10),
    out: path.resolve(values.get("--out")!),
  };
}

function distribution(values: number[]) {
  const sorted = [...values].sort((a, b) => a - b);
  return { min: sorted[0], median: sorted[Math.floor(sorted.length / 2)], max: sorted.at(-1) };
}

function logger(): AgentDeps["logger"] {
  const log = {
    trace() {}, debug() {}, info() {}, warn() {}, error() {}, fatal() {}, child: () => log,
  };
  return log;
}

async function sample(PiAgent: typeof PiAgentType, dir: string, options: Options, kind: Sample["kind"]): Promise<Sample> {
  const home = path.join(dir, "pi-home");
  const sessionDir = path.join(home, "sessions");
  const work = path.join(dir, "work");
  await mkdir(sessionDir, { recursive: true });
  await mkdir(work);
  const id = randomUUID();
  const sourceFile = path.join(sessionDir, `source-${id}.jsonl`);
  const timestamp = "2026-01-01T00:00:00.000Z";
  const lines: string[] = [JSON.stringify({ type: "session", version: 3, id, timestamp, cwd: work })];
  let parentId: string | null = null;

  for (let i = 0; i < options.rows; i++) {
    const entryId = i.toString(16).padStart(8, "0");
    lines.push(JSON.stringify({
      type: "message", id: entryId, parentId, timestamp,
      message: { role: "user", content: [{ type: "text", text: `${i}:`.padEnd(options.bodyBytes, "x") }], timestamp: 1767225600000 + i },
    }));
    parentId = entryId;
  }
  const sourceText = `${lines.join("\n")}\n`;
  await writeFile(sourceFile, sourceText, { flag: "wx" });
  const deps: AgentDeps = {
    auth: {
      getState: async () => ({ authenticated: true, identity: "synthetic", authSource: "api-key" }),
      triggerLogin: async () => ({ authenticated: true }),
      logout: async () => {},
      getAuthEnv: async () => ({ CINDY_PI_API_KEY: "synthetic-offline-key" }),
    },
    runtimeConfig: { endpoint: "http://127.0.0.1:1", managedExecutablePaths: { ripgrep: ripgrepBinary } },
    binaryPath: piBinary,
    logger: logger(),
    capabilityAdditions: { availableModels: [{
      id: "pi-test-model", displayName: "Synthetic model", contextWindow: 200_000,
      efforts: [], defaultEffort: null,
    }] },
    resolvePiAgentHome: () => home,
    resolvePiGlobalContextHome: () => home,
    resolvePiGatewayModelApi: () => "anthropic-messages",
  };
  const agent = new PiAgent(deps);
  let forked: Awaited<ReturnType<PiAgentType["forkSdkSession"]>>;
  const started = performance.now();
  let forkCallMs: number;
  let childReadMs: number;
  let childText: string;
  try {
    forked = await agent.forkSdkSession({
      sourceSdkSessionId: sourceFile,
      upToMessageId: undefined,
      tailTurnsToDrop: options.tailDrop,
      workingDir: work,
    });
    forkCallMs = performance.now() - started;
    if (path.dirname(path.resolve(forked.newSdkSessionId)) !== sessionDir ||
        path.resolve(forked.newSdkSessionId) === sourceFile) throw new Error("Unexpected child path");
    const readStarted = performance.now();
    childText = await readFile(forked.newSdkSessionId, "utf8");
    childReadMs = performance.now() - readStarted;
  } finally {
    await agent.dispose();
  }
  const childLines = childText.trimEnd().split("\n").map((line) => JSON.parse(line) as {
    type?: string; id?: string; parentSession?: string; message?: { role?: string };
  });
  const childRows = childLines.filter((line) => line.type === "message" && line.message?.role === "user").length;
  const expectedRows = options.tailDrop === 0 ? options.rows : options.rows - options.tailDrop;
  const sourceAfter = await readFile(sourceFile, "utf8");
  const sourceHistoryUnchanged = sourceAfter.startsWith(sourceText);
  const sourceAppendedEntryTypes = sourceHistoryUnchanged
    ? sourceAfter.slice(sourceText.length).trim().split("\n").filter(Boolean).map((line) =>
      String((JSON.parse(line) as { type?: unknown }).type ?? "unknown"))
    : [];
  const header = childLines[0];
  const childHistoryValid = header?.type === "session" && !!header.id && header.id !== id &&
    header.parentSession === sourceFile && childRows === expectedRows &&
    isDeepStrictEqual(childLines.filter((line) => line.type === "message"),
      lines.slice(1, expectedRows + 1).map((line) => JSON.parse(line)));
  if (!sourceHistoryUnchanged || sourceAppendedEntryTypes.some((type) =>
    type !== "thinking_level_change" && type !== "model_change") || !childHistoryValid) {
    throw new Error("Pi fork output integrity check failed");
  }
  const result: Sample = {
    kind, sourceFile: path.relative(dir, sourceFile), childFile: path.relative(dir, forked.newSdkSessionId), sourceRows: options.rows, sourceBytes: Buffer.byteLength(sourceText),
    childRows, childBytes: (await stat(forked.newSdkSessionId)).size,
    forkCallMs, childReadMs, sourceHistoryUnchanged, sourceAppendedEntryTypes, childHistoryValid,
  };
  await writeFile(path.join(dir, "report.json"), JSON.stringify(result, null, 2), { flag: "wx" });
  return result;
}

async function fingerprint(): Promise<string> {
  const hash = createHash("sha256");
  for (const file of [fileURLToPath(import.meta.url), path.join(root, "packages", "maker-core", "src", "agents", "pi", "index.ts")]) {
    hash.update(await readFile(file));
  }
  return hash.digest("hex");
}

export async function run(options: Options): Promise<void> {
  await stat(piBinary);
  await mkdir(options.out); // Never overwrite previous evidence.
  const sourceBefore = await fingerprint();
  const vite = await createViteServer({
    root: path.join(root, "packages", "maker-core"),
    configFile: false,
    optimizeDeps: { noDiscovery: true, include: [] },
    server: { middlewareMode: true },
    appType: "custom",
  });
  const samples: Sample[] = [];
  try {
    const module = await vite.ssrLoadModule("/src/agents/pi/index.ts");
    const PiAgent = module.PiAgent as typeof PiAgentType;
    if (typeof PiAgent !== "function") throw new Error("PiAgent unavailable");
    for (let i = -1; i < options.runs; i++) {
      const dir = path.join(options.out, i < 0 ? "warmup" : `run-${i + 1}`);
      await mkdir(dir);
      samples.push(await sample(PiAgent, dir, options, i < 0 ? "warmup" : "measured"));
    }
  } finally {
    await vite.close();
  }
  const sourceAfter = await fingerprint();
  if (sourceBefore !== sourceAfter) throw new Error("Source changed during Pi fork benchmark");
  const measured = samples.filter((entry) => entry.kind === "measured");
  const cpu = os.cpus()[0]?.model ?? "unknown";
  await writeFile(path.join(options.out, "summary.json"), JSON.stringify({
    schemaVersion: 1,
    kind: "cindy-pi-offline-fork-benchmark",
    scope: "PiAgent.forkSdkSession including one-shot Pi startup, RPC, shutdown",
    excluded: ["Desktop fork.session", "model first turn", "OS durable fsync", "remote Pi"],
    workload: { rows: options.rows, bodyBytes: options.bodyBytes, tailDrop: options.tailDrop, runs: options.runs, warmupRuns: 1 },
    environment: {
      platform: process.platform, arch: process.arch, node: process.version,
      cpuCount: os.cpus().length, cpuModelSha256: createHash("sha256").update(cpu).digest("hex"),
      sourceSha256: sourceBefore,
      sourceSha256After: sourceAfter,
      piBinarySha256: createHash("sha256").update(await readFile(piBinary)).digest("hex"),
      gitHead: execFileSync("git", ["rev-parse", "HEAD"], { encoding: "utf8" }).trim(),
    },
    samples: measured,
    forkCallMs: distribution(measured.map((entry) => entry.forkCallMs)),
    childReadMs: distribution(measured.map((entry) => entry.childReadMs)),
  }, null, 2), { flag: "wx" });
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  run(parseOptions(process.argv.slice(2)))
    .then(() => console.log("PI_FORK_BENCHMARK=passed"))
    .catch((error: unknown) => { console.error(error); process.exitCode = 1; });
}
