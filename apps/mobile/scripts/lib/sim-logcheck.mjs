import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { basename, dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const TEE_PRELOAD = join(
  dirname(fileURLToPath(import.meta.url)),
  "metro-log-tee.cjs",
);
// eslint-disable-next-line no-control-regex
const ANSI = /\x1b\[[0-9;?]*[A-Za-z]/g;
const ENTRY_BUNDLED = /\b(?:iOS|Android) Bundled\b.*\bindex\.js\b/;
const BUNDLE_FAILED = /\b(?:iOS|Android) Bundling failed\b/;
const LOG_ENTRY = /^\s*(ERROR|WARN)\s+(.*)$/;
const LOG_DIR_PREFIX = "cindy-metro-log-";

export function prepareMetroLog(port, { source, region }) {
  let dir = null;
  try {
    dir = mkdtempSync(join(tmpdir(), LOG_DIR_PREFIX));
    const path = join(dir, `metro-${port}.log`);
    writeFileSync(
      path,
      `# sim-start port=${port} region=${region} source=${source}\n`,
      {
        flag: "wx",
        mode: 0o600,
      },
    );
    return path;
  } catch {
    removeMetroLog(dir && join(dir, "metro.log"));
    return null;
  }
}

export function removeMetroLog(path) {
  if (!path) return;
  const dir = dirname(path);
  if (dirname(dir) !== tmpdir() || !basename(dir).startsWith(LOG_DIR_PREFIX))
    return;
  try {
    rmSync(dir, { recursive: true, force: true });
  } catch {
  }
}

export function metroLogEnv(path, existingNodeOptions = "") {
  const preload = `--require ${JSON.stringify(TEE_PRELOAD)}`;
  return {
    CINDY_METRO_LOG_PATH: path ?? "",
    NODE_OPTIONS: [existingNodeOptions.trim(), preload]
      .filter(Boolean)
      .join(" "),
  };
}

function groupEntries(entries) {
  const groups = new Map();
  for (const entry of entries) {
    const key = entry.message
      .replace(/[0-9a-f]{8,}/gi, "#")
      .replace(/\d+/g, "N");
    const group = groups.get(key);
    if (group) group.count += 1;
    else groups.set(key, { ...entry, count: 1 });
  }
  return [...groups.values()];
}

export function analyzeMetroLog(text, knownWarnings = []) {
  const lines = text.replace(ANSI, "").split(/\r\n|\n|\r/);
  const lastBundle = lines.findLastIndex((line) => ENTRY_BUNDLED.test(line));
  const errors = [];
  const warnings = [];
  for (let index = lastBundle + 1; index < lines.length; index += 1) {
    const line = lines[index];
    const entry = { line: index + 1, message: line.trim() };
    if (BUNDLE_FAILED.test(line)) {
      errors.push(entry);
      continue;
    }
    const match = LOG_ENTRY.exec(line);
    if (!match) continue;
    entry.message = match[2].trim();
    (match[1] === "ERROR" ? errors : warnings).push(entry);
  }
  const isKnown = ({ message }) =>
    knownWarnings.some(({ pattern }) => new RegExp(pattern).test(message));
  return {
    bundled: lastBundle >= 0,
    bundleLine: lastBundle + 1,
    errors: groupEntries(errors),
    newWarnings: groupEntries(warnings.filter((entry) => !isKnown(entry))),
    knownWarningCount: warnings.filter(isKnown).length,
  };
}

export function logcheckExitCode(result) {
  if (result.errors.length > 0) return 1;
  return result.bundled ? 0 : 2;
}
