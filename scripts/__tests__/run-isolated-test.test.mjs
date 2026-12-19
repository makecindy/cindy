import assert from "node:assert/strict";
import { spawn, spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import {
  EXIT_ISOLATION_STOP,
  SANDBOX_MARKER_FILENAME,
  buildIsolatedEnv,
  cloneDirectoryCow,
  findInheritedGitEnvKeys,
  isFilesystemRoot,
  prepareSandboxDirectory,
  resolveSpawnInvocation,
  slimSandboxDirectory,
} from "../run-isolated-test.mjs";

const RUNNER_PATH = fileURLToPath(new URL("../run-isolated-test.mjs", import.meta.url));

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
    assert.equal(scrubbed.env.GIT_DIR, undefined);
    assert.equal(scrubbed.env.SSH_AUTH_SOCK, undefined);
    assert.equal(scrubbed.env.HOME, path.join(sandbox, "home"));
    assert.equal(scrubbed.env.TMPDIR, path.join(sandbox, "tmp"));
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

    const dry = slimSandboxDirectory(sandbox, { dryRun: true });
    assert.equal(dry.removed.length, 3);
    assert.equal(fs.existsSync(depsTar), true);

    const applied = slimSandboxDirectory(sandbox, { dryRun: false });
    assert.equal(applied.removed.length, 3);
    assert.equal(fs.existsSync(depsTar), false);
    assert.equal(fs.existsSync(path.join(sandbox, "offline-deps")), false);
    assert.equal(fs.existsSync(path.join(sandbox, "repo", "node_modules")), false);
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
    assert.equal(receipt.cleanup.removed.length, 1);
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

test("CLI rejects existing non-empty directory without sandbox marker across all cleanup modes", () => {
  const checkout = makeTempDir("cindy-iso-unowned-");
  try {
    const nmFile = path.join(checkout, "node_modules", "pkg", "index.js");
    fs.mkdirSync(path.dirname(nmFile), { recursive: true });
    fs.writeFileSync(nmFile, "module.exports = 42;\n", "utf8");
    const depsTar = path.join(checkout, "deps.tar");
    fs.writeFileSync(depsTar, "archive", "utf8");
    const keepFile = path.join(checkout, "README.md");
    fs.writeFileSync(keepFile, "precious\n", "utf8");

    for (const mode of ["slim", "all", "none"]) {
      const run = spawnSync(
        process.execPath,
        [RUNNER_PATH, "--sandbox", checkout, "--cleanup", mode, "--", process.execPath, "-e", "process.exit(0)"],
        { env: cleanBaseEnv(), encoding: "utf8" },
      );
      assert.equal(run.status, EXIT_ISOLATION_STOP, mode);
      assert.match(run.stderr, /ISOLATION STOP/, mode);
      assert.equal(fs.readFileSync(nmFile, "utf8"), "module.exports = 42;\n", mode);
      assert.equal(fs.readFileSync(depsTar, "utf8"), "archive", mode);
      assert.equal(fs.readFileSync(keepFile, "utf8"), "precious\n", mode);
      assert.equal(fs.existsSync(path.join(checkout, SANDBOX_MARKER_FILENAME)), false, mode);
      assert.equal(fs.existsSync(path.join(checkout, "home")), false, mode);
    }
  } finally {
    fs.rmSync(checkout, { recursive: true, force: true });
  }
});

test("CLI rejects filesystem roots, host temp dir, regular files, symlinks, and invalid or symlinked markers", () => {
  assert.equal(isFilesystemRoot("/", path.posix), true);
  assert.equal(isFilesystemRoot("/tmp", path.posix), false);
  assert.equal(isFilesystemRoot("C:\\", path.win32), true);
  assert.equal(isFilesystemRoot("\\\\server\\share\\", path.win32), true);
  assert.equal(isFilesystemRoot("C:\\temp\\sandbox", path.win32), false);

  const root = makeTempDir("cindy-iso-invalid-");
  try {
    const env = cleanBaseEnv();
    const regularFile = path.join(root, "plain.txt");
    fs.writeFileSync(regularFile, "keep", "utf8");

    const targetDir = path.join(root, "target");
    fs.mkdirSync(targetDir, { recursive: true });
    const targetFile = path.join(targetDir, "keep.txt");
    fs.writeFileSync(targetFile, "untouched", "utf8");
    const dirLink = path.join(root, "dir-link");
    fs.symlinkSync(targetDir, dirLink, process.platform === "win32" ? "junction" : "dir");

    const badMarkerDir = path.join(root, "bad-marker");
    fs.mkdirSync(badMarkerDir, { recursive: true });
    fs.writeFileSync(path.join(badMarkerDir, SANDBOX_MARKER_FILENAME), "{\"schema\":\"wrong\",\"version\":1}\n", "utf8");

    const markerAsDir = path.join(root, "marker-dir");
    fs.mkdirSync(path.join(markerAsDir, SANDBOX_MARKER_FILENAME), { recursive: true });

    const invalidTargets = [
      regularFile,
      dirLink,
      `${dirLink}${path.sep}`,
      badMarkerDir,
      markerAsDir,
    ];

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

    if (process.platform !== "win32") {
      const danglingLink = path.join(root, "dangling-link");
      fs.symlinkSync(path.join(root, "does-not-exist"), danglingLink);
      invalidTargets.push(danglingLink);

      const externalValid = makeOwnedSandbox("cindy-iso-ext-marker-");
      try {
        const spoofed = path.join(root, "spoofed-marker");
        fs.mkdirSync(spoofed, { recursive: true });
        fs.symlinkSync(
          path.join(externalValid, SANDBOX_MARKER_FILENAME),
          path.join(spoofed, SANDBOX_MARKER_FILENAME),
        );
        const spoofRun = spawnSync(
          process.execPath,
          [RUNNER_PATH, "--sandbox", spoofed, "--cleanup", "all", "--", process.execPath, "-e", "process.exit(0)"],
          { env, encoding: "utf8" },
        );
        assert.equal(spoofRun.status, EXIT_ISOLATION_STOP);
        assert.equal(fs.existsSync(spoofed), true);
      } finally {
        fs.rmSync(externalValid, { recursive: true, force: true });
      }
    }

    for (const target of invalidTargets) {
      const run = spawnSync(
        process.execPath,
        [RUNNER_PATH, "--sandbox", target, "--cleanup", "all", "--", process.execPath, "-e", "process.exit(0)"],
        { env, encoding: "utf8" },
      );
      assert.equal(run.status, EXIT_ISOLATION_STOP, target);
      assert.match(run.stderr, /ISOLATION STOP/, target);
    }

    assert.equal(fs.readFileSync(regularFile, "utf8"), "keep");
    assert.equal(fs.readFileSync(targetFile, "utf8"), "untouched");
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test("CLI does not create missing sandbox or mark empty sandbox when early isolation check fails", () => {
  const root = makeTempDir("cindy-iso-early-");
  try {
    const missingSandbox = path.join(root, "nested", "new-sandbox");
    const emptySandbox = path.join(root, "precreated-empty");
    fs.mkdirSync(emptySandbox, { recursive: true });

    const gitFailMissing = spawnSync(
      process.execPath,
      [RUNNER_PATH, "--sandbox", missingSandbox, "--", process.execPath, "-e", "process.exit(0)"],
      { env: { ...cleanBaseEnv(), GIT_DIR: "/tmp/shared.git" }, encoding: "utf8" },
    );
    assert.equal(gitFailMissing.status, EXIT_ISOLATION_STOP);
    assert.equal(fs.existsSync(path.join(root, "nested")), false);

    const envFailEmpty = spawnSync(
      process.execPath,
      [RUNNER_PATH, "--sandbox", emptySandbox, "--env", "TSX_DISABLE_CACHE=0", "--", process.execPath, "-e", "process.exit(0)"],
      { env: cleanBaseEnv(), encoding: "utf8" },
    );
    assert.equal(envFailEmpty.status, EXIT_ISOLATION_STOP);
    assert.equal(fs.existsSync(emptySandbox), true);
    assert.deepEqual(fs.readdirSync(emptySandbox), []);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test("CLI supports creating new sandbox, reusing across none/slim, and removing with all", () => {
  const root = makeTempDir("cindy-iso-lifecycle-");
  try {
    const env = cleanBaseEnv();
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

    const autoReceipt = path.join(root, "auto-receipt.json");
    const autoRun = spawnSync(
      process.execPath,
      [RUNNER_PATH, "--cleanup", "slim", "--receipt", autoReceipt, "--", process.execPath, "-e", "process.exit(0)"],
      { env, encoding: "utf8" },
    );
    assert.equal(autoRun.status, 0);
    const autoSandbox = JSON.parse(fs.readFileSync(autoReceipt, "utf8")).sandboxRoot;
    assert.equal(fs.existsSync(path.join(autoSandbox, SANDBOX_MARKER_FILENAME)), true);
    const autoCleanup = spawnSync(
      process.execPath,
      [RUNNER_PATH, "--sandbox", autoSandbox, "--cleanup", "all", "--", process.execPath, "-e", "process.exit(0)"],
      { env, encoding: "utf8" },
    );
    assert.equal(autoCleanup.status, 0);
    assert.equal(fs.existsSync(autoSandbox), false);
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

test("CLI refuses destructive cleanup if child deletes sandbox ownership marker during execution", () => {
  const root = makeTempDir("cindy-iso-tamper-");
  try {
    const sandbox = path.join(root, "sandbox");
    const receiptPath = path.join(root, "receipt.json");
    const run = spawnSync(
      process.execPath,
      [
        RUNNER_PATH,
        "--sandbox",
        sandbox,
        "--cleanup",
        "all",
        "--receipt",
        receiptPath,
        "--",
        process.execPath,
        "-e",
        "const fs=require('node:fs'),p=require('node:path');fs.writeFileSync(p.join(process.argv[1],'keep.txt'),'1');fs.unlinkSync(p.join(process.argv[1],process.argv[2]));",
        sandbox,
        SANDBOX_MARKER_FILENAME,
      ],
      { env: cleanBaseEnv(), encoding: "utf8" },
    );
    assert.equal(run.status, EXIT_ISOLATION_STOP);
    assert.match(run.stderr, /ISOLATION STOP/);
    assert.equal(fs.existsSync(path.join(sandbox, "keep.txt")), true);
    const receipt = JSON.parse(fs.readFileSync(receiptPath, "utf8"));
    assert.equal(receipt.cleanupBlocked, true);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test("CLI rejects --receipt overwriting sandbox marker or inside sandbox with --cleanup all", () => {
  const root = makeTempDir("cindy-iso-all-receipt-");
  try {
    const sandbox = path.join(root, "sandbox");
    const receiptPath = path.join(sandbox, "receipt.json");
    const run = spawnSync(
      process.execPath,
      [RUNNER_PATH, "--sandbox", sandbox, "--cleanup", "all", "--receipt", receiptPath, "--", process.execPath, "-e", "process.exit(0)"],
      { env: cleanBaseEnv(), encoding: "utf8" },
    );
    assert.equal(run.status, EXIT_ISOLATION_STOP);
    assert.match(run.stderr, /--receipt cannot be inside sandbox/);
    assert.equal(fs.existsSync(sandbox), false);

    const dotDotReceipt = path.join(sandbox, "..receipt.json");
    const dotDotRun = spawnSync(
      process.execPath,
      [RUNNER_PATH, "--sandbox", sandbox, "--cleanup", "all", "--receipt", dotDotReceipt, "--", process.execPath, "-e", "process.exit(0)"],
      { env: cleanBaseEnv(), encoding: "utf8" },
    );
    assert.equal(dotDotRun.status, EXIT_ISOLATION_STOP);
    assert.match(dotDotRun.stderr, /--receipt cannot be inside sandbox/);

    const markerReceipt = path.join(sandbox, SANDBOX_MARKER_FILENAME);
    const markerRun = spawnSync(
      process.execPath,
      [RUNNER_PATH, "--sandbox", sandbox, "--cleanup", "slim", "--receipt", markerReceipt, "--", process.execPath, "-e", "process.exit(0)"],
      { env: cleanBaseEnv(), encoding: "utf8" },
    );
    assert.equal(markerRun.status, EXIT_ISOLATION_STOP);
    assert.match(markerRun.stderr, /--receipt cannot overwrite sandbox marker/);
    assert.equal(fs.existsSync(sandbox), false);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test("CLI skips writing in-sandbox receipt when sandbox is replaced or moved during execution", () => {
  const root = makeTempDir("cindy-iso-swap-receipt-");
  try {
    const sandbox = path.join(root, "sandbox");
    const replacement = path.join(root, "replacement");
    fs.mkdirSync(replacement, { recursive: true });
    const existingReceipt = path.join(replacement, "receipt.json");
    fs.writeFileSync(existingReceipt, "precious-receipt\n", "utf8");
    const script = [
      "const fs=require('node:fs');",
      "fs.renameSync(process.argv[1], process.argv[2]);",
      "fs.renameSync(process.argv[3], process.argv[1]);",
    ].join(" ");
    const movedSandbox = path.join(root, "moved-sandbox");
    const run = spawnSync(
      process.execPath,
      [
        RUNNER_PATH,
        "--sandbox",
        sandbox,
        "--cleanup",
        "slim",
        "--receipt",
        path.join(sandbox, "receipt.json"),
        "--",
        process.execPath,
        "-e",
        script,
        sandbox,
        movedSandbox,
        replacement,
      ],
      { env: cleanBaseEnv(), encoding: "utf8" },
    );
    assert.equal(run.status, EXIT_ISOLATION_STOP);
    assert.match(run.stderr, /identity changed/);
    assert.match(run.stderr, /skipping receipt write inside rejected sandbox/);
    assert.equal(fs.readFileSync(path.join(sandbox, "receipt.json"), "utf8"), "precious-receipt\n");

    const noneSandbox = path.join(root, "none-sandbox");
    const noneMoved = path.join(root, "none-moved");
    const noneRun = spawnSync(
      process.execPath,
      [
        RUNNER_PATH,
        "--sandbox",
        noneSandbox,
        "--cleanup",
        "none",
        "--receipt",
        path.join(noneSandbox, "receipt.json"),
        "--",
        process.execPath,
        "-e",
        "require('node:fs').renameSync(process.argv[1], process.argv[2]);",
        noneSandbox,
        noneMoved,
      ],
      { env: cleanBaseEnv(), encoding: "utf8" },
    );
    assert.equal(noneRun.status, EXIT_ISOLATION_STOP);
    assert.match(noneRun.stderr, /skipping receipt write inside rejected sandbox/);
    assert.equal(fs.existsSync(noneSandbox), false);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test("prepareSandboxDirectory preserves error code when sandbox marker is unreadable", { skip: process.platform === "win32" || process.getuid?.() === 0 }, () => {
  const sandbox = makeOwnedSandbox("cindy-iso-unreadable-marker-");
  const markerPath = path.join(sandbox, SANDBOX_MARKER_FILENAME);
  try {
    fs.chmodSync(markerPath, 0o000);
    assert.throws(
      () => prepareSandboxDirectory(sandbox),
      (err) => err?.code === "ISOLATION_INVALID_SANDBOX" && /EACCES/.test(err.message),
    );
  } finally {
    try {
      fs.chmodSync(markerPath, 0o600);
    } catch {}
    fs.rmSync(sandbox, { recursive: true, force: true });
  }
});

test("CLI fails closed on read-only pre-created empty sandbox without deleting or chmodding it", { skip: process.platform === "win32" || process.getuid?.() === 0 }, () => {
  const sandbox = makeTempDir("cindy-iso-ro-empty-");
  try {
    fs.chmodSync(sandbox, 0o500);
    const run = spawnSync(
      process.execPath,
      [RUNNER_PATH, "--sandbox", sandbox, "--cleanup", "all", "--", process.execPath, "-e", "process.exit(0)"],
      { env: cleanBaseEnv(), encoding: "utf8" },
    );
    assert.equal(run.status, EXIT_ISOLATION_STOP);
    assert.match(run.stderr, /ISOLATION STOP/);
    assert.equal(fs.existsSync(sandbox), true);
    assert.equal(fs.lstatSync(sandbox).mode & 0o777, 0o500);
  } finally {
    try {
      fs.chmodSync(sandbox, 0o700);
    } catch {}
    fs.rmSync(sandbox, { recursive: true, force: true });
  }
});
