// Observe the production Pi JSON encoder only while appendMessage persists one entry.
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { createHash } from "node:crypto";
import { once } from "node:events";
import { readFileSync, statSync } from "node:fs";
import { mkdir, readFile, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
const here = fileURLToPath(import.meta.url);
const now = () => performance.now();
const hash = (value) => createHash("sha256").update(value).digest("hex");
async function sample(pkg, dir, index, size) {
  const { SessionManager } = await import(
    pathToFileURL(path.resolve(pkg, "dist/core/session-manager.js")).href
  );
  const prefix = "D5 fixture tool output\n";
  const text = (
    prefix + "0123456789abcdef\n".repeat(Math.ceil(size / 17))
  ).slice(0, size);
  const usage = {
    input: 0,
    output: 0,
    cacheRead: 0,
    cacheWrite: 0,
    totalTokens: 0,
    cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
  };
  const toolMessage = {
    role: "toolResult",
    toolCallId: "fixture_tool",
    toolName: "fixture",
    content: [{ type: "text", text }],
    isError: false,
    timestamp: 3,
  };
  const session = SessionManager.create(dir, dir);
  session.appendMessage({
    role: "user",
    content: "Run the fixture tool.",
    timestamp: 1,
  });
  session.appendMessage({
    role: "assistant",
    content: [
      { type: "toolCall", id: "fixture_tool", name: "fixture", arguments: {} },
    ],
    api: "openai-completions",
    provider: "cde-fixture",
    model: "cde-fixture",
    usage,
    stopReason: "toolUse",
    timestamp: 2,
  });
  const file = session.getSessionFile();
  const before = readFileSync(file);
  const row = {
    index,
    pid: process.pid,
    toolBytes: size,
    toolSha256: hash(text),
    transcriptFile: path.basename(file),
    beforeBytes: before.length,
    encoderCalls: [],
    stringifyCallsDuringAppend: 0,
    nonTargetPassThroughCalls: 0,
    terminal: "error",
    utf8EncodingMs: null,
    fsyncConfirmed: null,
    desktopSqliteCovered: false,
  };
  const original = JSON.stringify;
  let encoded, entryId, appendStart, appendEnd;
  function observedStringify(...args) {
    row.stringifyCallsDuringAppend++;
    if (args[0]?.type !== "message" || args[0]?.message !== toolMessage) {
      row.nonTargetPassThroughCalls++;
      return Reflect.apply(original, JSON, args);
    }
    const start = now();
    const result = Reflect.apply(original, JSON, args);
    const end = now();
    encoded = result;
    row.encoderCalls.push({
      startMs: start,
      endMs: end,
      elapsedMs: end - start,
    });
    return result;
  }
  try {
    JSON.stringify = observedStringify;
    try {
      appendStart = now();
      entryId = session.appendMessage(toolMessage);
      appendEnd = now();
    } finally {
      JSON.stringify = original;
    }
    assert.equal(JSON.stringify, original);
    row.appendSpan = {
      startMs: appendStart,
      endMs: appendEnd,
      elapsedMs: appendEnd - appendStart,
    };
    assert.equal(row.encoderCalls.length, 1);
    assert.equal(
      row.stringifyCallsDuringAppend - row.nonTargetPassThroughCalls,
      1,
    );
    row.capturedNonTargetCalls = 0;
    const encodedSpan = row.encoderCalls[0];
    assert(
      appendStart <= encodedSpan.startMs && encodedSpan.endMs <= appendEnd,
    );
    row.entryId = entryId;
    row.afterBytes = statSync(file).size;
    row.fileGrowthBytes = row.afterBytes - row.beforeBytes;
    // Size and hashes are observer work performed after the append has returned.
    const expectedSuffix = Buffer.from(encoded + "\n", "utf8");
    row.jsonUtf8Bytes = Buffer.byteLength(encoded, "utf8");
    row.persistedLineBytes = expectedSuffix.length;
    row.persistedLineSha256 = hash(expectedSuffix);
    const readStart = now();
    const after = readFileSync(file);
    const readEnd = now();
    row.readSpan = {
      startMs: readStart,
      endMs: readEnd,
      elapsedMs: readEnd - readStart,
    };
    row.readBytes = after.length;
    row.fullFileSha256 = hash(after);
    assert.equal(row.fileGrowthBytes, expectedSuffix.length);
    assert.equal(after.length, row.afterBytes);
    assert(after.subarray(0, before.length).equals(before));
    assert(after.subarray(before.length).equals(expectedSuffix));
    const entry = JSON.parse(after.subarray(before.length).toString("utf8"));
    assert.equal(entry.id, entryId);
    assert.equal(entry.type, "message");
    assert.deepEqual(entry.message, toolMessage);
    const entries = after
      .toString("utf8")
      .trimEnd()
      .split("\n")
      .map((line) => JSON.parse(line));
    assert.equal(entries.filter((e) => e.type === "message").length, 3);
    assert.equal(entries.filter((e) => e.type === "compaction").length, 0);
    assert.equal(hash(entry.message.content[0].text), row.toolSha256);
    row.persistedToolBytes = Buffer.byteLength(entry.message.content[0].text);
    row.encoderScope =
      "production JSON.stringify(entry), includes message and entry metadata";
    row.encoderMethod =
      "temporary built-in wrapper selected by exact message object identity";
    row.terminal = "append-and-read-verified";
  } finally {
    assert.equal(JSON.stringify, original);
    await writeFile(
      path.join(dir, "sample.json"),
      JSON.stringify(row, null, 2),
    );
  }
}
async function fingerprints(pkg) {
  const files = {
    probe: here,
    sessionManager: path.join(pkg, "dist/core/session-manager.js"),
    sdkPackage: path.join(pkg, "package.json"),
  };
  const result = {};
  for (const [name, file] of Object.entries(files))
    result[name] = hash(await readFile(file));
  return result;
}
async function run(pkg, out, kind) {
  assert(
    pkg && out && ["diagnostic", "formal"].includes(kind),
    "SDK_ROOT NEW_DIR diagnostic|formal",
  );
  await mkdir(out);
  const version = JSON.parse(
    await readFile(path.join(pkg, "package.json"), "utf8"),
  ).version;
  assert.equal(version, "0.85.1");
  const report = {
    kind,
    piVersion: version,
    node: process.version,
    platform: process.platform,
    arch: process.arch,
    cpu: os.cpus()[0].model,
    startedUtc: new Date().toISOString(),
    hashBefore: await fingerprints(pkg),
    samples: [],
  };
  try {
    const levels = [0, 65536, 1048576, 4194304];
    for (let index = 0; index < (kind === "formal" ? 4 : 1); index++) {
      const offset = index % 4;
      for (const size of levels.slice(offset).concat(levels.slice(0, offset))) {
        const dir = path.resolve(out, index + "-" + size);
        await mkdir(dir);
        const child = spawn(
          process.execPath,
          [
            here,
            "--sample",
            path.resolve(pkg),
            dir,
            String(index),
            String(size),
          ],
          { cwd: process.cwd(), stdio: "inherit", windowsHide: true },
        );
        const [code] = await once(child, "exit");
        report.samples.push({
          index,
          toolBytes: size,
          role:
            kind === "diagnostic"
              ? "diagnostic"
              : index === 0
                ? "warmup"
                : "measured",
          path: path.basename(dir) + "/sample.json",
          code,
        });
      }
    }
  } finally {
    report.hashAfter = await fingerprints(pkg);
    await writeFile(
      path.join(out, "report.json"),
      JSON.stringify(report, null, 2),
    );
    assert.deepEqual(report.hashBefore, report.hashAfter);
  }
  assert(report.samples.every((s) => s.code === 0));
}
if (process.argv[2] === "--sample")
  await sample(
    process.argv[3],
    process.argv[4],
    Number(process.argv[5]),
    Number(process.argv[6]),
  );
else await run(...process.argv.slice(2));
