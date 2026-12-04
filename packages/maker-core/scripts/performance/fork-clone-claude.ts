/** Offline Claude SDK fork probe using Cindy's production profile session store. */
import { createHash, randomUUID } from "node:crypto";
import { execFileSync } from "node:child_process";
import { mkdir, readFile, stat, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { performance } from "node:perf_hooks";
import { forkSession } from "@anthropic-ai/claude-agent-sdk";
import { claudeProfileSessionStore } from "../../src/agents/claude-code/profile-session-store.js";
import { sanitizeClaudeProjectKey } from "../../src/agents/claude-code/claude-projects-fs.js";

type Options = { rows: number; bodyBytes: number; runs: number; out: string };
type Sample = {
  kind: "warmup" | "measured";
  sourceRows: number;
  sourceBytes: number;
  childRows: number;
  childMessageRows: number;
  childBytes: number;
  storeResolveMs: number;
  sdkForkMs: number;
  childReadMs: number;
  forkReturnToReadDoneMs: number;
  sourceUnchanged: boolean;
  childSessionIdsValid: boolean;
};

export function parseOptions(args: string[]): Options {
  const values = new Map<string, string>();
  for (let i = 0; i < args.length; i += 2) {
    if (
      !["--rows", "--body-bytes", "--runs", "--out"].includes(args[i]) ||
      !args[i + 1] ||
      args[i + 1].startsWith("--") ||
      values.has(args[i])
    ) {
      throw new Error(
        "Expected --rows 10..5000 --body-bytes 64..4096 --runs 1..20 --out NEW_DIRECTORY",
      );
    }
    values.set(args[i], args[i + 1]);
  }
  const integer = (name: string, min: number, max: number) => {
    const value = Number(values.get(name));
    if (!Number.isInteger(value) || value < min || value > max)
      throw new Error(`Invalid ${name}`);
    return value;
  };
  if (values.size !== 4 || !values.get("--out"))
    throw new Error("Missing fork benchmark option");
  return {
    rows: integer("--rows", 10, 5000),
    bodyBytes: integer("--body-bytes", 64, 4096),
    runs: integer("--runs", 1, 20),
    out: path.resolve(values.get("--out")!),
  };
}

function distribution(values: number[]) {
  const sorted = [...values].sort((a, b) => a - b);
  return {
    min: sorted[0],
    median:
      sorted.length % 2
        ? sorted[Math.floor(sorted.length / 2)]
        : (sorted[sorted.length / 2 - 1] + sorted[sorted.length / 2]) / 2,
    max: sorted.at(-1),
  };
}

async function sample(
  dir: string,
  options: Options,
  kind: Sample["kind"],
): Promise<Sample> {
  const work = path.join(dir, "work");
  const project = path.join(
    dir,
    "claude-profile",
    "projects",
    sanitizeClaudeProjectKey(work),
  );
  await mkdir(project, { recursive: true });
  await mkdir(work);
  const sourceId = randomUUID();
  let parentUuid: string | null = null;
  let lastUuid = "";
  const body = "x".repeat(options.bodyBytes);
  const lines: string[] = [];
  for (let i = 0; i < options.rows; i++) {
    lastUuid = randomUUID();
    lines.push(
      JSON.stringify({
        type: "user",
        uuid: lastUuid,
        parentUuid,
        sessionId: sourceId,
        cwd: work,
        message: { role: "user", content: `${i}:${body}` },
        timestamp: new Date(1_700_000_000_000 + i).toISOString(),
      }),
    );
    parentUuid = lastUuid;
  }
  const sourceText = `${lines.join("\n")}\n`;
  const sourceFile = path.join(project, `${sourceId}.jsonl`);
  await writeFile(sourceFile, sourceText, { flag: "wx" });
  const storeStarted = performance.now();
  const store = await claudeProfileSessionStore(
    path.dirname(project),
    sourceId,
    work,
  );
  const storeResolveMs = performance.now() - storeStarted;
  const sdkStarted = performance.now();
  const fork = await forkSession(sourceId, {
    dir: work,
    sessionStore: store,
    upToMessageId: lastUuid,
  });
  const sdkReturned = performance.now();
  const childFile = path.join(project, `${fork.sessionId}.jsonl`);
  const readStarted = performance.now();
  const childText = await readFile(childFile, "utf8");
  const readDone = performance.now();
  const childLines = childText
    .trimEnd()
    .split("\n")
    .map((line) => JSON.parse(line) as { sessionId?: string; type?: string });
  const result: Sample = {
    kind,
    sourceRows: options.rows,
    sourceBytes: Buffer.byteLength(sourceText),
    childRows: childLines.length,
    childMessageRows: childLines.filter((line) => line.type === "user").length,
    childBytes: (await stat(childFile)).size,
    storeResolveMs,
    sdkForkMs: sdkReturned - sdkStarted,
    childReadMs: readDone - readStarted,
    forkReturnToReadDoneMs: readDone - sdkReturned,
    sourceUnchanged: (await readFile(sourceFile, "utf8")) === sourceText,
    childSessionIdsValid: childLines.every(
      (line) => line.sessionId === fork.sessionId,
    ),
  };
  if (
    result.childMessageRows !== result.sourceRows ||
    !result.sourceUnchanged ||
    !result.childSessionIdsValid
  ) {
    throw new Error("Fork output integrity check failed");
  }
  await writeFile(
    path.join(dir, "report.json"),
    JSON.stringify(result, null, 2),
    { flag: "wx" },
  );
  return result;
}

async function fingerprint(): Promise<string> {
  const files = [
    fileURLToPath(import.meta.url),
    fileURLToPath(
      new URL(
        "../../src/agents/claude-code/profile-session-store.ts",
        import.meta.url,
      ),
    ),
    fileURLToPath(
      new URL(
        "../../src/agents/claude-code/claude-projects-fs.ts",
        import.meta.url,
      ),
    ),
  ];
  const hash = createHash("sha256");
  for (const file of files) hash.update(await readFile(file));
  return hash.digest("hex");
}

export async function run(options: Options): Promise<void> {
  await mkdir(options.out); // Exclusive; never replace an earlier evidence set.
  const samples: Sample[] = [];
  for (let i = -1; i < options.runs; i++) {
    const dir = path.join(options.out, i < 0 ? "warmup" : `run-${i + 1}`);
    await mkdir(dir);
    samples.push(await sample(dir, options, i < 0 ? "warmup" : "measured"));
  }
  const measured = samples.filter((entry) => entry.kind === "measured");
  const cpu = os.cpus()[0]?.model ?? "unknown";
  const summary = {
    schemaVersion: 1,
    kind: "cindy-claude-sdk-offline-fork-benchmark",
    scope: "official-sdk-fork-with-cindy-profile-session-store",
    excluded: [
      "ClaudeAgent.forkSdkSession repair/relocation",
      "Desktop fork.session copy",
      "Codex thread/fork",
      "Pi RPC clone",
      "first model turn",
      "OS durable fsync",
    ],
    workload: {
      rows: options.rows,
      bodyBytes: options.bodyBytes,
      runs: options.runs,
      warmupRuns: 1,
    },
    environment: {
      platform: process.platform,
      arch: process.arch,
      node: process.version,
      cpuCount: os.cpus().length,
      cpuModelSha256: createHash("sha256").update(cpu).digest("hex"),
      sourceSha256: await fingerprint(),
      gitHead: execFileSync("git", ["rev-parse", "HEAD"], {
        encoding: "utf8",
      }).trim(),
    },
    samples: measured,
    sdkForkMs: distribution(measured.map((entry) => entry.sdkForkMs)),
    childReadMs: distribution(measured.map((entry) => entry.childReadMs)),
  };
  await writeFile(
    path.join(options.out, "summary.json"),
    JSON.stringify(summary, null, 2),
    { flag: "wx" },
  );
}

if (
  process.argv[1] &&
  path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)
) {
  run(parseOptions(process.argv.slice(2)))
    .then(() => console.log("CLAUDE_FORK_BENCHMARK=passed"))
    .catch((error: unknown) => {
      console.error(
        "CLAUDE_FORK_BENCHMARK=failed",
        error instanceof Error ? error.message : String(error),
      );
      process.exitCode = 1;
    });
}
