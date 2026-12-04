// Functional batch collection. Independent scenario reports never get added into an E2E duration.
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { createHash } from "node:crypto";
import { once } from "node:events";
import { mkdir, readFile, writeFile } from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { buildCdeManifest } from "./cde-manifest.mjs";
import { diagnosticScenarios } from "./cde-scenarios.mjs";
const [sdkArg, outArg, option] = process.argv.slice(2);
assert(
  sdkArg && outArg && (!option || ["--plan", "--manifest"].includes(option)),
  "SDK_ROOT NEW_OUTPUT [--plan|--manifest]",
);
const root = path.resolve(
  fileURLToPath(new URL("../../../..", import.meta.url)),
);
const sdk = path.resolve(sdkArg),
  out = path.resolve(outArg);
const version = JSON.parse(
  await readFile(path.join(sdk, "package.json"), "utf8"),
).version;
assert.equal(version, "0.85.1");
const scenarios = diagnosticScenarios(root, sdk, out);
const manifest = await buildCdeManifest({ sdk, out, scenarios });
if (option === "--plan" || option === "--manifest") {
  process.stdout.write(
    JSON.stringify(
      { purpose: "functional-collection", root: ".", scenarios: manifest.scenarios, manifest },
      null,
      2,
    ) + "\n",
  );
} else {
  await mkdir(out);
  const batch = {
    purpose: "functional-collection",
    quantitativeValidation: "not-run",
    manifest,
    startedUtc: new Date().toISOString(),
    scenarios: [],
    boundaries: {
      providerTokenUsage: null,
      summaryModelGenerationMs: null,
      internalReconstructionMs: null,
      codexAndClaudeFullScenarioCapture:
        "pending combined validation; local input conversion covered by focused tests",
    },
  };
  try {
    for (const scenario of scenarios) {
      const child = spawn(process.execPath, scenario.args, {
        cwd: root,
        windowsHide: true,
        stdio: "inherit",
      });
      const [code, signal] = await once(child, "exit");
      const row = {
        id: scenario.id,
        metrics: scenario.metrics,
        scope: scenario.scope,
        code,
        signal,
        report: scenario.id + "/report.json",
      };
      try {
        row.reportSha256 = createHash("sha256")
          .update(await readFile(path.join(out, row.report)))
          .digest("hex");
      } catch {
        row.reportSha256 = null;
      }
      batch.scenarios.push(row);
      await writeFile(
        path.join(out, "batch.json"),
        JSON.stringify(batch, null, 2),
      );
    }
  } finally {
    batch.finishedUtc = new Date().toISOString();
    await writeFile(
      path.join(out, "batch.json"),
      JSON.stringify(batch, null, 2),
    );
  }
  assert(
    batch.scenarios.every((row) => row.code === 0 && row.reportSha256),
    "A scenario failed; raw reports retained",
  );
}
