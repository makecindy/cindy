import assert from "node:assert/strict";
import { spawn, spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { fileURLToPath, pathToFileURL } from "node:url";
import { withNodeTestBudget } from "../shared/node-test-budget.mjs";
import { acquireLocalWorkBudget } from "../shared/local-work-budget.mjs";
import {
  EXIT_ISOLATION_STOP,
  SANDBOX_MARKER_FILENAME,
  TSX_CACHE_DIR_NAME,
  buildIsolatedEnv,
  cloneDirectoryCow,
  findInheritedGitEnvKeys,
  isFilesystemRoot,
  prepareSandboxDirectory,
  resolveSpawnInvocation,
  slimSandboxDirectory,
} from "../run-isolated-test.mjs";

const RUNNER_PATH = fileURLToPath(new URL("../run-isolated-test.mjs", import.meta.url));
const COMPILE_CACHE = path.join("tmp", "node-compile-cache");

function makeTempDir(prefix) {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

function makeOwnedSandbox(prefix) {
  const dir = makeTempDir(prefix);
  prepareSandboxDirectory(dir);
  return dir;
}

function cleanBaseEnv() {
  return Object.fromEntries(
    Object.entries(process.env).filter(([k]) => !k.toUpperCase().startsWith("GIT_")),
  );
}

test("buildIsolatedEnv rejects inherited GIT_* in strict mode and scrubs them when requested", () => {
  const sandbox = makeTempDir("cindy-iso-unit-");
  try {
    assert.deepEqual(
      findInheritedGitEnvKeys({ GIT_DIR: "/x", GIT_WORK_TREE: "/y", PATH: "/usr/bin" }),
      ["GIT_DIR", "GIT_WORK_TREE"],
    );
    assert.deepEqual(
      findInheritedGitEnvKeys({ Git_Dir: "C:\\repo\\.git", Path: "C:\\Windows" }, { platform: "win32" }),
      ["Git_Dir"],
    );

    assert.throws(
      () =>
        buildIsolatedEnv({
          sandboxRoot: sandbox,
          baseEnv: { PATH: "/usr/bin", GIT_DIR: "/shared/.git" },
          strictGitEnv: true,
        }),
      (err) => err?.code === "ISOLATION_GIT_ENV",
    );

    const scrubbed = buildIsolatedEnv({
      sandboxRoot: sandbox,
      baseEnv: {
        PATH: "/usr/bin",
        GIT_DIR: "/shared/.git",
        SSH_AUTH_SOCK: "/tmp/agent.sock",
      },
      strictGitEnv: false,
    });
    assert.equal(scrubbed.env.TSX_DISABLE_CACHE, "1");
    const cached = buildIsolatedEnv({ sandboxRoot: sandbox, baseEnv: { TSX_DISABLE_CACHE: "1" }, tsxCache: true });
    assert.equal("TSX_DISABLE_CACHE" in cached.env, false);
    assert.equal(scrubbed.env.GIT_DIR, undefined);
    assert.equal(scrubbed.env.SSH_AUTH_SOCK, undefined);
    assert.equal(scrubbed.env.HOME, path.join(sandbox, "home"));
    for (const key of ["TMPDIR", "TEMP", "TMP"]) assert.equal(scrubbed.env[key], path.join(sandbox, "tmp"));
    assert.equal(
      scrubbed.env.NODE_COMPILE_CACHE,
      path.join(sandbox, "tmp", "node-compile-cache"),
    );
  } finally {
    fs.rmSync(sandbox, { recursive: true, force: true });
  }
});

test("slimSandboxDirectory removes read-only heavy assets while keeping logs, marker, and symlink targets intact", () => {
  const sandbox = makeOwnedSandbox("cindy-iso-slim-");
  const outside = makeTempDir("cindy-iso-outside-");
  try {
    const outsideFile = path.join(outside, "precious.txt");
    fs.writeFileSync(outsideFile, "keep-me\n", "utf8");

    const logFile = path.join(sandbox, "logs", "failure.log");
    fs.mkdirSync(path.dirname(logFile), { recursive: true });
    fs.writeFileSync(logFile, "trace\n", "utf8");

    const depsTar = path.join(sandbox, "deps.tar");
    fs.writeFileSync(depsTar, "tarbytes", "utf8");

    const offlineDir = path.join(sandbox, "offline-deps", "pkg");
    fs.mkdirSync(offlineDir, { recursive: true });
    fs.writeFileSync(path.join(offlineDir, "index.js"), "export default 1;\n", "utf8");

    const caches = ["tmp", path.join("tmp", "case-1")].map((dir) => path.join(sandbox, dir, TSX_CACHE_DIR_NAME));
    for (const cache of caches) {
      fs.mkdirSync(cache, { recursive: true });
      fs.writeFileSync(path.join(cache, "17965-0a1b"), "{}", "utf8");
    }
    const compileCache = path.join(sandbox, COMPILE_CACHE);
    fs.mkdirSync(path.join(compileCache, "v22-arm64"), { recursive: true });
    fs.writeFileSync(path.join(compileCache, "v22-arm64", "0a1b"), "bytecode", "utf8");
    const lookalikes = [path.join("tsx-fixture", "case.ts"), path.join("case-1", "node-compile-cache", "0a1b")]
      .map((file) => path.join(sandbox, "tmp", file));
    for (const lookalike of lookalikes) {
      fs.mkdirSync(path.dirname(lookalike), { recursive: true });
      fs.writeFileSync(lookalike, "export {};\n", "utf8");
    }

    const nmPkg = path.join(sandbox, "repo", "node_modules", "ro-pkg");
    fs.mkdirSync(nmPkg, { recursive: true });
    const roFile = path.join(nmPkg, "entry.js");
    fs.writeFileSync(roFile, "module.exports = 1;\n", "utf8");
    fs.symlinkSync(
      outside,
      path.join(sandbox, "repo", "escape-link"),
      process.platform === "win32" ? "junction" : "dir",
    );

    if (process.platform !== "win32") {
      fs.chmodSync(roFile, 0o400);
      fs.chmodSync(nmPkg, 0o500);
      fs.chmodSync(path.join(sandbox, "repo", "node_modules"), 0o500);
    }

    const rebuildable = [depsTar, path.dirname(offlineDir), path.join(sandbox, "repo", "node_modules"), compileCache, ...caches].sort();
    const dry = slimSandboxDirectory(sandbox, { dryRun: true });
    assert.deepEqual(dry.removed.map((entry) => entry.path).sort(), rebuildable);
    assert.deepEqual(rebuildable.filter((entry) => !fs.existsSync(entry)), []);

    const applied = slimSandboxDirectory(sandbox, { dryRun: false });
    assert.deepEqual(applied.removed.map((entry) => entry.path).sort(), rebuildable);
    assert.deepEqual(rebuildable.filter((entry) => fs.existsSync(entry)), []);
    for (const lookalike of lookalikes) assert.equal(fs.readFileSync(lookalike, "utf8"), "export {};\n");
    assert.equal(fs.existsSync(path.join(sandbox, SANDBOX_MARKER_FILENAME)), true);
    assert.equal(fs.readFileSync(logFile, "utf8"), "trace\n");
    assert.equal(fs.readFileSync(outsideFile, "utf8"), "keep-me\n");
  } finally {
    if (process.platform !== "win32") {
      try {
        fs.chmodSync(path.join(sandbox, "repo", "node_modules"), 0o700);
      } catch {}
    }
    fs.rmSync(sandbox, { recursive: true, force: true });
    fs.rmSync(outside, { recursive: true, force: true });
  }
});

test("CLI blocks inherited GIT_DIR with exit 78 and slims heavy assets on failing exit", () => {
  const sandbox = makeTempDir("cindy-iso-cli-");
  try {
    const blocked = spawnSync(
      process.execPath,
      [RUNNER_PATH, "--sandbox", sandbox, "--", process.execPath, "-e", "process.exit(0)"],
      {
        env: { ...process.env, GIT_DIR: "/tmp/shared.git" },
        encoding: "utf8",
      },
    );
    assert.equal(blocked.status, EXIT_ISOLATION_STOP);
    assert.match(blocked.stderr, /ISOLATION STOP/);
    assert.deepEqual(fs.readdirSync(sandbox), []);

    const logPath = path.join(sandbox, "failure.log");
    const receiptPath = path.join(sandbox, "receipt.json");

    const cleanEnv = cleanBaseEnv();
    const probeScript = [
      "const fs = require('node:fs');",
      "const path = require('node:path');",
      "if (process.env.TSX_DISABLE_CACHE !== '1') process.exit(91);",
      "if (Object.keys(process.env).some((k) => k.toUpperCase().startsWith('GIT_'))) process.exit(92);",
      "const nmDir = path.join(process.argv[1], 'node_modules', 'sample');",
      "fs.mkdirSync(nmDir, { recursive: true });",
      "fs.writeFileSync(path.join(nmDir, 'a.js'), '1', 'utf8');",
      "fs.writeFileSync(process.argv[2], 'kept-on-fail', 'utf8');",
      "process.exit(23);",
    ].join(" ");

    const run = spawnSync(
      process.execPath,
      [
        RUNNER_PATH,
        "--sandbox",
        sandbox,
        "--cleanup",
        "slim",
        "--receipt",
        receiptPath,
        "--",
        process.execPath,
        "-e",
        probeScript,
        sandbox,
        logPath,
      ],
      { env: cleanEnv, encoding: "utf8" },
    );

    assert.equal(run.status, 23);
    assert.equal(fs.existsSync(path.join(sandbox, "node_modules")), false);
    assert.equal(fs.existsSync(path.join(sandbox, SANDBOX_MARKER_FILENAME)), true);
    assert.equal(fs.readFileSync(logPath, "utf8"), "kept-on-fail");
    const receipt = JSON.parse(fs.readFileSync(receiptPath, "utf8"));
    assert.equal(receipt.exitCode, 23);
    assert.equal(receipt.tsxDisableCache, "1");
    assert.deepEqual(
      receipt.cleanup.removed.map((entry) => path.relative(sandbox, entry.path)),
      ["node_modules", COMPILE_CACHE],
    );
  } finally {
    fs.rmSync(sandbox, { recursive: true, force: true });
  }
});

test("cloneDirectoryCow refuses non-macOS or existing destination and clones cleanly on macOS", () => {
  const root = makeTempDir("cindy-iso-cow-");
  try {
    const src = path.join(root, "src");
    const dst = path.join(root, "dst");
    fs.mkdirSync(src, { recursive: true });
    fs.writeFileSync(path.join(src, "file.txt"), "hello", "utf8");

    assert.throws(
      () => cloneDirectoryCow(src, dst, { platform: "linux" }),
      /requires macOS/,
    );

    if (process.platform === "darwin") {
      cloneDirectoryCow(src, dst);
      assert.equal(fs.readFileSync(path.join(dst, "file.txt"), "utf8"), "hello");
      assert.throws(() => cloneDirectoryCow(src, dst), /already exists/);
    }
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test("buildIsolatedEnv rejects extra environment values that override isolation settings", () => {
  const sandbox = makeTempDir("cindy-iso-reserved-");
  try {
    for (const key of ["TSX_DISABLE_CACHE", "HOME", "TMPDIR", "NODE_COMPILE_CACHE", "XDG_CACHE_HOME"]) {
      assert.throws(
        () =>
          buildIsolatedEnv({
            sandboxRoot: sandbox,
            baseEnv: { PATH: "/usr/bin" },
            extraEnv: { [key]: "0" },
          }),
        (err) => err?.code === "ISOLATION_FORBIDDEN_ENV",
        key,
      );
    }
    assert.throws(
      () =>
        buildIsolatedEnv({
          sandboxRoot: sandbox,
          baseEnv: { Path: "C:\\Windows" },
          extraEnv: { Tmp: "D:\\elsewhere" },
          platform: "win32",
        }),
      (err) => err?.code === "ISOLATION_FORBIDDEN_ENV",
    );
    const ok = buildIsolatedEnv({
      sandboxRoot: sandbox,
      baseEnv: { PATH: "/usr/bin" },
      extraEnv: { MY_FLAG: "1" },
    });
    assert.equal(ok.env.MY_FLAG, "1");
    assert.equal(ok.env.TSX_DISABLE_CACHE, "1");
  } finally {
    fs.rmSync(sandbox, { recursive: true, force: true });
  }
});

test("each cleanup mode drops the tsx cache of its own run and only none keeps the node compile cache", () => {
  const root = makeTempDir("cindy-iso-tsx-");
  try {
    const shared = path.join(root, "shared-tmp");
    fs.mkdirSync(shared);
    const probe = path.join(root, "probe.ts");
    fs.writeFileSync(probe, "const ready: boolean = true;\nif (!ready) process.exit(1);\n", "utf8");
    const env = Object.fromEntries(
      Object.entries(process.env).filter(([k]) => !k.toUpperCase().startsWith("GIT_")),
    );
    Object.assign(env, { TMPDIR: shared, TEMP: shared, TMP: shared, TSX_DISABLE_CACHE: "1" });
    const batch = ["first.test.cjs", "second.test.cjs"].map((name) => path.join(root, name));
    fs.writeFileSync(batch[0], [
      "const { execFileSync } = require('node:child_process');",
      "const fs = require('node:fs'); const os = require('node:os'); const path = require('node:path');",
      "execFileSync(process.execPath, ['--import', 'tsx', process.env.PROBE]);",
      "const [name] = fs.readdirSync(os.tmpdir()).filter((entry) => entry.startsWith('tsx-'));",
      "const cache = path.join(os.tmpdir(), name);",
      "fs.cpSync(cache, path.join(os.tmpdir(), 'case-1', name), { recursive: true });",
      "fs.writeFileSync(process.env.REPORT, JSON.stringify(fs.readdirSync(cache)));",
    ].join("\n"), "utf8");
    fs.writeFileSync(batch[1], "", "utf8");

    const compiled = (name) => path.join(root, name, COMPILE_CACHE, "earlier");
    for (const name of ["another-run", "default", "all", "none"]) {
      prepareSandboxDirectory(path.join(root, name));
      fs.mkdirSync(path.dirname(compiled(name)), { recursive: true });
      fs.writeFileSync(compiled(name), "bytecode", "utf8");
    }
    for (const cleanup of ["default", "all", "none"]) {
      const sandbox = path.join(root, cleanup);
      const stale = path.join(sandbox, "tmp", TSX_CACHE_DIR_NAME, "stale");
      fs.mkdirSync(path.dirname(stale), { recursive: true });
      fs.writeFileSync(stale, "{}", "utf8");
      fs.mkdirSync(path.join(sandbox, "node_modules"));
      const report = path.join(root, cleanup + ".json");
      const run = spawnSync(
        process.execPath,
        [
          RUNNER_PATH, "--sandbox", sandbox, ...(cleanup === "default" ? [] : ["--cleanup", cleanup]),
          "--env", "PROBE=" + probe, "--env", "REPORT=" + report,
          "--", process.execPath, "--test", "--test-concurrency=1", ...batch,
        ],
        { cwd: path.dirname(RUNNER_PATH), env, encoding: "utf8" },
      );
      assert.equal(run.status, 0, run.stdout + run.stderr);
      const cached = JSON.parse(fs.readFileSync(report, "utf8"));
      assert.ok(cached.length > 0, cleanup);
      assert.equal(cached.includes("stale"), false, cleanup);
      const left = fs.readdirSync(root, { recursive: true }).filter((entry) => path.basename(entry).startsWith("tsx-"));
      assert.deepEqual(left, [], cleanup);
      assert.equal(fs.existsSync(path.join(sandbox, "tmp", "case-1")), cleanup !== "all", cleanup);
      assert.equal(fs.existsSync(path.join(sandbox, "node_modules")), cleanup === "none", cleanup);
      assert.equal(fs.existsSync(path.dirname(compiled(cleanup))), cleanup === "none", cleanup);
      assert.equal(fs.existsSync(compiled(cleanup)), cleanup === "none", cleanup);
      assert.equal(fs.existsSync(compiled("another-run")), true, cleanup);
    }
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test("a reused sandbox whose tmp is a link never loses files outside the sandbox", () => {
  const root = makeTempDir("cindy-iso-linked-tmp-");
  try {
    const outside = [TSX_CACHE_DIR_NAME, "node-compile-cache"].map((dir) => path.join(root, "outside", dir, "kept"));
    for (const file of outside) {
      fs.mkdirSync(path.dirname(file), { recursive: true });
      fs.writeFileSync(file, "{}", "utf8");
    }
    const sandbox = path.join(root, "sandbox");
    prepareSandboxDirectory(sandbox);
    fs.symlinkSync(path.join(root, "outside"), path.join(sandbox, "tmp"), process.platform === "win32" ? "junction" : "dir");
    for (const cleanup of ["none", "slim", "all"]) {
      if (!fs.existsSync(sandbox)) {
        prepareSandboxDirectory(sandbox);
        fs.symlinkSync(path.join(root, "outside"), path.join(sandbox, "tmp"), process.platform === "win32" ? "junction" : "dir");
      }
      const run = spawnSync(
        process.execPath,
        [RUNNER_PATH, "--scrub-git-env", "--sandbox", sandbox, "--cleanup", cleanup, "--", process.execPath, "-e", ""],
        { encoding: "utf8" },
      );
      assert.equal(run.status, 0, run.stderr);
      assert.deepEqual(outside.map((file) => fs.existsSync(file)), [true, true], cleanup);
    }
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test("CLI --cleanup none drops the tsx cache of an owned sandbox under a linked parent without touching anything else", () => {
  const root = makeTempDir("cindy-iso-none-");
  const realSandbox = path.join(root, "real", "sandbox");
  const locked = path.join(realSandbox, "locked");
  try {
    prepareSandboxDirectory(realSandbox);
    fs.mkdirSync(locked, { recursive: true });
    if (process.platform !== "win32") fs.chmodSync(locked, 0o000);
    const linkedParent = path.join(root, "linked-parent");
    fs.symlinkSync(path.join(root, "real"), linkedParent, process.platform === "win32" ? "junction" : "dir");
    const sandboxViaLink = path.join(linkedParent, "sandbox");
    const script = [
      "const fs = require('node:fs'); const path = require('node:path');",
      "fs.mkdirSync(path.join(process.env.TMPDIR, process.argv[1]));",
      "fs.writeFileSync(path.join(process.env.TMPDIR, 'deps.tar'), 'kept');",
    ].join(" ");
    const run = spawnSync(
      process.execPath,
      [RUNNER_PATH, "--sandbox", sandboxViaLink, "--cleanup", "none", "--", process.execPath, "-e", script, TSX_CACHE_DIR_NAME],
      {
        env: cleanBaseEnv(),
        encoding: "utf8",
      },
    );
    assert.equal(run.status, 0, run.stderr);
    assert.equal(fs.existsSync(path.join(realSandbox, "tmp", TSX_CACHE_DIR_NAME)), false);
    assert.equal(fs.readFileSync(path.join(realSandbox, "tmp", "deps.tar"), "utf8"), "kept");
    if (process.platform !== "win32") assert.equal(fs.statSync(locked).mode & 0o777, 0);
  } finally {
    if (process.platform !== "win32") fs.chmodSync(locked, 0o700);
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test("CLI exits 78 when --env tries to override TSX_DISABLE_CACHE", () => {
  const run = spawnSync(
    process.execPath,
    [RUNNER_PATH, "--env", "TSX_DISABLE_CACHE=0", "--", process.execPath, "-e", "process.exit(0)"],
    {
      env: Object.fromEntries(
        Object.entries(process.env).filter(([k]) => !k.toUpperCase().startsWith("GIT_")),
      ),
      encoding: "utf8",
    },
  );
  assert.equal(run.status, EXIT_ISOLATION_STOP);
  assert.match(run.stderr, /TSX_DISABLE_CACHE/);
});

test("resolveSpawnInvocation passes commands through on POSIX and wraps Windows shims in cmd.exe", () => {
  assert.deepEqual(
    resolveSpawnInvocation(["pnpm", "test"], { platform: "linux" }),
    { command: "pnpm", args: ["test"], env: {}, options: {} },
  );

  const viaCorepack = resolveSpawnInvocation(["pnpm", "test"], {
    platform: "win32",
    npmExecPath: undefined,
    env: { COMSPEC: "C:\\Windows\\System32\\cmd.exe" },
  });
  assert.equal(viaCorepack.command, "C:\\Windows\\System32\\cmd.exe");
  assert.equal(viaCorepack.options.windowsVerbatimArguments, true);
  assert.equal(viaCorepack.env.CINDY_PNPM_CMD_ARG_0, "pnpm");
  assert.equal(viaCorepack.env.CINDY_PNPM_CMD_ARG_1, "test");

  const viaJsEntry = resolveSpawnInvocation(["pnpm", "test"], {
    platform: "win32",
    npmExecPath: "C:\\pnpm\\pnpm.cjs",
  });
  assert.equal(viaJsEntry.command, process.execPath);
  assert.deepEqual(viaJsEntry.args, ["C:\\pnpm\\pnpm.cjs", "test"]);

  const shim = "C:\\tools\\yarn.cmd";
  const wrapped = resolveSpawnInvocation(["yarn", "test"], {
    platform: "win32",
    cwd: "C:\\repo",
    env: { PATH: "C:\\tools", COMSPEC: "cmd.exe" },
    exists: (candidate) => candidate.toLowerCase() === shim.toLowerCase(),
  });
  assert.equal(wrapped.command, "cmd.exe");
  assert.equal(wrapped.options.windowsVerbatimArguments, true);
  assert.equal(wrapped.env.CINDY_PNPM_CMD_ARG_0, shim);

  const exe = resolveSpawnInvocation(["node", "-v"], {
    platform: "win32",
    cwd: "C:\\repo",
    env: { PATH: "C:\\nodejs" },
    exists: (candidate) => candidate.toLowerCase() === "c:\\nodejs\\node.exe",
  });
  assert.equal(exe.command.toLowerCase(), "c:\\nodejs\\node.exe");
  assert.deepEqual(exe.args, ["-v"]);
});

test("slimSandboxDirectory restores access to unreadable directories and reports unrecoverable ones", { skip: process.platform === "win32" || process.getuid?.() === 0 }, () => {
  const sandbox = makeOwnedSandbox("cindy-iso-eacces-");
  try {
    const hidden = path.join(sandbox, "locked");
    fs.mkdirSync(path.join(hidden, "node_modules", "pkg"), { recursive: true });
    fs.writeFileSync(path.join(hidden, "node_modules", "pkg", "a.js"), "1", "utf8");
    fs.writeFileSync(path.join(hidden, "keep.log"), "log", "utf8");
    fs.chmodSync(hidden, 0o100);

    const result = slimSandboxDirectory(sandbox);
    assert.deepEqual(result.failed, []);
    assert.equal(result.removed.length, 1);
    assert.equal(fs.existsSync(path.join(hidden, "node_modules")), false);
    assert.equal(fs.readFileSync(path.join(hidden, "keep.log"), "utf8"), "log");
  } finally {
    try {
      fs.chmodSync(path.join(sandbox, "locked"), 0o700);
    } catch {}
    fs.rmSync(sandbox, { recursive: true, force: true });
  }
});

test("slimSandboxDirectory removes heavy assets under readable but non-searchable directories", { skip: process.platform === "win32" || process.getuid?.() === 0 }, () => {
  const sandbox = makeOwnedSandbox("cindy-iso-nosearch-");
  const locked = path.join(sandbox, "locked");
  try {
    fs.mkdirSync(path.join(locked, "node_modules"), { recursive: true });
    fs.writeFileSync(path.join(locked, "node_modules", "a.js"), "1", "utf8");
    fs.chmodSync(locked, 0o400);

    const result = slimSandboxDirectory(sandbox);
    assert.deepEqual(result.failed, []);
    assert.equal(result.removed.length, 1);
    assert.equal(fs.existsSync(path.join(locked, "node_modules")), false);
  } finally {
    try {
      fs.chmodSync(locked, 0o700);
    } catch {}
    fs.rmSync(sandbox, { recursive: true, force: true });
  }
});

test("CLI still slims the sandbox and writes the receipt when Ctrl-C reaches the whole process group", { skip: process.platform === "win32" }, async () => {
  const sandbox = makeTempDir("cindy-iso-sigint-");
  const receiptPath = path.join(sandbox, "receipt.json");
  try {
    const cleanEnv = Object.fromEntries(
      Object.entries(process.env).filter(([k]) => !k.toUpperCase().startsWith("GIT_")),
    );
    const script = [
      "const fs = require('node:fs');",
      "fs.mkdirSync(process.env.HOME + '/node_modules', { recursive: true });",
      "process.stdout.write('ready\\n');",
      "setInterval(() => {}, 1000);",
    ].join(" ");
    const runner = spawn(
      process.execPath,
      [RUNNER_PATH, "--sandbox", sandbox, "--receipt", receiptPath, "--", process.execPath, "-e", script],
      { env: cleanEnv, detached: true, stdio: ["ignore", "pipe", "inherit"] },
    );
    await new Promise((resolve, reject) => {
      runner.once("error", reject);
      runner.stdout.once("data", resolve);
    });
    const exited = new Promise((resolve) => runner.once("exit", (code, signal) => resolve({ code, signal })));
    process.kill(-runner.pid, "SIGINT");
    const { code, signal } = await exited;
    assert.equal(signal, null);
    assert.equal(code, 130);
    assert.equal(fs.existsSync(path.join(sandbox, "home", "node_modules")), false);
    assert.equal(JSON.parse(fs.readFileSync(receiptPath, "utf8")).exitCode, 130);
  } finally {
    fs.rmSync(sandbox, { recursive: true, force: true });
  }
});

test("isolated node tests share local capacity with builds and release on failure", async () => {
  const lockDir = makeTempDir("cindy-iso-budget-");
  const acquire = options => acquireLocalWorkBudget({ ...options, lockDir, capacity: () => 4 });
  const build = await acquire({ label: "build", requested: 2, env: {} });
  try {
    const cmd = [process.execPath, "--import", "tsx", "--test", "--test-concurrency", "4",
      "--test-reporter=spec", "a.test.ts", "b.test.ts"];
    await assert.rejects(withNodeTestBudget(cmd, {}, async args => {
      assert.deepEqual(args, [...cmd.slice(0, 4), "--test-concurrency=1", ...cmd.slice(6)]);
      assert.equal(fs.readdirSync(lockDir).length, 3);
      throw new Error("failed run");
    }, acquire), /failed run/);
    assert.equal(fs.readdirSync(lockDir).length, 2);
    assert.equal(cmd[4], "--test-concurrency");
  } finally {
    await build.release();
    fs.rmSync(lockDir, { recursive: true, force: true });
  }
});

test("node test worker limits respect file counts, explicit caps and the option terminator", async () => {
  for (const [args, requested, actual] of [
    [["--test", "one.mjs"], 1, ["--test", "--test-concurrency=1", "one.mjs"]],
    [["--test-concurrency=2", "--test", "--", "*.test.js"], 2, ["--test-concurrency=1", "--test", "--", "*.test.js"]],
    [["--require", "loader", "--test", "--test-concurrency=1"], 1, ["--require", "loader", "--test", "--test-concurrency=1"]],
    [["--test-coverage-exclude", "fixtures/**", "--test", "--test-concurrency=3", "a.mjs", "b.mjs", "c.mjs"], 3, ["--test-coverage-exclude", "fixtures/**", "--test", "--test-concurrency=1", "a.mjs", "b.mjs", "c.mjs"]],
  ]) {
    let released = false;
    const code = await withNodeTestBudget(["node", ...args], {}, command => {
      assert.deepEqual(command, ["node", ...actual]);
      return 23;
    }, async options => {
      assert.equal(options.requested, requested);
      return { workers: 1, release: async () => { released = true; } };
    });
    assert.equal(code, 23);
    assert.equal(released, true);
  }
});

test("isolation budgets Host package scripts before the sandbox sets CI and replaces TMPDIR", async () => {
  const host = ["pnpm", "--filter", "@cindy/host"];
  for (const [prefix, flags, requested] of [
    [[...host, "test"], [], Math.min(3, Math.max(1, os.availableParallelism() - 1))],
    [[...host, "test"], ["--test-concurrency=12"], 3],
    [[...host, "run", "test:shard", "1/2"], ["--test-concurrency", "2"], 2],
    [["pnpm.cmd", "--filter=@cindy/host", "test:files", "--"], ["--test-concurrency=1"], 1],
  ]) {
    const command = [...prefix, ...flags, "--test-reporter=tap"];
    const result = await withNodeTestBudget(command, {}, args => args, async options => {
      assert.equal(options.requested, requested);
      return { workers: 1, async release() {} };
    });
    assert.deepEqual(result, [...prefix, "--test-concurrency=1", "--test-reporter=tap"]);
    assert.equal(await withNodeTestBudget(command, { CI: "true" }, args => args, assert.fail), command);
  }
});

test("isolation leaves CI, nested tests, script arguments and invalid options to the original runner", async () => {
  for (const [env, command] of [
    [{ CI: "1" }, ["node", "--test"]],
    [{ GITHUB_ACTIONS: "true" }, ["node", "--test"]],
    [{ NODE_TEST_CONTEXT: "child-v8" }, ["node", "--test"]],
    [{ VITEST_WORKER_ID: "2" }, ["node", "--test"]],
    [{}, ["node", "tool.mjs", "--test"]],
    [{}, ["node", "--", "--test"]],
    [{}, ["pnpm", "--test"]],
    [{}, ["pnpm", "--filter", "@cindy/host", "build"]],
    [{}, ["pnpm", "--filter", "@cindy/other", "test"]],
    [{}, ["node", "--test", "--watch"]],
    [{}, ["node", "--test", "--watch-path=tests"]],
    [{}, ["node", "--test", "--eval=1"]],
    [{}, ["node", "--test", "--experimental-test-isolation", "none"]],
    [{}, ["node", "--test", "--test-concurrency=0"]],
    [{}, ["node", "--test", "--test-concurrency=1", "--test-concurrency=2"]],
  ]) {
    const result = await withNodeTestBudget(command, env, args => args, assert.fail);
    assert.equal(result, command);
  }
});

test("only runs that start their test files in batches use a tsx cache", async () => {
  const four = ["a.test.ts", "b.test.ts", "c.test.mjs", "d.test.mjs"];
  for (const [command, workers, batched, env = {}] of [
    [["node", "--import", "tsx", "--test", "a.test.ts"], 1, false],
    [["node", "--test", ...four], 4, false],
    [["node", "--test", ...four], 3, true],
    [["node", "--test", "--test-concurrency=1", ...four], 1, true],
    [["node", "--test", "src/**/*.test.ts"], 14, true],
    [["node", "--test"], 14, true],
    [["pnpm", "test"], 0, true],
    [["pnpm.cmd", "--filter", "host", "test"], 0, true],
    [["pnpm", "exec", "node", "--test", "src/**/*.test.ts"], 0, true],
    [["pnpm", "exec", "node", "--test", "a.test.ts"], 0, false],
    [["pnpm", "exec", "bash", "-c", "node --test a.test.ts; exit $?"], 0, false],
    [["bash", "-c", "cd apps/host && node --test src/**/*.test.ts; exit $?"], 0, false],
    [["node", "run-all.mjs"], 0, false],
    [["node", "--test", "--test-concurrency=4", ...four], 0, false, { CI: "1" }],
    [["node", "--test", "--test-concurrency=2", ...four], 0, true, { NODE_TEST_CONTEXT: "child-v8" }],
  ]) {
    const seen = await withNodeTestBudget(command, env, (_, plan) => plan, async () => ({ workers, async release() {} }));
    assert.deepEqual(seen, { batched }, command.join(" "));
  }
});

test("CLI budgets node tests before isolating CI and temporary directories", () => {
  const sandbox = makeTempDir("cindy-iso-node-cli-");
  try {
    const file = path.join(sandbox, "example.test.mjs");
    const second = path.join(sandbox, "second.test.mjs");
    const receipt = path.join(sandbox, "receipt.json");
    fs.writeFileSync(file, 'import assert from "node:assert/strict"; assert.equal(process.env.CI, "1");\n');
    fs.copyFileSync(file, second);
    const env = { ...process.env, TMPDIR: sandbox, TEMP: sandbox, TMP: sandbox };
    for (const key of ["CI", "GITHUB_ACTIONS", "NODE_TEST_CONTEXT", "VITEST_WORKER_ID"]) delete env[key];
    for (const [cap, files, tsxDisableCache] of [[8, [file], "1"], [1, [file, second], undefined]]) {
      const child = spawnSync(process.execPath, [
        RUNNER_PATH, "--scrub-git-env", "--cleanup", "all", "--receipt", receipt,
        "--", process.execPath, "--test", "--test-concurrency=" + cap, ...files,
      ], { encoding: "utf8", env, timeout: 30000 });
      assert.equal(child.status, 0, child.stdout + child.stderr);
      const summary = JSON.parse(fs.readFileSync(receipt, "utf8"));
      assert.deepEqual(summary.command, [process.execPath, "--test", "--test-concurrency=1", ...files]);
      assert.equal(summary.tsxDisableCache, tsxDisableCache);
      assert.equal(fs.existsSync(summary.sandboxRoot), false);
    }
    assert.deepEqual(fs.readdirSync(path.join(sandbox, "cindy-work-v1-" + (process.getuid?.() ?? "local"))), []);
  } finally {
    fs.rmSync(sandbox, { recursive: true, force: true });
  }
});

test("CLI refuses existing non-empty directory without sandbox marker across slim, all, and none", () => {
  const root = makeTempDir("cindy-iso-unowned-");
  try {
    const cleanEnv = cleanBaseEnv();
    for (const cleanup of ["slim", "all", "none"]) {
      const target = path.join(root, `existing-${cleanup}`);
      fs.mkdirSync(path.join(target, "node_modules", "pkg"), { recursive: true });
      fs.writeFileSync(path.join(target, "node_modules", "pkg", "index.js"), "keep\n", "utf8");
      fs.writeFileSync(path.join(target, "README.md"), "precious\n", "utf8");

      const run = spawnSync(
        process.execPath,
        [RUNNER_PATH, "--sandbox", target, "--cleanup", cleanup, "--", process.execPath, "-e", "process.exit(0)"],
        { env: cleanEnv, encoding: "utf8" },
      );
      assert.equal(run.status, EXIT_ISOLATION_STOP, cleanup);
      assert.match(run.stderr, /ISOLATION STOP/, cleanup);
      assert.equal(fs.readFileSync(path.join(target, "node_modules", "pkg", "index.js"), "utf8"), "keep\n", cleanup);
      assert.equal(fs.readFileSync(path.join(target, "README.md"), "utf8"), "precious\n", cleanup);
    }
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test("CLI rejects filesystem root, host TMPDIR/HOME, symlinks, files, and spoofed markers", () => {
  const root = makeTempDir("cindy-iso-invalid-targets-");
  try {
    const env = cleanBaseEnv();
    assert.equal(isFilesystemRoot(path.parse(root).root), true);
    assert.equal(isFilesystemRoot(root), false);

    const rootTarget = path.parse(root).root;
    const rootRun = spawnSync(
      process.execPath,
      [RUNNER_PATH, "--sandbox", rootTarget, "--cleanup", "none", "--", process.execPath, "-e", "process.exit(0)"],
      { env, encoding: "utf8" },
    );
    assert.equal(rootRun.status, EXIT_ISOLATION_STOP);
    assert.match(rootRun.stderr, /filesystem root/);
    assert.throws(
      () => prepareSandboxDirectory(rootTarget),
      (err) => err?.code === "ISOLATION_INVALID_SANDBOX",
    );

    const disposableTmp = makeTempDir("cindy-iso-host-tmp-");
    const disposableHome = makeOwnedSandbox("cindy-iso-host-home-");
    try {
      const hostOverrideEnv = {
        ...env,
        TMPDIR: disposableTmp,
        TEMP: disposableTmp,
        TMP: disposableTmp,
        HOME: disposableHome,
        USERPROFILE: disposableHome,
      };
      for (const hostDir of [disposableTmp, disposableHome]) {
        const hostRun = spawnSync(
          process.execPath,
          [RUNNER_PATH, "--sandbox", hostDir, "--cleanup", "none", "--", process.execPath, "-e", "process.exit(0)"],
          { env: hostOverrideEnv, encoding: "utf8" },
        );
        assert.equal(hostRun.status, EXIT_ISOLATION_STOP, hostDir);
        assert.match(hostRun.stderr, /host directory/, hostDir);
      }
      assert.deepEqual(fs.readdirSync(disposableTmp), []);
      assert.equal(fs.existsSync(path.join(disposableHome, SANDBOX_MARKER_FILENAME)), true);
    } finally {
      fs.rmSync(disposableTmp, { recursive: true, force: true });
      fs.rmSync(disposableHome, { recursive: true, force: true });
    }

    const regularFile = path.join(root, "plain.txt");
    fs.writeFileSync(regularFile, "keep", "utf8");
    const realTarget = makeOwnedSandbox("cindy-iso-link-target-");
    const targetFile = path.join(realTarget, "inside.txt");
    fs.writeFileSync(targetFile, "untouched", "utf8");
    const dirLink = path.join(root, "dir-link");
    fs.symlinkSync(realTarget, dirLink, process.platform === "win32" ? "junction" : "dir");

    const invalidTargets = [regularFile, dirLink];
    if (process.platform !== "win32") {
      const danglingLink = path.join(root, "dangling-link");
      fs.symlinkSync(path.join(root, "does-not-exist"), danglingLink);
      invalidTargets.push(danglingLink);

      const spoofed = path.join(root, "spoofed-marker");
      fs.mkdirSync(spoofed, { recursive: true });
      fs.symlinkSync(
        path.join(realTarget, SANDBOX_MARKER_FILENAME),
        path.join(spoofed, SANDBOX_MARKER_FILENAME),
      );
      invalidTargets.push(spoofed);
    }

    try {
      for (const target of invalidTargets) {
        for (const cleanup of ["slim", "all", "none"]) {
          const run = spawnSync(
            process.execPath,
            [RUNNER_PATH, "--sandbox", target, "--cleanup", cleanup, "--", process.execPath, "-e", "process.exit(0)"],
            { env, encoding: "utf8" },
          );
          assert.equal(run.status, EXIT_ISOLATION_STOP, `${target} (${cleanup})`);
          assert.match(run.stderr, /ISOLATION STOP/, `${target} (${cleanup})`);
        }
      }
      assert.equal(fs.readFileSync(regularFile, "utf8"), "keep");
      assert.equal(fs.readFileSync(targetFile, "utf8"), "untouched");
    } finally {
      fs.rmSync(realTarget, { recursive: true, force: true });
    }
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test("CLI avoids side effects on early failures and supports create, reuse, and cleanup lifecycle", () => {
  const root = makeTempDir("cindy-iso-lifecycle-");
  try {
    const env = cleanBaseEnv();
    const missingSandbox = path.join(root, "nested", "new-sandbox");
    const emptySandbox = path.join(root, "precreated-empty");
    fs.mkdirSync(emptySandbox, { recursive: true });

    const gitFailMissing = spawnSync(
      process.execPath,
      [RUNNER_PATH, "--sandbox", missingSandbox, "--", process.execPath, "-e", "process.exit(0)"],
      { env: { ...env, GIT_DIR: "/tmp/shared.git" }, encoding: "utf8" },
    );
    assert.equal(gitFailMissing.status, EXIT_ISOLATION_STOP);
    assert.equal(fs.existsSync(path.join(root, "nested")), false);

    const envFailEmpty = spawnSync(
      process.execPath,
      [RUNNER_PATH, "--sandbox", emptySandbox, "--env", "TSX_DISABLE_CACHE=0", "--", process.execPath, "-e", "process.exit(0)"],
      { env, encoding: "utf8" },
    );
    assert.equal(envFailEmpty.status, EXIT_ISOLATION_STOP);
    assert.deepEqual(fs.readdirSync(emptySandbox), []);

    const sandbox = path.join(root, "child", "sandbox");
    const first = spawnSync(
      process.execPath,
      [
        RUNNER_PATH,
        "--sandbox",
        sandbox,
        "--cleanup",
        "none",
        "--",
        process.execPath,
        "-e",
        "const fs=require('node:fs'),p=require('node:path');fs.mkdirSync(p.join(process.argv[1],'node_modules','a'),{recursive:true});fs.writeFileSync(p.join(process.argv[1],'run.log'),'ok','utf8');",
        sandbox,
      ],
      { env, encoding: "utf8" },
    );
    assert.equal(first.status, 0);
    assert.equal(fs.existsSync(path.join(sandbox, SANDBOX_MARKER_FILENAME)), true);
    assert.equal(fs.existsSync(path.join(sandbox, "node_modules")), true);
    if (process.platform !== "win32") {
      assert.equal(fs.lstatSync(path.join(sandbox, SANDBOX_MARKER_FILENAME)).mode & 0o777, 0o600);
    }

    const second = spawnSync(
      process.execPath,
      [RUNNER_PATH, "--sandbox", sandbox, "--cleanup", "slim", "--", process.execPath, "-e", "process.exit(0)"],
      { env, encoding: "utf8" },
    );
    assert.equal(second.status, 0);
    assert.equal(fs.existsSync(path.join(sandbox, "node_modules")), false);
    assert.equal(fs.readFileSync(path.join(sandbox, "run.log"), "utf8"), "ok");
    assert.equal(fs.existsSync(path.join(sandbox, SANDBOX_MARKER_FILENAME)), true);

    const third = spawnSync(
      process.execPath,
      [RUNNER_PATH, "--sandbox", sandbox, "--cleanup", "all", "--", process.execPath, "-e", "process.exit(0)"],
      { env, encoding: "utf8" },
    );
    assert.equal(third.status, 0);
    assert.equal(fs.existsSync(sandbox), false);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test("slimSandboxDirectory refuses unowned directories without deleting files or changing permissions", () => {
  const dir = makeTempDir("cindy-iso-direct-slim-");
  const sub = path.join(dir, "locked");
  try {
    fs.mkdirSync(path.join(sub, "node_modules"), { recursive: true });
    fs.writeFileSync(path.join(sub, "node_modules", "a.js"), "1", "utf8");
    if (process.platform !== "win32" && process.getuid?.() !== 0) {
      fs.chmodSync(sub, 0o500);
    }
    assert.throws(
      () => slimSandboxDirectory(dir, { dryRun: true }),
      (err) => err?.code === "ISOLATION_UNOWNED_SANDBOX",
    );
    assert.throws(
      () => slimSandboxDirectory(dir, { dryRun: false }),
      (err) => err?.code === "ISOLATION_UNOWNED_SANDBOX",
    );
    assert.equal(fs.existsSync(path.join(sub, "node_modules", "a.js")), true);
    if (process.platform !== "win32" && process.getuid?.() !== 0) {
      assert.equal(fs.lstatSync(sub).mode & 0o777, 0o500);
    }
  } finally {
    if (process.platform !== "win32") {
      try {
        fs.chmodSync(sub, 0o700);
      } catch {}
    }
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("CLI blocks cleanup and receipt writes when sandbox marker is removed, dir is swapped, or receipt aliases marker", () => {
  const root = makeTempDir("cindy-iso-tamper-");
  try {
    const env = cleanBaseEnv();

    const tamperSandbox = path.join(root, "tamper");
    const tamperReceipt = path.join(root, "tamper-receipt.json");
    const tamperRun = spawnSync(
      process.execPath,
      [
        RUNNER_PATH,
        "--sandbox",
        tamperSandbox,
        "--cleanup",
        "all",
        "--receipt",
        tamperReceipt,
        "--",
        process.execPath,
        "-e",
        "const fs=require('node:fs'),p=require('node:path');fs.writeFileSync(p.join(process.argv[1],'keep.txt'),'1');fs.unlinkSync(p.join(process.argv[1],process.argv[2]));",
        tamperSandbox,
        SANDBOX_MARKER_FILENAME,
      ],
      { env, encoding: "utf8" },
    );
    assert.equal(tamperRun.status, EXIT_ISOLATION_STOP);
    assert.equal(fs.existsSync(path.join(tamperSandbox, "keep.txt")), true);
    assert.equal(JSON.parse(fs.readFileSync(tamperReceipt, "utf8")).cleanupBlocked, true);

    const swapSandbox = path.join(root, "swap");
    const replacement = path.join(root, "replacement");
    fs.mkdirSync(replacement, { recursive: true });
    fs.writeFileSync(path.join(replacement, "receipt.json"), "precious-receipt\n", "utf8");
    const swapRun = spawnSync(
      process.execPath,
      [
        RUNNER_PATH,
        "--sandbox",
        swapSandbox,
        "--cleanup",
        "slim",
        "--receipt",
        path.join(swapSandbox, "receipt.json"),
        "--",
        process.execPath,
        "-e",
        "const fs=require('node:fs');fs.renameSync(process.argv[1],process.argv[2]);fs.renameSync(process.argv[3],process.argv[1]);",
        swapSandbox,
        path.join(root, "swap-moved"),
        replacement,
      ],
      { env, encoding: "utf8" },
    );
    assert.equal(swapRun.status, EXIT_ISOLATION_STOP);
    assert.match(swapRun.stderr, /identity changed/);
    assert.equal(fs.readFileSync(path.join(swapSandbox, "receipt.json"), "utf8"), "precious-receipt\n");

    const allSandbox = path.join(root, "all-box");
    const inBoxRun = spawnSync(
      process.execPath,
      [RUNNER_PATH, "--sandbox", allSandbox, "--cleanup", "all", "--receipt", path.join(allSandbox, "receipt.json"), "--", process.execPath, "-e", "process.exit(0)"],
      { env, encoding: "utf8" },
    );
    assert.equal(inBoxRun.status, EXIT_ISOLATION_STOP);
    assert.match(inBoxRun.stderr, /--receipt cannot be inside sandbox/);
    assert.equal(fs.existsSync(allSandbox), false);

    const markerRun = spawnSync(
      process.execPath,
      [RUNNER_PATH, "--sandbox", allSandbox, "--cleanup", "slim", "--receipt", path.join(allSandbox, SANDBOX_MARKER_FILENAME), "--", process.execPath, "-e", "process.exit(0)"],
      { env, encoding: "utf8" },
    );
    assert.equal(markerRun.status, EXIT_ISOLATION_STOP);
    assert.match(markerRun.stderr, /--receipt cannot overwrite sandbox marker/);
    assert.equal(fs.existsSync(allSandbox), false);

    if (process.platform !== "win32") {
      const danglingSandbox = path.join(root, "dangling-receipt-box");
      const danglingReceipt = path.join(root, "dangling-receipt.json");
      fs.symlinkSync(path.join(danglingSandbox, SANDBOX_MARKER_FILENAME), danglingReceipt);
      const danglingRun = spawnSync(
        process.execPath,
        [RUNNER_PATH, "--sandbox", danglingSandbox, "--cleanup", "slim", "--receipt", danglingReceipt, "--", process.execPath, "-e", "process.exit(0)"],
        { env, encoding: "utf8" },
      );
      assert.equal(danglingRun.status, EXIT_ISOLATION_STOP);
      assert.match(danglingRun.stderr, /--receipt cannot be a symbolic link/);
      assert.equal(fs.existsSync(danglingSandbox), false);

      const hardlinkSandbox = makeOwnedSandbox("cindy-iso-hardlink-receipt-");
      const hardlinkReceipt = path.join(root, "marker-hardlink-receipt.json");
      try {
        fs.linkSync(path.join(hardlinkSandbox, SANDBOX_MARKER_FILENAME), hardlinkReceipt);
        const hardlinkRun = spawnSync(
          process.execPath,
          [RUNNER_PATH, "--sandbox", hardlinkSandbox, "--cleanup", "slim", "--receipt", hardlinkReceipt, "--", process.execPath, "-e", "process.exit(0)"],
          { env, encoding: "utf8" },
        );
        assert.equal(hardlinkRun.status, EXIT_ISOLATION_STOP);
        assert.match(hardlinkRun.stderr, /--receipt cannot overwrite sandbox marker/);
        const reuseRun = spawnSync(
          process.execPath,
          [RUNNER_PATH, "--sandbox", hardlinkSandbox, "--cleanup", "slim", "--", process.execPath, "-e", "process.exit(0)"],
          { env, encoding: "utf8" },
        );
        assert.equal(reuseRun.status, 0, reuseRun.stderr);
      } finally {
        fs.rmSync(hardlinkSandbox, { recursive: true, force: true });
      }
    }
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test("CLI tolerates zero-inode filesystems while still blocking host directories and direct marker overwrite", () => {
  const root = makeTempDir("cindy-iso-zero-ino-");
  const preloadPath = path.join(root, "zero-ino-preload.mjs");
  fs.writeFileSync(
    preloadPath,
    [
      "import fs from 'node:fs';",
      "const zero = (st) => {",
      "  if (st && typeof st.ino === 'bigint') Object.defineProperty(st, 'ino', { value: 0n, configurable: true });",
      "  return st;",
      "};",
      "for (const name of ['statSync', 'lstatSync', 'fstatSync']) {",
      "  const orig = fs[name];",
      "  fs[name] = function wrapped(...args) { return zero(orig.apply(this, args)); };",
      "}",
    ].join("\n"),
    "utf8",
  );
  const preloadUrl = pathToFileURL(preloadPath).href;
  const env = cleanBaseEnv();
  try {
    const slimBox = path.join(root, "slim-box");
    const slimReceipt = path.join(root, "slim-receipt.json");
    const slimRun = spawnSync(
      process.execPath,
      [
        "--import",
        preloadUrl,
        RUNNER_PATH,
        "--sandbox",
        slimBox,
        "--cleanup",
        "slim",
        "--receipt",
        slimReceipt,
        "--",
        process.execPath,
        "-e",
        "process.exit(0)",
      ],
      { env, encoding: "utf8" },
    );
    assert.equal(slimRun.status, 0, slimRun.stderr);
    assert.equal(fs.existsSync(slimReceipt), true);
    const parsedReceipt = JSON.parse(fs.readFileSync(slimReceipt, "utf8"));
    assert.equal(parsedReceipt.exitCode, 0);

    const allBox = path.join(root, "all-box");
    const allReceipt = path.join(root, "all-receipt.json");
    const allRun = spawnSync(
      process.execPath,
      [
        "--import",
        preloadUrl,
        RUNNER_PATH,
        "--sandbox",
        allBox,
        "--cleanup",
        "all",
        "--receipt",
        allReceipt,
        "--",
        process.execPath,
        "-e",
        "process.exit(0)",
      ],
      { env, encoding: "utf8" },
    );
    assert.equal(allRun.status, 0, allRun.stderr);
    assert.equal(fs.existsSync(allBox), false);
    assert.equal(fs.existsSync(allReceipt), true);

    const hostDirRun = spawnSync(
      process.execPath,
      [
        "--import",
        preloadUrl,
        RUNNER_PATH,
        "--sandbox",
        os.tmpdir(),
        "--cleanup",
        "slim",
        "--",
        process.execPath,
        "-e",
        "process.exit(0)",
      ],
      { env, encoding: "utf8" },
    );
    assert.equal(hostDirRun.status, EXIT_ISOLATION_STOP);
    assert.match(hostDirRun.stderr, /host directory/);

    const markerOverwriteRun = spawnSync(
      process.execPath,
      [
        "--import",
        preloadUrl,
        RUNNER_PATH,
        "--sandbox",
        slimBox,
        "--cleanup",
        "slim",
        "--receipt",
        path.join(slimBox, SANDBOX_MARKER_FILENAME),
        "--",
        process.execPath,
        "-e",
        "process.exit(0)",
      ],
      { env, encoding: "utf8" },
    );
    assert.equal(markerOverwriteRun.status, EXIT_ISOLATION_STOP);
    assert.match(markerOverwriteRun.stderr, /--receipt cannot overwrite sandbox marker/);

    if (process.platform !== "win32") {
      const zeroDevPreloadPath = path.join(root, "zero-dev-preload.mjs");
      fs.writeFileSync(
        zeroDevPreloadPath,
        [
          "import fs from 'node:fs';",
          "const zeroDev = (st) => {",
          "  if (st && typeof st.dev === 'bigint') Object.defineProperty(st, 'dev', { value: 0n, configurable: true });",
          "  return st;",
          "};",
          "for (const name of ['statSync', 'lstatSync', 'fstatSync']) {",
          "  const orig = fs[name];",
          "  fs[name] = function wrapped(...args) { return zeroDev(orig.apply(this, args)); };",
          "}",
        ].join("\n"),
        "utf8",
      );
      const zeroDevUrl = pathToFileURL(zeroDevPreloadPath).href;
      const hardlinkBox = makeOwnedSandbox("cindy-iso-zero-dev-");
      const hardlinkReceipt = path.join(root, "zero-dev-hardlink.json");
      try {
        fs.linkSync(path.join(hardlinkBox, SANDBOX_MARKER_FILENAME), hardlinkReceipt);
        const zeroDevHardlinkRun = spawnSync(
          process.execPath,
          [
            "--import",
            zeroDevUrl,
            RUNNER_PATH,
            "--sandbox",
            hardlinkBox,
            "--cleanup",
            "slim",
            "--receipt",
            hardlinkReceipt,
            "--",
            process.execPath,
            "-e",
            "process.exit(0)",
          ],
          { env, encoding: "utf8" },
        );
        assert.equal(zeroDevHardlinkRun.status, EXIT_ISOLATION_STOP);
        assert.match(zeroDevHardlinkRun.stderr, /--receipt cannot overwrite sandbox marker/);
      } finally {
        fs.rmSync(hardlinkBox, { recursive: true, force: true });
      }
    }
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});
