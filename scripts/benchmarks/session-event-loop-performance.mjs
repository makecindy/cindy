#!/usr/bin/env node
// Opt-in, synthetic event-loop measurement; never runs in the unit-test tier.
// Compare real Session implementations, with identical dependencies and inputs.
// Usage: node scripts/benchmarks/session-event-loop-performance.mjs <result.json> [base-ref]
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { mkdtemp, mkdir, readFile, rm, writeFile } from "node:fs/promises";
import { createRequire } from "node:module";
import { cpus, tmpdir } from "node:os";
import path from "node:path";
import { performance } from "node:perf_hooks";
import { fileURLToPath } from "node:url";

const repo = path.resolve(
  path.dirname(fileURLToPath(import.meta.url)),
  "../..",
);
const output = process.argv[2];
assert.ok(output, "Pass an output JSON path");
const base = process.argv[3] ?? "100d95d9e52a429c9e7aa0dd643587de9a23ae91";
const git = (...args) =>
  execFileSync("git", args, { cwd: repo, encoding: "utf8" }).trimEnd();
const sessionPath = "packages/maker-core/src/session.ts";
const baselineSource = git("show", `${base}:${sessionPath}`);
const currentSource = await readFile(path.join(repo, sessionPath), "utf8");
const hash = (text) => createHash("sha256").update(text).digest("hex");
const require = createRequire(path.join(repo, "apps/desktop/package.json"));
const { build } = require("esbuild");
const work = await mkdtemp(path.join(tmpdir(), "cindy-session-perf-"));
const reviewedRef = "1f0b26249e48c767ae9ed551bc2bf55b4e7ecfd3";
const count = 20_000;
const rounds = 15;
const usage = {
  inputTokens: 1000,
  outputTokens: 200,
  cacheReadTokens: 800,
  cacheCreationTokens: 0,
};
const logger = {
  trace() {},
  debug() {},
  info() {},
  warn() {},
  error() {},
  fatal() {},
  child() {
    return this;
  },
};

async function load(name, source) {
  const outfile = path.join(work, `${name}.cjs`);
  await build({
    stdin: {
      contents: `export { Session } from './session.ts';\nexport { createAsyncQueue } from './agents/shared/async-queue.ts';`,
      resolveDir: path.join(repo, "packages/maker-core/src"),
      loader: "ts",
    },
    outfile,
    bundle: true,
    platform: "node",
    format: "cjs",
    logLevel: "silent",
    plugins: [
      {
        name: "pinned-session",
        setup(builder) {
          builder.onLoad(
            { filter: /[\\/]maker-core[\\/]src[\\/]session\.ts$/ },
            () => ({ contents: source, loader: "ts" }),
          );
        },
      },
    ],
  });
  return require(outfile);
}

function eventAt(i, source, mixed) {
  if (!mixed || i % 5 === 0)
    return {
      type: "text",
      source,
      data: { text: `chunk-${i}`, isFinal: false },
    };
  if (i % 5 === 1)
    return { type: "thinking", source, data: { text: `reason-${i}` } };
  if (i % 5 === 2)
    return {
      type: "tool_use",
      source,
      data: {
        id: `tool-${i}`,
        name: "read",
        input: { path: `fixture-${i}.txt` },
      },
    };
  if (i % 5 === 3)
    return {
      type: "tool_result_full",
      source,
      data: {
        toolUseId: `tool-${i - 1}`,
        fullText: `result-${i}`,
        isError: false,
      },
    };
  return {
    type: "status",
    source,
    data: {
      status: "running",
      tokenUsage: 1200,
      contextTokens: 1000,
      contextWindow: 200_000,
      costUsd: 0.01,
      requestUsage: {
        epoch: "synthetic",
        models: [{ model: "synthetic-model", ...usage }],
      },
    },
  };
}

async function run(
  mod,
  { agentKind = "claude-code", mixed = false, audit = false } = {},
) {
  const queue = mod.createAsyncQueue();
  const sent = [];
  let running = false;
  const handle = {
    id: "synthetic",
    agentKind,
    model: "synthetic-model",
    async send(message, opts) {
      running = true;
      sent.push({ message, origin: opts?.origin });
    },
    events: () => queue,
    isTurnRunning: () => running,
    async close() {
      running = false;
      queue.end();
    },
    setInteractionResolver() {},
  };
  const session = new mod.Session({
    id: "synthetic",
    sessionInstanceId: "fixed-instance",
    agentKind,
    workDir: repo,
    handle,
    capabilities: {},
    logger,
    turnStallMs: 0,
  });
  const seen = [];
  const inputs = [];
  let delivered = 0;
  let firstMs;
  let endMs;
  let start;
  let finish;
  const done = new Promise((resolve) => {
    finish = resolve;
  });
  session.onEvent((event) => {
    if (firstMs === undefined) firstMs = performance.now() - start;
    delivered++;
    if (audit)
      seen.push({ type: event.type, source: event.source, data: event.data });
    if (event.type === "done") {
      endMs = performance.now() - start;
      finish();
    }
  });
  await session.send("synthetic prompt; stable input");
  const n = audit ? 25 : count;
  const feed = async () => {
    // Bounded queue depth avoids benchmarking Array.shift on a huge backlog.
    for (let offset = 0; offset < n; offset += 64) {
      for (let i = offset; i < Math.min(n, offset + 64); i++) {
        const event = eventAt(i, agentKind, mixed);
        if (audit) inputs.push(structuredClone(event));
        queue.push(event);
      }
      await new Promise(setImmediate);
    }
    running = false;
    const terminal = {
      type: "done",
      source: agentKind,
      data: { status: "completed", usage },
    };
    if (audit) inputs.push(structuredClone(terminal));
    queue.push(terminal);
  };
  try {
    start = performance.now();
    await feed();
    await done;
    assert.equal(delivered, n + 1, "No dropped/extra events");
    if (audit)
      assert.deepEqual(
        seen,
        inputs,
        "Exact ordered content/usage preservation",
      );
    return {
      firstMs,
      elapsedMs: endMs,
      delivered,
      ...(audit ? { seen, sent } : {}),
    };
  } finally {
    await session.close();
  }
}

function summary(values) {
  const ordered = [...values].sort((a, b) => a - b);
  return {
    medianMs: ordered[Math.floor(ordered.length / 2)],
    p95Ms: ordered[Math.ceil(ordered.length * 0.95) - 1],
  };
}

try {
  const baseline = await load("baseline", baselineSource);
  const reviewed = await load(
    "reviewed",
    git("show", `${reviewedRef}:${sessionPath}`),
  );
  const current = await load("current", currentSource);
  const audits = [];
  for (const agentKind of ["claude-code", "codex", "pi", "acp"]) {
    const before = await run(baseline, { agentKind, mixed: true, audit: true });
    const after = await run(current, { agentKind, mixed: true, audit: true });
    assert.deepEqual(after.seen, before.seen);
    assert.deepEqual(after.sent, before.sent);
    audits.push({
      agentKind,
      events: after.delivered,
      outputSha256: hash(JSON.stringify(after.seen)),
      sendSha256: hash(JSON.stringify(after.sent)),
      equal: true,
    });
  }
  const cases = [];
  for (const mixed of [false, true]) {
    for (let warmup = 0; warmup < 5; warmup++) {
      await run(baseline, { mixed });
      await run(reviewed, { mixed });
      await run(current, { mixed });
    }
    const raw = { baseline: [], reviewed: [], current: [] };
    for (let round = 0; round < rounds; round++) {
      const entries = [
        ["baseline", baseline],
        ["reviewed", reviewed],
        ["current", current],
      ];
      const shift = round % entries.length;
      for (const [name, mod] of [
        ...entries.slice(shift),
        ...entries.slice(0, shift),
      ]) {
        raw[name].push(await run(mod, { mixed }));
      }
    }
    const results = Object.fromEntries(
      Object.entries(raw).map(([name, rows]) => [
        name,
        {
          elapsed: summary(rows.map((row) => row.elapsedMs)),
          firstEvent: summary(rows.map((row) => row.firstMs)),
        },
      ]),
    );
    cases.push({
      name: mixed ? "mixed" : "text",
      eventsPerSample: count + 1,
      results,
      raw,
    });
    process.stdout.write(
      JSON.stringify({ ...cases.at(-1), raw: undefined }) + "\n",
    );
  }
  const result = {
    measuredAt: new Date().toISOString(),
    node: process.version,
    platform: process.platform,
    arch: process.arch,
    cpu: cpus()[0]?.model,
    baselineRef: git("rev-parse", base),
    reviewedRef,
    head: git("rev-parse", "HEAD"),
    sourceSha256: {
      baseline: hash(baselineSource),
      current: hash(currentSource),
    },
    method:
      "Real Session.send/onEvent + real bounded AsyncQueue, no provider/network/renderer; 5 warmups + 15 rotating triples per case",
    usageFixture: usage,
    audits,
    cases,
  };
  await mkdir(path.dirname(path.resolve(output)), { recursive: true });
  await writeFile(output, JSON.stringify(result, null, 2) + "\n");
} finally {
  await rm(work, { recursive: true, force: true });
}
