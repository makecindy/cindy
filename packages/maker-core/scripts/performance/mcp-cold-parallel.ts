/** Offline D2/D4 probe of the actual Pi bridge MCP client against a loopback child server. */
import { fork, type ChildProcess } from "node:child_process";
import { createHash } from "node:crypto";
import { once } from "node:events";
import { mkdir, readFile, writeFile } from "node:fs/promises";
import { connect as connectTcp } from "node:net";
import os from "node:os";
import path from "node:path";
import { connect as connectTls } from "node:tls";
import { fileURLToPath } from "node:url";
import { runInNewContext } from "node:vm";
import { performance } from "node:perf_hooks";
import ts from "typescript";
import { CINDY_BRIDGE_EXTENSION_SOURCE } from "../../src/agents/pi/cindy-bridge-source.js";

type Options = { waitMs: number; calls: number; runs: number; out: string };
type McpClient = {
  request(method: string, params?: unknown): Promise<unknown>;
};
type Connect = (
  server: { name: string; url: string },
  token: string,
) => Promise<{ client: McpClient; tools: Array<{ name: string }> }>;
type ChildMessage =
  | { type: "ready"; port: number }
  | { type: "snapshot"; maxActive: number; methods: string[] };
type Sample = {
  kind: "warmup" | "measured";
  processReadyMs: number;
  initializeAndListMs: number;
  firstToolMs: number;
  coldToFirstToolMs: number;
  warmToolMs: number;
  serialMs: number;
  parallelMs: number;
  serialCallMs: number[];
  parallelCallMs: number[];
  serverMaxActive: number;
  methodCounts: Record<string, number>;
};

export function parseOptions(args: string[]): Options {
  const values = new Map<string, string>();
  for (let i = 0; i < args.length; i += 2) {
    if (
      !["--wait-ms", "--calls", "--runs", "--out"].includes(args[i]) ||
      !args[i + 1] ||
      args[i + 1].startsWith("--") ||
      values.has(args[i])
    ) {
      throw new Error(
        "Expected --wait-ms 1..200 --calls 2..8 --runs 1..20 --out NEW_DIRECTORY",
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
    throw new Error("Missing MCP benchmark option");
  return {
    waitMs: integer("--wait-ms", 1, 200),
    calls: integer("--calls", 2, 8),
    runs: integer("--runs", 1, 20),
    out: path.resolve(values.get("--out")!),
  };
}

function productionConnectServer(): Connect {
  // Pi loads this generated extension source at runtime. Reuse the same
  // extraction method as cindyBridgeSource.test.ts; no parallel client copy.
  const source = CINDY_BRIDGE_EXTENSION_SOURCE;
  const start = source.indexOf("const CINDY_MCP_LIST_TOOLS");
  const end = source.indexOf("// Pi 内置 find 依赖 fd");
  if (start < 0 || end <= start)
    throw new Error("Pi bridge source slice unavailable");
  const compiled = ts.transpileModule(
    source.slice(start, end) + "\nglobalThis.connect = connectServer;",
    {
      compilerOptions: {
        module: ts.ModuleKind.None,
        target: ts.ScriptTarget.ES2022,
      },
    },
  ).outputText;
  const context: Record<string, unknown> = {
    URL,
    Headers,
    Response,
    ReadableStream,
    AbortController,
    TextDecoder,
    Buffer,
    setTimeout,
    clearTimeout,
    fetch,
    createHash,
    connectTcp,
    connectTls,
    once,
    process: { env: {} },
  };
  runInNewContext(compiled, context);
  if (typeof context.connect !== "function")
    throw new Error("Pi bridge connectServer unavailable");
  return context.connect as Connect;
}

function awaitChildMessage<T extends ChildMessage["type"]>(
  child: ChildProcess,
  type: T,
): Promise<Extract<ChildMessage, { type: T }>> {
  return new Promise((resolve, reject) => {
    const timeout = setTimeout(() => {
      cleanup();
      reject(new Error(`MCP fixture ${type} timed out`));
    }, 10_000);
    const onMessage = (value: ChildMessage) => {
      if (value?.type !== type) return;
      cleanup();
      resolve(value as Extract<ChildMessage, { type: T }>);
    };
    const onExit = (code: number | null) => {
      cleanup();
      reject(new Error(`MCP fixture exited ${code}`));
    };
    const cleanup = () => {
      clearTimeout(timeout);
      child.off("message", onMessage);
      child.off("exit", onExit);
    };
    child.on("message", onMessage);
    child.on("exit", onExit);
  });
}

async function measure(
  dir: string,
  options: Options,
  connect: Connect,
  kind: Sample["kind"],
): Promise<Sample> {
  const fixture = fileURLToPath(
    new URL("./mcp-fixture-child.mjs", import.meta.url),
  );
  const spawnStarted = performance.now();
  const child = fork(fixture, [String(options.waitMs)], {
    stdio: ["ignore", "pipe", "pipe", "ipc"],
  });
  let stderr = "";
  child.stderr?.on("data", (chunk: Buffer) => {
    stderr += chunk.toString();
  });
  try {
    const ready = await awaitChildMessage(child, "ready");
    const processReadyMs = performance.now() - spawnStarted;
    const connectStarted = performance.now();
    const connected = await connect(
      { name: "synthetic", url: `http://127.0.0.1:${ready.port}/mcp` },
      "synthetic-local-token",
    );
    const initializeAndListMs = performance.now() - connectStarted;
    if (connected.tools.length !== 1 || connected.tools[0].name !== "wait") {
      throw new Error("MCP fixture tools/list mismatch");
    }
    const call = async () => {
      const start = performance.now();
      const result = await connected.client.request("tools/call", {
        name: "wait",
        arguments: {},
      });
      if (!result || typeof result !== "object" || !("content" in result))
        throw new Error("MCP tool result missing");
      return performance.now() - start;
    };
    const firstToolMs = await call();
    const coldToFirstToolMs = performance.now() - spawnStarted;
    const warmToolMs = await call();
    const serialCallMs: number[] = [];
    const serialStarted = performance.now();
    for (let index = 0; index < options.calls; index++)
      serialCallMs.push(await call());
    const serialMs = performance.now() - serialStarted;
    const parallelStarted = performance.now();
    const parallelCallMs = await Promise.all(
      Array.from({ length: options.calls }, call),
    );
    const parallelMs = performance.now() - parallelStarted;
    const snapshotWait = awaitChildMessage(child, "snapshot");
    child.send({ type: "snapshot" });
    const snapshot = await snapshotWait;
    const methodCounts = Object.fromEntries(
      [...new Set(snapshot.methods)].map((method) => [
        method,
        snapshot.methods.filter((item) => item === method).length,
      ]),
    );
    const sample: Sample = {
      kind,
      processReadyMs,
      initializeAndListMs,
      firstToolMs,
      coldToFirstToolMs,
      warmToolMs,
      serialMs,
      parallelMs,
      serialCallMs,
      parallelCallMs,
      serverMaxActive: snapshot.maxActive,
      methodCounts,
    };
    if (
      snapshot.maxActive < options.calls ||
      methodCounts["tools/call"] !== 2 + 2 * options.calls ||
      methodCounts.initialize !== 1 ||
      methodCounts["tools/list"] !== 1
    ) {
      throw new Error("MCP fixture concurrency or method count mismatch");
    }
    await writeFile(
      path.join(dir, "report.json"),
      JSON.stringify(sample, null, 2),
      { flag: "wx" },
    );
    return sample;
  } catch (error) {
    throw new Error(
      `MCP benchmark failed: ${error instanceof Error ? error.message : String(error)}; fixture=${stderr.slice(0, 200)}`,
    );
  } finally {
    if (child.exitCode === null) {
      const exit = once(child, "exit").catch(() => []);
      child.send({ type: "close" });
      await Promise.race([
        exit,
        new Promise((resolve) => setTimeout(resolve, 2_000)),
      ]);
      if (child.exitCode === null) child.kill();
    }
  }
}

export async function run(options: Options): Promise<void> {
  await mkdir(options.out); // Exclusive; no profile or earlier evidence is overwritten.
  const connect = productionConnectServer();
  const samples: Sample[] = [];
  for (let index = -1; index < options.runs; index++) {
    const dir = path.join(
      options.out,
      index < 0 ? "warmup" : `run-${index + 1}`,
    );
    await mkdir(dir);
    samples.push(
      await measure(dir, options, connect, index < 0 ? "warmup" : "measured"),
    );
  }
  const measured = samples.filter((sample) => sample.kind === "measured");
  const files = [
    fileURLToPath(import.meta.url),
    fileURLToPath(new URL("./mcp-fixture-child.mjs", import.meta.url)),
    fileURLToPath(
      new URL("../../src/agents/pi/cindy-bridge-source.ts", import.meta.url),
    ),
  ];
  const hash = createHash("sha256");
  for (const file of files) hash.update(await readFile(file));
  await writeFile(
    path.join(options.out, "summary.json"),
    JSON.stringify(
      {
        schemaVersion: 1,
        kind: "cindy-pi-mcp-cold-parallel-benchmark",
        scope: "generated-Pi-McpHttpClient-loopback-child-process",
        excluded: [
          "Pi agent process startup",
          "model selection",
          "tool disclosure",
          "approval",
          "Desktop IPC",
          "external MCP",
          "tool CPU work",
        ],
        workload: {
          waitMs: options.waitMs,
          calls: options.calls,
          runs: options.runs,
          warmupRuns: 1,
        },
        environment: {
          platform: process.platform,
          arch: process.arch,
          node: process.version,
          cpuCount: os.cpus().length,
          cpuModelSha256: createHash("sha256")
            .update(os.cpus()[0]?.model ?? "unknown")
            .digest("hex"),
          sourceSha256: hash.digest("hex"),
        },
        samples: measured,
      },
      null,
      2,
    ),
    { flag: "wx" },
  );
}

if (
  process.argv[1] &&
  path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)
) {
  run(parseOptions(process.argv.slice(2)))
    .then(() => console.log("MCP_COLD_PARALLEL_BENCHMARK=passed"))
    .catch((error: unknown) => {
      console.error(
        "MCP_COLD_PARALLEL_BENCHMARK=failed",
        error instanceof Error ? error.message : String(error),
      );
      process.exitCode = 1;
    });
}
