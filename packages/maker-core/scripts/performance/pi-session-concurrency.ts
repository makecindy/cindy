/** I4 offline probe: real Pi processes/sessions, fixed local fake model gateway. */
import { createHash } from "node:crypto";
import { createServer as createHttpServer } from "node:http";
import { mkdir, readFile, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { performance } from "node:perf_hooks";
import { createServer as createViteServer } from "vite";
import type {
  AgentDeps,
  AgentSessionHandle,
} from "../../src/agents/base-agent.js";
import type { PiAgent as PiAgentType } from "../../src/agents/pi/index.js";

import { readProcessCounters, cpuInterval, type ProcessCounterRow } from "./process-resource-platform.mjs";
import { resourceCapability } from "./resource-platform-capabilities.mjs";
const root = path.resolve(
  fileURLToPath(new URL("../../../..", import.meta.url)),
);
const piBinary = path.join(
  root,
  "apps",
  "pi-bin",
  `${process.platform}-${process.arch}`,
  process.platform === "win32" ? "pi.exe" : "pi",
);
const ripgrepBinary = path.join(
  root,
  "apps",
  "ripgrep-bin",
  `${process.platform}-${process.arch}`,
  process.platform === "win32" ? "rg.exe" : "rg",
);
type Options = {
  gatewayWaitMs: number;
  parallel: number;
  cycles: number;
  out: string;
};
type ProcessInfo = {
  Id: number; CPU: number | null; WorkingSet64: number | null; PeakWorkingSet64: number | null;
  createdAt: string | null; fieldStatus: Record<string, { available: boolean; reason: string | null }>;
  cpuPercentOneCore: number | null; cpuIntervalSeconds: number | null; cpuIntervalReason: string | null;
};
type Trial = {
  label: "before" | "parallel" | "after";
  sessions: number;
  startWallMs: number;
  sessionStartMs: number[];
  sendToDoneWallMs: number;
  sessionTurnMs: number[];
  statuses: string[];
  failures: number;
  gatewayRequests: number;
  gatewayMaxInFlight: number;
  piCpuSeconds: (number | null)[];
  piCpuPercentOneCore: (number | null)[];
  piEndRssBytes: (number | null)[];
  piPeakRssBytes: (number | null)[];
  processResourceReceipts: { before: ProcessInfo[]; after: ProcessInfo[] };
  mainCpuMs: number;
  mainPeakRssBytes: number;
};

export function parseOptions(args: string[]): Options {
  const values = new Map<string, string>();
  for (let i = 0; i < args.length; i += 2) {
    if (
      !["--gateway-wait-ms", "--parallel", "--cycles", "--out"].includes(
        args[i],
      ) ||
      !args[i + 1] ||
      args[i + 1].startsWith("--") ||
      values.has(args[i])
    ) {
      throw new Error(
        "Expected --gateway-wait-ms 1..200 --parallel 2..4 --cycles 1..5 --out NEW_DIRECTORY",
      );
    }
    values.set(args[i], args[i + 1]);
  }
  const integer = (key: string, min: number, max: number) => {
    const value = Number(values.get(key));
    if (!Number.isInteger(value) || value < min || value > max)
      throw new Error(`Invalid ${key}`);
    return value;
  };
  if (values.size !== 4 || !values.get("--out"))
    throw new Error("Missing Pi concurrency option");
  return {
    gatewayWaitMs: integer("--gateway-wait-ms", 1, 200),
    parallel: integer("--parallel", 2, 4),
    cycles: integer("--cycles", 1, 5),
    out: path.resolve(values.get("--out")!),
  };
}

function fixedSse(): string {
  const events: Array<[string, unknown]> = [
    [
      "message_start",
      {
        type: "message_start",
        message: {
          id: "msg_synthetic",
          type: "message",
          role: "assistant",
          model: "pi-test-model",
          content: [],
          stop_reason: null,
          usage: { input_tokens: 42, output_tokens: 0 },
        },
      },
    ],
    [
      "content_block_start",
      {
        type: "content_block_start",
        index: 0,
        content_block: { type: "text", text: "" },
      },
    ],
    [
      "content_block_delta",
      {
        type: "content_block_delta",
        index: 0,
        delta: { type: "text_delta", text: "done" },
      },
    ],
    ["content_block_stop", { type: "content_block_stop", index: 0 }],
    [
      "message_delta",
      {
        type: "message_delta",
        delta: { stop_reason: "end_turn", stop_sequence: null },
        usage: { output_tokens: 7 },
      },
    ],
    ["message_stop", { type: "message_stop" }],
  ];
  return events
    .map(
      ([event, data]) => `event: ${event}\ndata: ${JSON.stringify(data)}\n\n`,
    )
    .join("");
}

const processPrevious = new Map<number, { row: ProcessCounterRow; atMs: number }>();
async function processSnapshot(pids: number[]): Promise<ProcessInfo[]> {
  const start = performance.now();
  const rows = await readProcessCounters(pids);
  const atMs = (start + performance.now()) / 2;
  for (const pid of processPrevious.keys()) if (!pids.includes(pid)) processPrevious.delete(pid);
  return pids.map(pid => {
    const row = rows.find(item => item.pid === pid);
    const old = processPrevious.get(pid), interval = cpuInterval(row ?? {}, old?.row, atMs, old?.atMs);
    if (row?.createdAt) processPrevious.set(pid, { row, atMs }); else processPrevious.delete(pid);
    return { Id: pid, CPU: row?.cpuSeconds ?? null, WorkingSet64: row?.workingSetBytes ?? null,
      PeakWorkingSet64: row?.peakWorkingSetBytes ?? null, createdAt: row?.createdAt ?? null, fieldStatus: row?.fieldStatus ?? {},
      cpuPercentOneCore: interval.cpuPercentOneCore, cpuIntervalSeconds: interval.cpuIntervalSeconds, cpuIntervalReason: interval.reason };
  });
}

function logger(): AgentDeps["logger"] {
  const log = {
    trace() {},
    debug() {},
    info() {},
    warn() {},
    error() {},
    fatal() {},
    child: () => log,
  };
  return log;
}

async function trial(
  PiAgent: typeof PiAgentType,
  dir: string,
  label: Trial["label"],
  count: number,
  endpoint: string,
  gateway: { requests: number; active: number; maxActive: number },
): Promise<Trial> {
  await mkdir(dir);
  const home = path.join(dir, "pi-home");
  await mkdir(home);
  const pids: number[] = [];
  const deps: AgentDeps = {
    auth: {
      getState: async () => ({
        authenticated: true,
        identity: "synthetic",
        authSource: "api-key",
      }),
      triggerLogin: async () => ({ authenticated: true }),
      logout: async () => {},
      getAuthEnv: async () => ({ CINDY_PI_API_KEY: "synthetic-offline-key" }),
    },
    runtimeConfig: {
      endpoint,
      managedExecutablePaths: { ripgrep: ripgrepBinary },
    },
    binaryPath: piBinary,
    logger: logger(),
    capabilityAdditions: {
      availableModels: [
        {
          id: "pi-test-model",
          displayName: "Synthetic model",
          contextWindow: 200_000,
          efforts: [],
          defaultEffort: null,
        },
      ],
    },
    resolvePiAgentHome: () => home,
    resolvePiGlobalContextHome: () => home,
    resolvePiGatewayModelApi: () => "anthropic-messages",
    registerLocalAgentProcess: ({ pid, role }) => {
      if (role === "task-host") pids.push(pid);
    },
  };
  const agent = new PiAgent(deps);
  const handles: AgentSessionHandle[] = [];
  const sessionStartMs: number[] = [];
  const startWall = performance.now();
  try {
    const started = await Promise.allSettled(
      Array.from({ length: count }, async (_, index) => {
        const workingDir = path.join(dir, `work-${index}`);
        await mkdir(workingDir);
        const start = performance.now();
        const handle = await agent.startSession({
          sessionId: `synthetic-${label}-${index}`,
          workingDir,
          model: "pi-test-model",
          permissionMode: "bypassPermissions",
        });
        return { handle, ms: performance.now() - start };
      }),
    );
    for (const entry of started) {
      if (entry.status === "fulfilled") {
        handles.push(entry.value.handle);
        sessionStartMs.push(entry.value.ms);
      }
    }
    if (handles.length !== count) {
      await writeFile(
        path.join(dir, "failed.json"),
        JSON.stringify(
          {
            stage: "start",
            requestedSessions: count,
            startedSessions: handles.length,
            failedSessions: count - handles.length,
          },
          null,
          2,
        ),
        { flag: "wx" },
      );
      throw new Error("Pi session startup failed; failed.json retained");
    }
    const startWallMs = performance.now() - startWall;
    if (pids.length !== count)
      throw new Error("Pi spawned process count mismatch");
    const before = await processSnapshot(pids);
    const priorRequests = gateway.requests;
    gateway.maxActive = 0;
    const mainCpuBefore = process.cpuUsage();
    let mainPeakRssBytes = process.memoryUsage().rss;
    const sampler = setInterval(() => {
      mainPeakRssBytes = Math.max(mainPeakRssBytes, process.memoryUsage().rss);
    }, 20);
    const sendStarted = performance.now();
    let outcomes: Array<{ ms: number; status: string }>;
    try {
      outcomes = await Promise.all(
        handles.map(async (handle) => {
          const startedAt = performance.now();
          const done = (async () => {
            for await (const event of handle.events()) {
              if (event.type === "error") return "error";
              if (event.type === "done")
                return String(
                  (event.data as { status?: unknown } | undefined)?.status ??
                    "done",
                );
            }
            return "stream-ended";
          })();
          try {
            await handle.send({ type: "user", content: "Reply briefly." });
            const status = await done;
            return { ms: performance.now() - startedAt, status };
          } catch {
            return { ms: performance.now() - startedAt, status: "send-error" };
          }
        }),
      );
    } finally {
      clearInterval(sampler);
    }
    const sendToDoneWallMs = performance.now() - sendStarted;
    mainPeakRssBytes = Math.max(mainPeakRssBytes, process.memoryUsage().rss);
    const mainCpu = process.cpuUsage(mainCpuBefore);
    const after = await processSnapshot(pids);
    const statuses = outcomes.map((item) => item.status);
    const result: Trial = {
      label,
      sessions: count,
      startWallMs,
      sessionStartMs,
      sendToDoneWallMs,
      sessionTurnMs: outcomes.map((item) => item.ms),
      statuses,
      failures: statuses.filter((status) => status !== "completed").length,
      gatewayRequests: gateway.requests - priorRequests,
      gatewayMaxInFlight: gateway.maxActive,
      piCpuSeconds: after.map(
        (row, index) => row.CPU !== null && before[index].CPU !== null && row.createdAt !== null && row.createdAt === before[index].createdAt
          && row.fieldStatus.createdAt?.reason === null && before[index].fieldStatus.createdAt?.reason === null
          && row.CPU >= before[index].CPU! ? row.CPU - before[index].CPU! : null,
      ),
      processResourceReceipts: { before, after },
      piCpuPercentOneCore: after.map(row => row.cpuPercentOneCore),
      piEndRssBytes: after.map((row) => row.WorkingSet64),
      piPeakRssBytes: after.map((row) => row.PeakWorkingSet64),
      mainCpuMs: (mainCpu.user + mainCpu.system) / 1000,
      mainPeakRssBytes,
    };
    await writeFile(
      path.join(dir, "report.json"),
      JSON.stringify(result, null, 2),
      { flag: "wx" },
    );
    return result;
  } catch (error) {
    await writeFile(
      path.join(dir, "failed.json"),
      JSON.stringify(
        {
          stage: "trial",
          requestedSessions: count,
          startedSessions: handles.length,
          errorType: error instanceof Error ? error.name : "unknown",
        },
        null,
        2,
      ),
      { flag: "wx" },
    ).catch(() => {});
    throw error;
  } finally {
    await Promise.allSettled(handles.map((handle) => handle.close()));
    await agent.dispose();
  }
}

export async function run(options: Options): Promise<void> {
  await mkdir(options.out); // Exclusive evidence directory, no profile access.
  const capability = resourceCapability("pi-session-concurrency");
  if (!capability.supported) {
    await writeFile(path.join(options.out, "summary.json"), JSON.stringify({ status: "unsupported", reason: capability.reason,
      platform: process.platform, attempted: 0 }), { flag: "wx" });
    return;
  }
  try { await Promise.all([readFile(piBinary), readFile(ripgrepBinary)]); }
  catch {
    await writeFile(path.join(options.out, "summary.json"), JSON.stringify({ status: "unsupported", reason: "platform-binary-not-installed",
      platform: process.platform, attempted: 0 }), { flag: "wx" });
    return;
  }
  const vite = await createViteServer({
    root: path.join(root, "packages", "maker-core"),
    configFile: false,
    optimizeDeps: { noDiscovery: true, include: [] },
    server: { middlewareMode: true },
    appType: "custom",
  });
  const serverStats = { requests: 0, active: 0, maxActive: 0 };
  const body = fixedSse();
  const server = createHttpServer(async (req, res) => {
    serverStats.requests++;
    serverStats.active++;
    serverStats.maxActive = Math.max(serverStats.maxActive, serverStats.active);
    for await (const chunk of req) void chunk; // Consume without recording content.
    await new Promise((resolve) => setTimeout(resolve, options.gatewayWaitMs));
    serverStats.active--;
    res.writeHead(200, {
      "content-type": "text/event-stream",
      "cache-control": "no-cache",
    });
    res.end(body);
  });
  try {
    const module = await vite.ssrLoadModule("/src/agents/pi/index.ts");
    const PiAgent = module.PiAgent as typeof PiAgentType;
    if (typeof PiAgent !== "function") throw new Error("PiAgent unavailable");
    await new Promise<void>((resolve) =>
      server.listen(0, "127.0.0.1", resolve),
    );
    const address = server.address();
    if (!address || typeof address === "string")
      throw new Error("Fake gateway address unavailable");
    const endpoint = `http://127.0.0.1:${address.port}`;
    const cycles: Array<{ kind: "warmup" | "measured"; trials: Trial[] }> = [];
    for (let cycle = -1; cycle < options.cycles; cycle++) {
      const cycleDir = path.join(
        options.out,
        cycle < 0 ? "warmup" : `cycle-${cycle + 1}`,
      );
      await mkdir(cycleDir);
      const trials: Trial[] = [];
      for (const [label, count] of [
        ["before", 1],
        ["parallel", options.parallel],
        ["after", 1],
      ] as const) {
        trials.push(
          await trial(
            PiAgent,
            path.join(cycleDir, label),
            label,
            count,
            endpoint,
            serverStats,
          ),
        );
      }
      cycles.push({ kind: cycle < 0 ? "warmup" : "measured", trials });
      await writeFile(
        path.join(cycleDir, "report.json"),
        JSON.stringify(trials, null, 2),
        { flag: "wx" },
      );
    }
    const files = [
      fileURLToPath(import.meta.url),
      fileURLToPath(new URL("./process-resource-platform.mjs", import.meta.url)),
      fileURLToPath(new URL("./resource-platform-capabilities.mjs", import.meta.url)),
      fileURLToPath(new URL("../../src/agents/pi/index.ts", import.meta.url)),
    ];
    const hash = createHash("sha256");
    for (const file of files) hash.update(await readFile(file));
    await writeFile(
      path.join(options.out, "summary.json"),
      JSON.stringify(
        {
          schemaVersion: 1,
          kind: "cindy-pi-session-concurrency-benchmark",
          scope: "real-local-Pi-agent-processes-fake-model-gateway",
          excluded: [
            "real provider",
            "subagent",
            "Desktop UI",
            "human approval",
            "remote sessions",
          ],
          workload: {
            gatewayWaitMs: options.gatewayWaitMs,
            parallel: options.parallel,
            cycles: options.cycles,
            warmupCycles: 1,
            prompt: "Reply briefly.",
            model: "pi-test-model",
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
          cycles: cycles.filter((cycle) => cycle.kind === "measured"),
        },
        null,
        2,
      ),
      { flag: "wx" },
    );
    if (
      cycles.some((cycle) =>
        cycle.trials.some(
          (result) =>
            result.failures > 0 || result.gatewayRequests !== result.sessions,
        ),
      )
    ) {
      throw new Error(
        "Pi concurrency sample had failed or missing model requests; raw reports retained",
      );
    }
  } finally {
    await new Promise<void>((resolve) => server.close(() => resolve()));
    await vite.close();
  }
}

if (
  process.argv[1] &&
  path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)
) {
  run(parseOptions(process.argv.slice(2)))
    .then(() => console.log("PI_SESSION_CONCURRENCY_BENCHMARK=passed"))
    .catch((error: unknown) => {
      console.error(
        "PI_SESSION_CONCURRENCY_BENCHMARK=failed",
        error instanceof Error ? error.message : String(error),
      );
      process.exitCode = 1;
    });
}
