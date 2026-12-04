import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { channel } from "node:diagnostics_channel";
import { mkdir, readFile, writeFile } from "node:fs/promises";
import { createRequire } from "node:module";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import {
  withImportedConnection,
  listImportedTools,
} from "../../../../apps/desktop/src/main/bot-import/connections.ts";
const fixture = fileURLToPath(
  new URL("./cde-stdio-server.mjs", import.meta.url),
);
const host = path.resolve("apps/desktop/src/main/bot-import/connections.ts");
const hostRequire = createRequire(host);
function loadedSdkFile(name) {
  const file = hostRequire.resolve("@modelcontextprotocol/sdk/" + name);
  assert(hostRequire.cache[file], "The production client did not load " + name);
  return file;
}
const sourceFiles = {
  runner: fileURLToPath(import.meta.url),
  fixture,
  entry: fileURLToPath(new URL("./cde-mcp.mjs", import.meta.url)),
  host,
  sdkClient: loadedSdkFile("client/index.js"),
  sdkTransport: loadedSdkFile("client/stdio.js"),
  sdkProtocol: loadedSdkFile("shared/protocol.js"),
  sdkFraming: loadedSdkFile("shared/stdio.js"),
};
async function fingerprints() {
  const result = {};
  for (const [name, file] of Object.entries(sourceFiles)) {
    result[name] = createHash("sha256")
      .update(await readFile(file))
      .digest("hex");
  }
  return result;
}
async function run(dir, index) {
  const row = {
    index,
    role: index === 0 ? "warmup" : "measured",
    calls: [],
    groups: [],
  };
  const chunks = [];
  const dc = channel("child_process");
  let spawned, childStart, childPid;
  const clock = () => performance.now();
  function observe({ process: child }) {
    childStart = clock();
    child.once("spawn", () => {
      spawned = clock();
      childPid = child.pid;
      child.stdout.on("data", (chunk) => chunks.push(chunk));
    });
  }
  dc.subscribe(observe);
  try {
    const start = clock();
    await withImportedConnection(
      { name: "fixture", command: process.execPath, cwd: dir, args: [fixture] },
      {},
      () => {},
      async (client) => {
        const initialized = clock();
        const catalog = await listImportedTools(client);
        const listed = clock();
        assert.equal(catalog[0].name, "fixture");
        assert(Number.isFinite(childStart) && Number.isFinite(spawned));
        row.startup = {
          hostBeforeCreateMs: childStart - start,
          createToSpawnMs: spawned - childStart,
          createToInitializeMs: initialized - childStart,
          spawnToInitializeMs: initialized - spawned,
          listMs: listed - initialized,
          createToListedMs: listed - childStart,
        };
        async function call(label) {
          let progressAt, reply, error;
          const ctrl = new AbortController();
          const begin = clock();
          try {
            reply = await client.callTool(
              { name: "fixture", arguments: { label } },
              undefined,
              {
                timeout: 3000,
                signal: ctrl.signal,
                ...(label === "cancel"
                  ? {
                      onprogress() {
                        progressAt = clock();
                        ctrl.abort();
                      },
                    }
                  : {}),
              },
            );
          } catch (e) {
            error = e;
          }
          const end = clock();
          const item = { label, elapsedMs: end - begin, status: "ok" };
          if (label === "error") {
            assert.equal(error?.code, -32602);
            assert.equal(error.data.label, label);
            item.replyId = error.data.id;
            item.status = "rpc-error";
          } else if (label === "cancel") {
            assert(error && ctrl.signal.aborted && Number.isFinite(progressAt));
            item.status = "cancelled";
            item.abortToRejectionMs = end - progressAt;
            item.replyId = null;
          } else {
            assert.ifError(error);
            const echoed = JSON.parse(reply.content[0].text);
            assert.equal(echoed.label, label);
            item.replyId = echoed.id;
          }
          row.calls.push(item);
          if (label === "first")
            row.startup.createToFirstDoneMs = end - childStart;
        }
        await call("first");
        await call("warm");
        for (const phase of index % 2
          ? ["serial", "parallel"]
          : ["parallel", "serial"]) {
          const labels = Array.from({ length: 4 }, (_, i) => phase + "-" + i);
          const begin = clock();
          if (phase === "parallel") await Promise.all(labels.map(call));
          else for (const label of labels) await call(label);
          row.groups.push({ phase, elapsedMs: clock() - begin });
        }
        await call("error");
        await call("cancel");
        const audit = await client.callTool({
          name: "fixture",
          arguments: { label: "audit" },
        });
        const server = JSON.parse(audit.content[0].text);
        assert.equal(server.pid, childPid);
        row.server = server;
      },
    );
  } finally {
    dc.unsubscribe(observe);
  }
  const wire = Buffer.concat(chunks)
    .toString("utf8")
    .trim()
    .split("\n")
    .map((s) => JSON.parse(s));
  const responseIds = wire.filter((m) => m.id !== undefined).map((m) => m.id);
  const received = row.server.events.filter((e) => e.stage === "received");
  assert.equal(received.length, 14);
  assert.equal(new Set(received.map((e) => e.id)).size, 14);
  for (const e of received) {
    const item = row.calls.find((x) => x.label === e.label);
    if (item) item.requestId = e.id;
    const replies = responseIds.filter((id) => id === e.id);
    if (e.label === "cancel") {
      assert.equal(replies.length, 0);
      assert(
        row.server.events.some(
          (x) => x.stage === "cancelled" && x.id === e.id && x.inFlight === 0,
        ),
      );
    } else {
      assert.equal(replies.length, 1);
      assert(
        row.server.events.some((x) => x.stage === "sent" && x.id === e.id),
      );
      if (item) assert.equal(item.replyId, e.id);
    }
  }
  assert.equal(responseIds.length, 14); // Includes audit, excludes cancelled.
  row.observedStdoutResponseIds = responseIds;
  for (const group of row.groups) {
    group.serverMaxInFlight = Math.max(
      ...received
        .filter((e) => e.label.startsWith(group.phase + "-"))
        .map((e) => e.inFlight),
    );
    assert.equal(group.serverMaxInFlight, group.phase === "parallel" ? 4 : 1);
  }
  assert.equal(row.calls.filter((x) => x.status === "ok").length, 10);
  assert.equal(row.calls.filter((x) => x.status === "rpc-error").length, 1);
  assert.equal(row.calls.filter((x) => x.status === "cancelled").length, 1);
  return row;
}
export async function runStdio(out, kind) {
  await mkdir(out);
  const report = {
    kind,
    node: process.version,
    platform: process.platform,
    arch: process.arch,
    cpu: os.cpus()[0].model,
    startUtc: new Date().toISOString(),
    waitMs: 30,
    hashBefore: await fingerprints(),
    runs: [],
  };
  try {
    for (let i = 0; i < (kind === "stdio-formal" ? 4 : 1); i++) {
      const dir = path.resolve(out, "run-" + i);
      await mkdir(dir);
      const row = await run(dir, i);
      if (kind === "stdio-diagnostic") row.role = "diagnostic";
      await writeFile(
        path.join(dir, "sample.json"),
        JSON.stringify(row, null, 2),
      );
      report.runs.push({
        index: i,
        role: row.role,
        file: "run-" + i + "/sample.json",
      });
    }
  } finally {
    report.hashAfter = await fingerprints();
    await writeFile(
      path.join(out, "report.json"),
      JSON.stringify(report, null, 2),
    );
    assert.deepEqual(report.hashBefore, report.hashAfter);
  }
}
