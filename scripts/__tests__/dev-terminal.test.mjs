import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";

import {
  buildDarwinDetachedPnpmCommand,
  extractDetachTerminalArg,
  formatDevTerminalTabTitle,
  maybeDetachDevCommandInDarwinTerminal,
  parseDevTerminalCliArgs,
  resolveRootPackageScript,
} from "../dev-terminal.mjs";

// Unit: dev:terminal CLI parses optional --title (including after pnpm's leading `--`),
// normalizes script-level `--`, and rejects unknown or blank flags.
// Minimal input: argv vectors. Tier: unit.
test("parseDevTerminalCliArgs parses title, script name, and forwarded arguments", () => {
  assert.deepEqual(
    parseDevTerminalCliArgs(["dev:host"]),
    { help: false, title: "", scriptName: "dev:host", scriptArgs: [] },
  );
  assert.deepEqual(
    parseDevTerminalCliArgs(["--", "--title", "My Host", "dev:host", "--", "--region=cn"]),
    { help: false, title: "My Host", scriptName: "dev:host", scriptArgs: ["--region=cn"] },
  );
  assert.deepEqual(
    parseDevTerminalCliArgs(["--title=Mobile CN", "mobile:sim:start", "--region=cn", "--mock"]),
    { help: false, title: "Mobile CN", scriptName: "mobile:sim:start", scriptArgs: ["--region=cn", "--mock"] },
  );
  assert.deepEqual(
    parseDevTerminalCliArgs(["--", "--help"]),
    { help: true, title: "", scriptName: "", scriptArgs: [] },
  );
  assert.throws(() => parseDevTerminalCliArgs(["--title"]), /--title requires a non-empty value/);
  assert.throws(() => parseDevTerminalCliArgs(["--title", "   ", "dev:host"]), /--title requires a non-empty value/);
  assert.throws(() => parseDevTerminalCliArgs(["--title=   ", "dev:host"]), /--title requires a non-empty value/);
  assert.throws(() => parseDevTerminalCliArgs(["--bogus", "dev:host"]), /Unknown dev:terminal option/);
});

// Unit: resolveRootPackageScript enforces an allowlist of declared root package.json scripts and
// blocks recursive dev:terminal invocation.
// Minimal input: temp package.json with scripts map. Tier: unit.
test("resolveRootPackageScript allows declared scripts and rejects unknown or recursive targets", () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "cindy-dev-terminal-pkg-"));
  try {
    fs.writeFileSync(
      path.join(dir, "package.json"),
      JSON.stringify({
        name: "cindy-test",
        scripts: {
          "dev:host": "node scripts/dev-with-host.mjs",
          "dev:terminal": "node scripts/dev-terminal.mjs",
        },
      }),
    );
    assert.equal(resolveRootPackageScript(dir, "dev:host"), "node scripts/dev-with-host.mjs");
    assert.throws(() => resolveRootPackageScript(dir, "dev:terminal"), /recursively launch itself/);
    assert.throws(() => resolveRootPackageScript(dir, "rm -rf /"), /Unknown root package\.json script/);
    assert.throws(() => resolveRootPackageScript(dir, ""), /requires a root package\.json script name/);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

// Unit: buildDarwinDetachedPnpmCommand guards against recursive detach, strips stale bridge proxies,
// avoids synthetic `--` under pnpm v11, quotes POSIX paths/args safely on every host OS, forwards
// explicit desktop/mobile dev env overrides, and pauses on non-zero failure exit codes.
// Minimal input: POSIX root dir with space + forwarded args + env. Tier: unit.
test("buildDarwinDetachedPnpmCommand builds safe guarded shell command for Ghostty tabs", () => {
  const command = buildDarwinDetachedPnpmCommand({
    rootDir: "/tmp/cindy worktree",
    scriptName: "mobile:sim:start",
    scriptArgs: ["--", "--region=cn", "--mock"],
    env: {
      CINDY_AUTH_REGION: "cn",
      NODE_OPTIONS: "--max-old-space-size=8192",
      EXPO_PUBLIC_LOGIN_SCENARIO: "sms",
      EXPO_PUBLIC_CINDY_MOBILE_VISUAL_MOCK: "",
    },
    existsSync: () => false,
  });
  assert.ok(command.includes("unset CINDY_DEV_TERMINAL_DETACH; export CINDY_DEV_TERMINAL_SPAWNED=1; "));
  assert.ok(command.includes("cd '/tmp/cindy worktree' && "));
  assert.ok(command.includes("CINDY_AUTH_REGION='cn'"));
  assert.ok(command.includes("NODE_OPTIONS='--max-old-space-size=8192'"));
  assert.ok(command.includes("EXPO_PUBLIC_LOGIN_SCENARIO='sms'"));
  assert.ok(command.includes("EXPO_PUBLIC_CINDY_MOBILE_VISUAL_MOCK=''"));
  assert.ok(command.includes("'pnpm' 'run' 'mobile:sim:start' '--region=cn' '--mock'"));
  assert.ok(!command.includes("'pnpm' 'run' 'mobile:sim:start' '--'"));
  assert.ok(command.includes('if [ "$exitCode" -ne 0 ] && [ "$exitCode" -ne 130 ] && [ "$exitCode" -ne 143 ]'));
  assert.ok(command.endsWith("; exit $exitCode"));
});

test("detached dev:host keeps explicit profile selectors and clears stale ones", () => {
  const options = {
    rootDir: "/tmp/cindy",
    env: { CINDY_HOST_DATA_DIR: "/tmp/host test", CINDY_HOST_REGION: "cn", CINDY_HOST_TOKEN: "not-forwarded" },
    existsSync: () => false,
  };
  const command = buildDarwinDetachedPnpmCommand({ ...options, scriptName: "dev:host" });
  assert.match(command, /unset CINDY_HOST_APP_DATA_DIR CINDY_HOST_OWNER APPDATA;/);
  assert.match(command, /CINDY_HOST_DATA_DIR='\/tmp\/host test' CINDY_HOST_REGION='cn' 'pnpm'/);
  assert.doesNotMatch(command, /not-forwarded/);
  const other = buildDarwinDetachedPnpmCommand({ ...options, scriptName: "dev:desktop" });
  assert.doesNotMatch(other, /CINDY_HOST_(DATA_DIR|REGION)/);
});

// Unit: maybeDetachDevCommandInDarwinTerminal detaches opt-in manual dev commands into Ghostty once,
// keeps headless callers (such as mobile:sim:up) inline when only ambient CINDY_DEV_TERMINAL_DETACH=1
// is set, strips --detach-terminal (and orphaned leading `--`), respects CINDY_DEV_TERMINAL_SPAWNED=1,
// and stays inline on non-macOS platforms.
// Minimal input: temp repo + injected launcher spy. Tier: unit.
test("maybeDetachDevCommandInDarwinTerminal detaches once on macOS and protects headless callers", () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "cindy-dev-terminal-detach-"));
  try {
    fs.writeFileSync(
      path.join(dir, "package.json"),
      JSON.stringify({
        name: "cindy-test",
        scripts: { "dev:host": "node scripts/dev-with-host.mjs" },
      }),
    );

    assert.deepEqual(
      extractDetachTerminalArg(["--region=cn", "--detach-terminal", "--mock"]),
      { detachTerminal: true, passthrough: ["--region=cn", "--mock"] },
    );
    assert.deepEqual(
      extractDetachTerminalArg(["--", "--detach-terminal"]),
      { detachTerminal: true, passthrough: [] },
    );

    // Default (no flag, no env) stays inline.
    const inline = maybeDetachDevCommandInDarwinTerminal({
      scriptName: "dev:host",
      label: "host",
      rootDir: dir,
      argv: ["--region=cn"],
      env: {},
      platform: "darwin",
      stdinIsTTY: true,
      stdoutIsTTY: true,
      launcher: () => {
        throw new Error("should not launch");
      },
    });
    assert.deepEqual(inline, { detached: false, passthrough: ["--region=cn"] });

    // Regression: headless callers (e.g. mobile:sim:up spawning sim-start.mjs) must stay inline
    // even when ~/.zshrc exports CINDY_DEV_TERMINAL_DETACH=1.
    const headless = maybeDetachDevCommandInDarwinTerminal({
      scriptName: "dev:host",
      label: "host",
      rootDir: dir,
      argv: ["--region=cn"],
      env: { CINDY_DEV_TERMINAL_DETACH: "1" },
      platform: "darwin",
      stdinIsTTY: false,
      stdoutIsTTY: false,
      launcher: () => {
        throw new Error("headless caller must not detach on ambient env");
      },
    });
    assert.deepEqual(headless, { detached: false, passthrough: ["--region=cn"] });

    // Inside a spawned Ghostty tab, CINDY_DEV_TERMINAL_DETACH=1 must not recurse.
    const spawned = maybeDetachDevCommandInDarwinTerminal({
      scriptName: "dev:host",
      label: "host",
      rootDir: dir,
      argv: ["--region=cn"],
      env: { CINDY_DEV_TERMINAL_DETACH: "1", CINDY_DEV_TERMINAL_SPAWNED: "1" },
      platform: "darwin",
      stdinIsTTY: true,
      stdoutIsTTY: true,
      launcher: () => {
        throw new Error("should not recurse inside spawned tab");
      },
    });
    assert.deepEqual(spawned, { detached: false, passthrough: ["--region=cn"] });

    // Ambient CINDY_DEV_TERMINAL_DETACH=1 in an interactive human shell detaches once.
    const envLaunches = [];
    const envDetached = maybeDetachDevCommandInDarwinTerminal({
      scriptName: "dev:host",
      label: "host",
      rootDir: dir,
      argv: ["--region=cn"],
      env: { TERM: "xterm-256color", CINDY_DEV_TERMINAL_DETACH: "1" },
      platform: "darwin",
      stdinIsTTY: true,
      stdoutIsTTY: true,
      existsSync: () => false,
      launcher: (command, options) => {
        envLaunches.push({ command, options });
        return { backend: "ghostty", fallback: false, tabTitle: options.tabTitle };
      },
    });
    assert.equal(envDetached.detached, true);
    assert.equal(envLaunches.length, 1);

    // Explicit --detach-terminal launches even from a non-TTY caller, with flag stripped.
    const launches = [];
    const detached = maybeDetachDevCommandInDarwinTerminal({
      scriptName: "dev:host",
      label: "host",
      rootDir: dir,
      argv: ["--detach-terminal", "--region=cn"],
      env: {},
      platform: "darwin",
      stdinIsTTY: false,
      stdoutIsTTY: false,
      existsSync: () => false,
      launcher: (command, options) => {
        launches.push({ command, options });
        return { backend: "ghostty", fallback: false, tabTitle: options.tabTitle };
      },
    });
    assert.equal(detached.detached, true);
    assert.deepEqual(detached.passthrough, ["--region=cn"]);
    assert.equal(launches.length, 1);
    assert.equal(
      launches[0].options.tabTitle,
      formatDevTerminalTabTitle({ rootDir: dir, label: "host" }),
    );
    assert.ok(!launches[0].command.includes("--detach-terminal"));
    assert.ok(launches[0].command.includes("'--region=cn'"));

    // Non-macOS with explicit --detach-terminal warns and stays inline.
    const warnings = [];
    const linux = maybeDetachDevCommandInDarwinTerminal({
      scriptName: "dev:host",
      label: "host",
      rootDir: dir,
      argv: ["--detach-terminal"],
      env: {},
      platform: "linux",
      stdinIsTTY: true,
      stdoutIsTTY: true,
      logger: { warn: (msg) => warnings.push(msg) },
      launcher: () => {
        throw new Error("should not launch on linux");
      },
    });
    assert.equal(linux.detached, false);
    assert.deepEqual(linux.passthrough, []);
    assert.match(warnings.join("\n"), /only supported on macOS/);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});
