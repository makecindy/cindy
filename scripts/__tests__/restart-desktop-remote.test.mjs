import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";

import {
	applyDesktopStartupConfigForPhase,
	clearInheritedIsolatedAuthAuthorization,
	clearDesktopDevCaches,
	commandUsesUserDataDir,
	createIsolatedAuthLaunchProof,
	defaultIsolatedUserDataDir,
	desktopDevCacheDirs,
	devEnvPrefix,
	darwinStaleCliProxyBridgeUnset,
	darwinStaleDevEnvUnset,
	darwinDetachedTerminalGuardPrefix,
	hasDetachTerminalEnv,
	hasInteractiveTty,
	hasIsolationIntent,
	shouldLaunchInSystemTerminal,
	stripNonInteractiveAgentEnv,
	isTrustedIsolatedAuthUserDataDir,
	ISOLATED_AUTH_LAUNCH_PROOF_FILE,
	isOfficialProductionUserDataDir,
	isRepositoryDesktopDevProcess,
	officialProductionUserDataDirs,
	resolveRestartTargetUserDataDir,
	retainHostClientTargetForIsolated,
	sanitizeIsolationName,
	canonicalizeUserDataDir,
	formatDesktopStartupFailure,
	inspectSharedUserDataRegion,
	partitionDesktopDevProcesses,
	assertNoRestartTargets,
	commandBelongsToCheckout,
	darwinTerminalLoggedCommand,
	desktopDevTerminalLogPath,
	readDesktopDevLogTail,
	productionUserDataDir,
	readDesktopStartupStatus,
	parseWorktreePaths,
	scanRestartProcessTable,
	osascriptLaunchDarwinTerminalArgs,
	osascriptLaunchDarwinGhosttyArgs,
	osascriptCloseDarwinTerminalTtyArgs,
	osascriptCloseDarwinGhosttyTtyArgs,
	writeDarwinTerminalLaunchScript,
	darwinTerminalLaunchCommand,
	prepareDarwinTerminalLaunch,
	resolveDarwinTerminalBackend,
	formatDarwinTerminalTabTitle,
	runningDarwinTerminalBackends,
	launchDarwinDevTerminal,
	closeDarwinTerminalTtys,
	currentDarwinTerminal,
	resolveDesktopLaunchPolicy,
	waitForDesktopStartup,
	shouldRefuseHostedRestart,
	commandContainsPath,
	inheritedUserDataBlocksNamedIsolation,
	requestWindowsDesktopQuit,
	stopWindowsDesktopDevProcesses,
	stopHandoffDesktop,
} from "../restart-desktop-remote.mjs";
import {
	DESKTOP_DEV_VERDICT_PREFIX,
	ISOLATED_RESTART_NEXT,
	WORKTREE_ISOLATED_ARG,
	SHARED_USERDATA_ARG,
	DEFAULT_ISOLATED_ARG,
	UI_MOCK_ISOLATED_ARG,
	buildDesktopDevVerdictFromFailure,
	buildDesktopDevVerdictFromWhoami,
	desktopRestartArgvConflictMessage,
	formatDesktopDevVerdict,
	inferDesktopDevFailureCode,
	isolationNameFromWorktree,
	isolatedRestartNextCommand,
	normalizeDesktopRestartArgv,
	resolveIsolatedArg,
	restartContextFromArgv,
	shouldSuggestIsolatedNext,
} from "../desktop-dev-verdict.mjs";
import {
	applyLinuxRendererEvidence,
	collectDesktopWhoamiReport,
	identifyDesktopProcesses,
	mergeDesktopInstanceRecords,
	parsePosixProcessTable,
	parseWorktreeEntries,
	scanProcessTable,
} from "../desktop-whoami.mjs";
import {
	assertDesktopRestartStepSucceeded,
	buildDesktopRestartSteps,
	DesktopRestartStepError,
	runDesktopRestart,
} from "../desktop-restart-runner.mjs";

// P2-1: the standard restart tests do not exercise the handoff's pinned
// --kill-only identity. A replaced PID must receive no signal. Keep this in
// the unit tier with an in-memory process table, signal recorder and clock.
// A cold build can outlive a failed readiness verdict without a browser PID;
// --kill-only must not authorize profile deletion in that state.
test("handoff final cleanup signals only the pinned browser through TERM and KILL", async (t) => {
	const checkout = path.resolve("fixture", "checkout");
	const profile = path.resolve("fixture", "private profile");
	const launchId = "70645baa-639e-4f79-ae31-54222445c53f";
	const binary = path.join(checkout, "node_modules", "electron", "dist", "Electron.app", "Contents", "MacOS", "Electron");
	const command = binary + " --use-mock-keychain --user-data-dir=" + profile + " --host-handoff-instance=" + launchId;
	const original = { pid: 900001, started: "Thu Dec  3 20:12:01 2026", command };
	const reused = { ...original, started: "Thu Dec  3 20:13:01 2026" };
	const successor = { ...reused, pid: 900002 };
	const runner = { pid: 900003, command: "node " + path.join(checkout, "scripts", "desktop-dev-runner.mjs") };
	for (const scenario of [
		{ name: "same PID reused before TERM", first: reused, expected: [], error: /identity changed/ },
		{ name: "direct stop already refused", first: original, refused: true, expected: [], error: /direct stop/ },
		{ name: "new PID appears after TERM", first: original, afterTerm: successor, expected: ["SIGTERM"], error: /unconfirmed process/ },
		{ name: "same PID reused after TERM", first: original, afterTerm: reused, expected: ["SIGTERM"], error: /identity changed/ },
		{ name: "original exits after TERM", first: original, afterTerm: null, expected: ["SIGTERM"] },
		{ name: "original already exited before final cleanup", first: null, expected: [] },
		{ name: "original survives TERM", first: original, afterTerm: original, expected: ["SIGTERM", "SIGKILL"] },
		{ name: "ready before attach without a pinned browser", first: original, unattached: true, afterTerm: null, expected: ["SIGTERM"] },
		{ name: "startup failed with ambiguous ownership", first: original, extra: successor, unattached: true, ready: false, expected: [], error: /multiple matching/ },
		{ name: "cold build timed out with a live runner and no browser", first: null, extra: runner, unattached: true, ready: false, expected: [], error: /startup chain.*profile was preserved/ },
		{ name: "cold build exit was not confirmed", first: null, unattached: true, ready: false, expected: [], error: /startup chain.*profile was preserved/ },
		{ name: "startup failed with a uniquely owned browser", first: original, unattached: true, ready: false, afterTerm: null, expected: ["SIGTERM"], error: /startup chain.*profile was preserved/ },
	]) {
		await t.test(scenario.name, async () => {
			let live = scenario.first;
			const signals = [];
			const outcome = stopHandoffDesktop(checkout, profile, launchId,
				{ identity: scenario.unattached ? null : original, refused: scenario.refused ?? false, ready: scenario.ready ?? true }, {
					readProcess: pid => live?.pid === pid ? live : null,
					scanProcesses: () => [live, scenario.extra].filter(Boolean),
					sendSignal: (pid, signal) => {
						assert.equal(pid, original.pid);
						signals.push(signal);
						live = signal === "SIGTERM" ? scenario.afterTerm : null;
					},
					waitForExit: async (_timeout, isAlive) => !isAlive(),
				});
			if (scenario.error) await assert.rejects(outcome, scenario.error);
			else await outcome;
			assert.deepEqual(signals, scenario.expected);
		});
	}
});

function appleScriptLines(args) {
	const lines = [];
	for (let i = 0; i < args.length - 1; i += 1) {
		if (args[i] === "-e") lines.push(args[i + 1]);
	}
	return lines;
}

// 被测脚本用 path.join / path.resolve 生成路径,分隔符随平台变(Windows 反斜杠、
// 且 path.resolve 会补盘符)。测试的合成路径也必须走同一套 path API,才能在
// macOS / Windows 上都与生产实际所见一致——硬编码 POSIX 字面量只在 *nix 成立。
const stepScript = (root, name) => path.join(root, "scripts", name);

// Unit: Windows restart must let Electron persist its clean exit before killing
// any launcher/renderer. Existing tests only covered process selection, not stop order.
test("Windows stop waits for main disposal, then kills only surviving original targets", async () => {
	const root = path.resolve("sandbox-repo");
	const targets = [
		{ pid: 10, ppid: 0, command: `node "${stepScript(root, "desktop-dev-runner.mjs")}" remote` },
		{ pid: 11, ppid: 10, command: `"${path.join(root, "node_modules", "electron", "dist", "electron.exe")}" .` },
		{ pid: 13, ppid: 11, command: `electron --type=crashpad-handler --user-data-dir=${path.join(root, "profile")} /prefetch:4 --no-rate-limit --monitor-self-annotation=ptype=crashpad-handler` },
		{ pid: 12, ppid: 11, command: `electron --type=renderer --user-data-dir="${path.join(root, "profile")}"` },
	];
	for (const outcome of ["clean", "timeout", "legacy"]) {
		const calls = [];
		await stopWindowsDesktopDevProcesses(targets, root, {
			requestQuit: instance => {
				assert.equal(instance.pid, 11);
				assert.equal(instance.userDataDir, path.join(root, "profile"));
				calls.push("request");
				return outcome === "legacy" ? null : () => calls.push("cleanup");
			},
			waitForExit: async (timeout, filter) => {
				assert.ok(timeout > 20_000);
				assert.deepEqual(targets.filter(filter).map(p => p.pid), [11]);
				assert.deepEqual(calls, ["request"]);
				calls.push("wait");
			},
			listProcesses: () => [
				...(outcome === "clean" ? [targets[0]] : targets),
				{ pid: 99, ppid: 0, command: "other checkout" },
			],
			forceKill: pid => calls.push(`kill:${pid}`), log: () => {},
		});
		assert.deepEqual(calls, outcome === "clean"
			? ["request", "wait", "kill:10", "cleanup"]
			: outcome === "timeout" ? ["request", "wait", "kill:10", "kill:11", "kill:13", "kill:12", "cleanup"]
			: ["request", "kill:10", "kill:11", "kill:13", "kill:12"]);
	}
});

test("Windows quit request requires matching supported provenance and uses its generation", () => {
	const dir = fs.mkdtempSync(path.join(os.tmpdir(), "cindy-dev-quit-"));
	try {
		const records = path.join(dir, ".dev-instances");
		fs.mkdirSync(records);
		const instance = { pid: 123, userDataDir: dir, rootDir: path.join(dir, "repo") };
		const record = { ...instance, quitRequestProtocol: 1, instanceId: "12345678-1234-1234-1234-123456789abc" };
		for (const invalid of [{ ...record, quitRequestProtocol: undefined }, { ...record, pid: 456 },
			{ ...record, rootDir: path.join(dir, "another-repo") }, { ...record, instanceId: "../bad" }]) {
			fs.writeFileSync(path.join(records, "123.json"), JSON.stringify(invalid));
			assert.equal(requestWindowsDesktopQuit(instance, 100), null);
		}
		fs.writeFileSync(path.join(records, "123.json"), JSON.stringify(record));
		const cleanup = requestWindowsDesktopQuit(instance, 100);
		const request = path.join(records, `123-${record.instanceId}.quit`);
		assert.deepEqual(JSON.parse(fs.readFileSync(request, "utf8")), {
			action: "quit", pid: 123, instanceId: record.instanceId, expiresAt: 30100,
		});
		cleanup();
		assert.equal(fs.existsSync(request), false);
	} finally { fs.rmSync(dir, { recursive: true, force: true }); }
});

test("macOS Terminal launch runs command before activating Terminal", () => {
	const lines = appleScriptLines(osascriptLaunchDarwinTerminalArgs("echo test"));
	const doScriptIndex = lines.indexOf("set targetTab to do script devCommand");
	const activateIndex = lines.indexOf("activate");

	assert.notEqual(doScriptIndex, -1);
	assert.notEqual(activateIndex, -1);
	assert.ok(
		doScriptIndex < activateIndex,
		"do script must run before activate to avoid Terminal creating an empty default window",
	);
});

test("macOS Terminal launch runs long dev commands in a separate foreground shell", {
	skip: process.platform !== "darwin",
}, () => {
	const dir = fs.mkdtempSync(path.join(os.tmpdir(), "cindy-terminal-launch-"));
	const marker = path.join(dir, "ran.txt");
	// 超过 tty canonical 行上限 1024 字节,模拟长 worktree 路径 + 大量 unset 的真实命令。
	const command = `PADDING='${"x".repeat(1600)}'; echo "ok $PADDING" > '${marker}'; exit 7`;
	const scriptPath = writeDarwinTerminalLaunchScript(command, dir);
	const launchCommand = darwinTerminalLaunchCommand(scriptPath);

	assert.ok(launchCommand.length < 1024, "Terminal input must stay under MAX_CANON");
	assert.equal(fs.statSync(scriptPath).mode & 0o777, 0o600);

	const result = spawnSync("/bin/sh", ["-c", `${launchCommand}; test "$?" -eq 7 && echo shell-still-running`], { encoding: "utf8" });
	assert.equal(result.status, 0, result.stderr);
	assert.equal(result.stdout.trim(), "shell-still-running");
	assert.equal(fs.readFileSync(marker, "utf8").trim(), `ok ${"x".repeat(1600)}`);
	assert.equal(fs.existsSync(scriptPath), false, "launch script removes itself once executed");
	fs.rmSync(dir, { recursive: true, force: true });
});

test("macOS Terminal launch passes only the short launch command to do script", {
	skip: process.platform === "win32",
}, () => {
	const dir = fs.mkdtempSync(path.join(os.tmpdir(), "cindy-terminal-args-"));
	const command = `echo '${"y".repeat(1600)}'`;
	const { scriptPath, args } = prepareDarwinTerminalLaunch(command, dir);
	const devCommand = args.at(-1);

	assert.ok(appleScriptLines(args).includes("set targetTab to do script devCommand"));
	assert.equal(devCommand, darwinTerminalLaunchCommand(scriptPath));
	assert.ok(devCommand.length < 1024, "Terminal input must stay under MAX_CANON");
	assert.ok(!args.some((arg) => arg.includes("y".repeat(1600))), "long command must not reach do script");
	assert.ok(fs.readFileSync(scriptPath, "utf8").includes(command));
	fs.rmSync(dir, { recursive: true, force: true });
});

test("desktop restart no longer depends on the retired Feishu build app id", () => {
	const source = fs.readFileSync(
		new URL("../restart-desktop-remote.mjs", import.meta.url),
		"utf8",
	);
	assert.equal(source.includes("VITE_FEISHU_APP_ID"), false);
});

test("desktop restart clears only desktop Vite dev caches", () => {
	const repo = fs.mkdtempSync(path.join(os.tmpdir(), "cindy-dev-cache-"));
	const desktopCacheDirs = desktopDevCacheDirs(repo);
	const preservedDirs = [
		path.join(repo, "node_modules", ".vite"),
		path.join(repo, "apps", "mobile", "node_modules", ".vite"),
		path.join(repo, "packages", "maker-shared", "node_modules", ".vite"),
	];
	try {
		for (const dir of [...desktopCacheDirs, ...preservedDirs]) {
			fs.mkdirSync(dir, { recursive: true });
			fs.writeFileSync(path.join(dir, "marker"), "cached\n");
		}

		const logs = [];
		const removed = clearDesktopDevCaches(repo, { logger: { log: (message) => logs.push(message) } });

		assert.deepEqual(removed.map((entry) => path.relative(repo, entry)), [
			path.join("apps", "desktop", "node_modules", ".vite"),
			path.join("apps", "desktop", ".vite"),
		]);
		for (const dir of desktopCacheDirs) {
			assert.equal(fs.existsSync(dir), false);
		}
		for (const dir of preservedDirs) {
			assert.equal(fs.existsSync(path.join(dir, "marker")), true);
		}
		assert.match(logs.join("\n"), /Cleared desktop dev cache/);
	} finally {
		fs.rmSync(repo, { recursive: true, force: true });
	}
});

test("desktop restart recognizes dev processes from sibling repository worktrees", () => {
	const mainRoot = path.resolve("/repo/cindy");
	const featureRoot = path.resolve("/repo/cindy-feature");
	const unrelatedRoot = path.resolve("/repo/unrelated");
	const worktrees = parseWorktreePaths([
		`worktree ${mainRoot}`,
		"HEAD abc123",
		"branch refs/heads/main",
		"",
		`worktree ${featureRoot}`,
		"HEAD def456",
		"branch refs/heads/carol/feature",
	].join("\n"));

	assert.deepEqual(worktrees, [mainRoot, featureRoot]);
	assert.equal(isRepositoryDesktopDevProcess({
		pid: 42,
		command: `node ${path.join(featureRoot, "node_modules/@electron-forge/cli")} electron-forge start`,
	}, worktrees, 999), true);
	assert.equal(isRepositoryDesktopDevProcess({
		pid: 43,
		command: `node ${path.join(unrelatedRoot, "node_modules/@electron-forge/cli")} electron-forge start`,
	}, worktrees, 999), false);
});

test("desktop restart preserves durable PI Subagent runners", () => {
	const checkoutRoot = path.resolve("/repo/cindy-feature");
	const electron = path.join(checkoutRoot, "node_modules/electron/dist/Electron");
	const runner = path.resolve(
		"/user-data/owners/owner/runtime/pi-subagent-runs/session/run/runner.cjs",
	);
	const config = path.resolve(
		"/user-data/owners/owner/runtime/pi-subagent-runs/session/run/config.json",
	);

	assert.equal(isRepositoryDesktopDevProcess({
		pid: 44,
		command: `${electron} ${runner} ${config}`,
	}, [checkoutRoot], 999), false);
	assert.equal(isRepositoryDesktopDevProcess({
		pid: 45,
		command: `${electron} .`,
	}, [checkoutRoot], 999), true);
});

test("restart kill scope only targets the checkout that runs the script", () => {
	const ownRoot = path.resolve("/repo/cindy-feature");
	const otherRoot = path.resolve("/repo/cindy-pi-sandbox");
	const processes = [
		{ pid: 1, command: `node ${path.join(ownRoot, "node_modules/@electron-forge/cli")} start` },
		{ pid: 2, command: `${path.join(otherRoot, "node_modules/electron/dist/Electron.app/Contents/MacOS/Electron")} .` },
		{ pid: 3, command: `node ${path.join(ownRoot, "node_modules/electron/dist")} --app-path=${path.join(ownRoot, "apps/desktop")}` },
	];

	const { targets, preserved } = partitionDesktopDevProcesses(processes, ownRoot);
	assert.deepEqual(targets.map((proc) => proc.pid), [1, 3]);
	assert.deepEqual(preserved.map((proc) => proc.pid), [2]);
});

// 借用的 node / pnpm 必须是真实文件：含空格路径与「长得像启动器的目录名」只能靠文件系统区分。
function makeLauncherFixture(ownDirName = "cindy-src") {
	const base = fs.mkdtempSync(path.join(os.tmpdir(), "restart-launcher-"));
	const ownRoot = path.join(base, ownDirName);
	const otherRoot = path.join(base, "cindy-personal");
	const binDir = path.join(ownRoot, ".tooling/node-v22/bin");
	fs.mkdirSync(binDir, { recursive: true });
	const borrowedNode = path.join(binDir, "node");
	const borrowedPnpm = path.join(binDir, "pnpm");
	fs.writeFileSync(borrowedNode, "");
	fs.writeFileSync(borrowedPnpm, "");
	const forge = (root) => path.join(root, "node_modules/@electron-forge/cli/dist/electron-forge-start.js");
	return { base, ownRoot, otherRoot, borrowedNode, borrowedPnpm, forge, checkoutPaths: [ownRoot, otherRoot] };
}

test("restart kill scope ignores a node runtime borrowed from this checkout by another checkout", () => {
	// 2026-11-06：另一份 checkout 用本 checkout 的 node 启动 dev，本 checkout restart 把它整组杀掉。
	const fx = makeLauncherFixture();
	try {
		const processes = [
			{ pid: 1, command: `${fx.borrowedNode} /home/u/.cache/corepack/pnpm/10/bin/pnpm.cjs dev:desktop:remote` },
			{ pid: 2, command: `node ${fx.borrowedPnpm} --filter desktop dev:remote` },
			{ pid: 3, command: `${fx.borrowedNode} ${fx.forge(fx.otherRoot)}` },
			{ pid: 4, command: `${fx.borrowedNode} ${fx.forge(fx.ownRoot)}` },
			{ pid: 5, command: `${path.join(fx.ownRoot, "node_modules/electron/dist/Electron.app/Contents/MacOS/Electron")} .` },
		];
		const devProcesses = processes.filter((proc) => isRepositoryDesktopDevProcess(proc, fx.checkoutPaths, 999));

		const { targets } = partitionDesktopDevProcesses(devProcesses, fx.ownRoot, fx.checkoutPaths);
		assert.deepEqual(targets.map((proc) => proc.pid), [4, 5]);
		assert.equal(commandBelongsToCheckout(processes[2].command, fx.otherRoot, fx.checkoutPaths), true);
	} finally {
		fs.rmSync(fx.base, { recursive: true, force: true });
	}
});

for (const ownDirName of ["cindy src", "cindy src - old"]) {
	test(`restart kill scope strips a borrowed node whose unquoted path contains spaces (${ownDirName})`, () => {
		// `ps` 不给带空格的参数补引号：借用的 node 路径含空格（含「空格 + 横线」）时仍要整段剥掉。
		const fx = makeLauncherFixture(ownDirName);
		try {
			const processes = [
				{ pid: 1, command: `${fx.borrowedNode} ${fx.forge(fx.otherRoot)}` },
				{ pid: 2, command: `${fx.borrowedNode} ${fx.forge(fx.ownRoot)}` },
				{ pid: 3, command: `"${fx.borrowedNode}" ${fx.forge(fx.otherRoot)}` },
			];
			const { targets } = partitionDesktopDevProcesses(processes, fx.ownRoot, fx.checkoutPaths);
			assert.deepEqual(targets.map((proc) => proc.pid), [2]);
		} finally {
			fs.rmSync(fx.base, { recursive: true, force: true });
		}
	});
}

test("restart kill scope keeps a checkout whose directory name looks like a launcher", () => {
	// /…/node workspace/cindy 里的 `/…/node` 只是目录名前缀，不是启动器。
	const base = fs.mkdtempSync(path.join(os.tmpdir(), "restart-launcher-"));
	try {
		const ownRoot = path.join(base, "node workspace", "cindy");
		const electron = path.join(ownRoot, "node_modules/electron/dist/Electron.app/Contents/MacOS/Electron");
		fs.mkdirSync(path.dirname(electron), { recursive: true });
		const command = `${electron} .`;

		assert.equal(commandContainsPath(command, ownRoot), true);
		assert.equal(isRepositoryDesktopDevProcess({ pid: 1, command }, [ownRoot], 999), true);
	} finally {
		fs.rmSync(base, { recursive: true, force: true });
	}
});

test("restart from the main checkout keeps dev instances of nested managed worktrees", () => {
	const mainRoot = path.resolve("/repo/cindy-src");
	const nestedRoot = path.join(mainRoot, ".cindy-worktrees", "fierce-newton");
	const checkoutPaths = [mainRoot, nestedRoot];
	const processes = [
		{ pid: 1, command: `${path.join(mainRoot, "node_modules/electron/dist/Electron.app/Contents/MacOS/Electron")} .` },
		{ pid: 2, command: `${path.join(nestedRoot, "node_modules/electron/dist/Electron.app/Contents/MacOS/Electron")} .` },
	];

	const fromMain = partitionDesktopDevProcesses(processes, mainRoot, checkoutPaths);
	assert.deepEqual(fromMain.targets.map((proc) => proc.pid), [1]);
	assert.deepEqual(fromMain.preserved.map((proc) => proc.pid), [2]);
	const fromNested = partitionDesktopDevProcesses(processes, nestedRoot, checkoutPaths);
	assert.deepEqual(fromNested.targets.map((proc) => proc.pid), [2]);
	assert.equal(commandBelongsToCheckout(processes[1].command, mainRoot, checkoutPaths), false);
	assert.equal(
		shouldRefuseHostedRestart(processes[1], { ownRootDir: mainRoot, isolated: true, checkoutPaths }),
		false,
	);
	assert.equal(
		shouldRefuseHostedRestart(processes[0], { ownRootDir: mainRoot, isolated: true, checkoutPaths }),
		true,
	);
});

test("userData conflict detection matches exact sandbox dirs only", () => {
	const helper =
		"/repo/cindy-pi-sandbox/node_modules/electron/dist/Electron Helper (Renderer).app/Contents/MacOS/Electron Helper (Renderer) " +
		"--type=renderer --user-data-dir=/Users/dev/Library/Application Support/Cindy-dev-pi-latest --standard-schemes=xdt-image";

	// 精确同名沙箱命中(路径含空格,值后面跟空格+下一个 flag)。
	assert.equal(
		commandUsesUserDataDir(helper, "/Users/dev/Library/Application Support/Cindy-dev-pi-latest"),
		true,
	);
	// 前缀同名不许误命中: Cindy-dev ≠ Cindy-dev-pi-latest, Cindy ≠ Cindy-dev-*。
	assert.equal(
		commandUsesUserDataDir(helper, "/Users/dev/Library/Application Support/Cindy-dev"),
		false,
	);
	assert.equal(
		commandUsesUserDataDir(helper, "/Users/dev/Library/Application Support/Cindy"),
		false,
	);
	// 行尾结束与尾斜杠归一。
	assert.equal(
		commandUsesUserDataDir(
			"electron --user-data-dir=/Users/dev/Library/Application Support/Cindy-dev-a",
			"/Users/dev/Library/Application Support/Cindy-dev-a/",
		),
		true,
	);
	// 完全无关的命令行不命中。
	assert.equal(
		commandUsesUserDataDir("node scripts/dev.mjs", "/Users/dev/Library/Application Support/Cindy-dev"),
		false,
	);
});

test("shared production userData path is region-aware", () => {
	assert.equal(path.basename(productionUserDataDir()), "CindyGlobal");
	assert.equal(path.basename(productionUserDataDir("global")), "CindyGlobal");
	assert.equal(path.basename(productionUserDataDir("cn")), "Cindy");
	assert.equal(path.basename(productionUserDataDir("dev")), "CindyDev");
});

test("default isolated userData path is region-aware", () => {
	assert.equal(path.basename(defaultIsolatedUserDataDir("", "global")), "CindyGlobal-dev2");
	assert.equal(path.basename(defaultIsolatedUserDataDir("", "cn")), "Cindy-dev2");
	assert.equal(path.basename(defaultIsolatedUserDataDir("review", "dev")), "CindyDev-dev2-review");
});

test("hasIsolationIntent sees argv and ambient XDT_ISOLATED=1", () => {
	assert.equal(hasIsolationIntent([]), false);
	assert.equal(hasIsolationIntent(["--isolated"]), true);
	assert.equal(hasIsolationIntent(["--isolated=review"]), true);
	assert.equal(hasIsolationIntent([], { XDT_ISOLATED: "1" }), true);
	assert.equal(hasIsolationIntent([], { XDT_ISOLATED: "0" }), false);
});

test("normalizeDesktopRestartArgv defaults to one stable sandbox across worktrees", () => {
	assert.deepEqual(normalizeDesktopRestartArgv(["--wait-ready"], {}), [
		"--wait-ready",
		DEFAULT_ISOLATED_ARG,
	]);
	assert.deepEqual(
		normalizeDesktopRestartArgv(["--wait-ready", "--isolated=review"], {}),
		["--wait-ready", "--isolated=review"],
	);
	assert.deepEqual(normalizeDesktopRestartArgv(["--wait-ready"], { XDT_ISOLATED: "1" }), [
		"--wait-ready",
	]);
	assert.deepEqual(normalizeDesktopRestartArgv(["--wait-ready", SHARED_USERDATA_ARG], {}), [
		"--wait-ready",
		SHARED_USERDATA_ARG,
	]);
	assert.deepEqual(
		normalizeDesktopRestartArgv(["--wait-ready", "--preserve-running"], {}),
		["--wait-ready", "--preserve-running"],
	);
});

test("--shared conflicts with explicit or ambient isolation", () => {
	assert.equal(
		desktopRestartArgvConflictMessage(["--shared", "--isolated"], {}),
		"--shared cannot be combined with --isolated or XDT_ISOLATED=1",
	);
	assert.equal(
		desktopRestartArgvConflictMessage(["--shared"], { XDT_ISOLATED: "1" }),
		"--shared cannot be combined with --isolated or XDT_ISOLATED=1",
	);
	assert.equal(desktopRestartArgvConflictMessage(["--shared"], {}), null);
});

// --mock writes demo tasks (docs/dev-rules/ui-mock-data.md): it gets its own sandbox
// by default and must never reach the shared official profile.
test("--mock defaults to the ui-mock sandbox and refuses shared userData", () => {
	assert.deepEqual(normalizeDesktopRestartArgv(["--mock"], {}), ["--mock", UI_MOCK_ISOLATED_ARG]);
	assert.deepEqual(
		normalizeDesktopRestartArgv(["--mock", "--isolated=review"], {}),
		["--mock", "--isolated=review"],
	);
	for (const shared of [SHARED_USERDATA_ARG, "--preserve-running"]) {
		assert.match(
			desktopRestartArgvConflictMessage(normalizeDesktopRestartArgv(["--mock", shared], {}), {}),
			/--mock .* isolated sandbox/,
		);
	}
});

test("isOfficialProductionUserDataDir matches every official region profile", () => {
	assert.equal(isOfficialProductionUserDataDir(productionUserDataDir("cn")), true);
	assert.equal(isOfficialProductionUserDataDir(productionUserDataDir("global")), true);
	assert.equal(isOfficialProductionUserDataDir(productionUserDataDir("dev")), true);
	assert.equal(isOfficialProductionUserDataDir(defaultIsolatedUserDataDir("", "cn")), false);
	assert.ok(officialProductionUserDataDirs().some((dir) => path.basename(dir) === "Cindy"));
	assert.ok(officialProductionUserDataDirs().some((dir) => path.basename(dir) === "CindyGlobal"));
});

test("isolated restart target pointing at the other region's official profile is refused", () => {
	const cnFromGlobal = resolveRestartTargetUserDataDir({
		envUserDataDir: productionUserDataDir("cn"),
		isolatedArg: "--isolated",
		selectedRegion: "global",
	});
	assert.equal(isOfficialProductionUserDataDir(cnFromGlobal), true);
	const globalFromCn = resolveRestartTargetUserDataDir({
		envUserDataDir: productionUserDataDir("global"),
		isolatedArg: "--isolated",
		selectedRegion: "cn",
	});
	assert.equal(isOfficialProductionUserDataDir(globalFromCn), true);
});

test("env-only XDT_ISOLATED=1 derives the default sandbox, not the official profile", () => {
	const target = resolveRestartTargetUserDataDir({
		isolatedEnv: "1",
		selectedRegion: "cn",
	});
	assert.equal(target, defaultIsolatedUserDataDir("", "cn"));
	assert.equal(isOfficialProductionUserDataDir(target), false);
	const named = resolveRestartTargetUserDataDir({
		isolatedEnv: "1",
		isolatedName: "review",
		selectedRegion: "global",
	});
	assert.equal(named, defaultIsolatedUserDataDir("review", "global"));
});

test("isolated auth accepts only the epoch sandbox derived by this restart", () => {
	const isolatedArg = "--isolated=oauth-review";
	const derived = defaultIsolatedUserDataDir("oauth-review", "global");
	const trusted = {
		isolatedArg,
		userDataDir: derived,
		userDataDirEpoch: "1",
		userDataDerivedByRestart: true,
		selectedRegion: "global",
	};

	// A freshly derived sandbox does not need an existing credential file.
	assert.equal(isTrustedIsolatedAuthUserDataDir(trusted), true);
	assert.equal(isTrustedIsolatedAuthUserDataDir({
		...trusted,
		userDataDerivedByRestart: false,
	}), false);
	assert.equal(isTrustedIsolatedAuthUserDataDir({
		...trusted,
		userDataDirEpoch: undefined,
	}), false);
	assert.equal(isTrustedIsolatedAuthUserDataDir({
		...trusted,
		userDataDir: path.join(os.tmpdir(), "shared-cindy-profile"),
	}), false);
});

test("isolated auth rejects an explicit userData even when it spoofs the derived path and epoch", () => {
	const isolatedArg = "--isolated=oauth-review";
	assert.equal(isTrustedIsolatedAuthUserDataDir({
		isolatedArg,
		userDataDir: defaultIsolatedUserDataDir("oauth-review", "global"),
		userDataDirEpoch: "1",
		userDataDerivedByRestart: false,
		selectedRegion: "global",
	}), false);
});

test("isolated auth rejects a derived userData symlink or junction before minting proof", () => {
	const root = fs.mkdtempSync(path.join(os.tmpdir(), "cindy-isolated-alias-"));
	const savedEnv = {
		APPDATA: process.env.APPDATA,
		HOME: process.env.HOME,
		USERPROFILE: process.env.USERPROFILE,
		XDG_CONFIG_HOME: process.env.XDG_CONFIG_HOME,
	};
	try {
		if (process.platform === "win32") {
			process.env.APPDATA = path.join(root, "appdata");
			process.env.USERPROFILE = root;
		} else if (process.platform === "darwin") {
			process.env.HOME = root;
		} else {
			process.env.XDG_CONFIG_HOME = path.join(root, "config");
		}
		const isolatedArg = "--isolated=link-guard";
		const derived = defaultIsolatedUserDataDir("link-guard", "global");
		const unrelatedProfile = path.join(root, "unrelated-profile");
		fs.mkdirSync(path.dirname(derived), { recursive: true });
		fs.mkdirSync(unrelatedProfile, { recursive: true });
		fs.symlinkSync(
			unrelatedProfile,
			derived,
			process.platform === "win32" ? "junction" : "dir",
		);

		assert.equal(isTrustedIsolatedAuthUserDataDir({
			isolatedArg,
			userDataDir: derived,
			userDataDirEpoch: "1",
			userDataDerivedByRestart: true,
			selectedRegion: "global",
		}), false);
		assert.throws(
			() => createIsolatedAuthLaunchProof({ userDataDir: derived }),
			/symlink or junction/,
		);
		assert.equal(
			fs.existsSync(path.join(unrelatedProfile, ISOLATED_AUTH_LAUNCH_PROOF_FILE)),
			false,
		);
	} finally {
		for (const [key, value] of Object.entries(savedEnv)) {
			if (value === undefined) delete process.env[key];
			else process.env[key] = value;
		}
		fs.rmSync(root, { recursive: true, force: true });
	}
});

test("isolated auth launch proof binds the current derived sandbox and is private", () => {
	const userDataDir = fs.mkdtempSync(path.join(os.tmpdir(), "cindy-isolated-proof-"));
	try {
		const nonce = "b".repeat(64);
		assert.equal(createIsolatedAuthLaunchProof({
			userDataDir,
			isolationName: "oauth-review",
			now: 123_000,
			nonce,
		}), nonce);
		const proofPath = path.join(userDataDir, ISOLATED_AUTH_LAUNCH_PROOF_FILE);
		const proof = JSON.parse(fs.readFileSync(proofPath, "utf8"));
		assert.deepEqual(proof, {
			version: 1,
			nonce,
			userDataDir: canonicalizeUserDataDir(userDataDir),
			profileKind: "isolated-sandbox",
			epoch: 1,
			isolationName: "oauth-review",
			issuedAtMs: 123_000,
			expiresAtMs: 723_000,
		});
		if (process.platform !== "win32") assert.equal(fs.statSync(proofPath).mode & 0o077, 0);
		assert.deepEqual(fs.readdirSync(userDataDir), [ISOLATED_AUTH_LAUNCH_PROOF_FILE]);
	} finally {
		fs.rmSync(userDataDir, { recursive: true, force: true });
	}
});

test("isolated=@worktree derives the named sandbox from the checkout directory", () => {
	const root = path.join("/repo", "cindy-local-ollama-models");
	const name = isolationNameFromWorktree(root);
	const target = resolveRestartTargetUserDataDir({
		isolatedArg: "--isolated=@worktree",
		selectedRegion: "global",
		rootDir: root,
	});
	assert.match(name, /^local-ollama-models-[0-9a-f]{6}$/);
	assert.equal(target, defaultIsolatedUserDataDir(name, "global"));
});

test("invalid env isolation name falls back to the default sandbox", () => {
	assert.equal(sanitizeIsolationName("../Cindy"), "");
	assert.equal(sanitizeIsolationName("我的沙箱"), "");
	const target = resolveRestartTargetUserDataDir({
		isolatedEnv: "1",
		isolatedName: "../Cindy",
		selectedRegion: "cn",
	});
	assert.equal(target, defaultIsolatedUserDataDir("", "cn"));
	assert.equal(isOfficialProductionUserDataDir(target), false);
});

test("canonicalizeUserDataDir follows symlink parents when the leaf does not exist yet", () => {
	const root = fs.mkdtempSync(path.join(os.tmpdir(), "cindy-canon-"));
	const realParent = path.join(root, "real");
	const linkParent = path.join(root, "link");
	try {
		fs.mkdirSync(realParent);
		fs.symlinkSync(realParent, linkParent, process.platform === "win32" ? "junction" : "dir");
		const viaLink = canonicalizeUserDataDir(path.join(linkParent, "Cindy"));
		const viaReal = canonicalizeUserDataDir(path.join(realParent, "Cindy"));
		assert.equal(viaLink, viaReal);
	} finally {
		fs.rmSync(root, { recursive: true, force: true });
	}
});

test("isolated official-profile refuse happens before mkdir in the restart main flow", () => {
	const source = fs.readFileSync(new URL("../restart-desktop-remote.mjs", import.meta.url), "utf8");
	const refuseIdx = source.indexOf("isOfficialProductionUserDataDir(targetUserDataDir)");
	const mkdirIdx = source.indexOf("fs.mkdirSync(process.env.XDT_USER_DATA_DIR");
	assert.ok(refuseIdx > 0);
	assert.ok(mkdirIdx > refuseIdx);
});

test("isolated auth trust gate runs before credential write flags and userData creation", () => {
	const source = fs.readFileSync(new URL("../restart-desktop-remote.mjs", import.meta.url), "utf8");
	const trustIdx = source.lastIndexOf("if (!isTrustedIsolatedAuthUserDataDir({");
	const authFlagIdx = source.indexOf("process.env.XDT_ISOLATED_AUTH = '1';");
	const mkdirIdx = source.indexOf("fs.mkdirSync(process.env.XDT_USER_DATA_DIR");
	assert.ok(trustIdx > 0);
	assert.ok(authFlagIdx > trustIdx);
	assert.ok(mkdirIdx > authFlagIdx);
});

test("isolated auth proof is minted only by this invocation's accepted flag path", () => {
	const source = fs.readFileSync(new URL("../restart-desktop-remote.mjs", import.meta.url), "utf8");
	const ambientDeleteIdx = source.indexOf("clearInheritedIsolatedAuthAuthorization();");
	const authorizeIdx = source.indexOf("isolatedAuthAuthorizedByRestart = true;");
	const mintGuardIdx = source.indexOf("if (isolatedAuthAuthorizedByRestart) {");
	const mintIdx = source.indexOf("createIsolatedAuthLaunchProof({", mintGuardIdx);
	assert.ok(ambientDeleteIdx > 0);
	assert.ok(authorizeIdx > ambientDeleteIdx);
	assert.ok(mintGuardIdx > authorizeIdx);
	assert.ok(mintIdx > mintGuardIdx);
});

test("ordinary restart drops inherited isolated-auth capabilities", () => {
	const env = {
		XDT_ISOLATED_AUTH: "1",
		XDT_ALLOW_DEV_OAUTH_WRITE: "1",
		XDT_ISOLATED_AUTH_PROOF: "stale-proof",
		XDT_ISOLATED: "1",
	};
	clearInheritedIsolatedAuthAuthorization(env);
	assert.deepEqual(env, { XDT_ISOLATED: "1" });
});

test("preserve-running only shares a target with live records from the same region", () => {
	const userData = fs.mkdtempSync(path.join(os.tmpdir(), "cindy-shared-region-"));
	const records = path.join(userData, ".dev-instances");
	const knownRoot = path.resolve("/repo/cindy-global");
	fs.mkdirSync(records);
	try {
		fs.writeFileSync(
			path.join(records, `${process.pid}.json`),
			`${JSON.stringify({ schemaVersion: 1, pid: process.pid, region: "global", rootDir: knownRoot })}\n`,
		);
		const processes = [{
			pid: process.pid + 1,
			command: `electron --type=renderer --user-data-dir=${userData} --app-path=${path.join(knownRoot, "apps", "desktop")}`,
		}];
		assert.deepEqual(inspectSharedUserDataRegion(userData, "global", processes), {
			compatible: true,
			reason: null,
		});
		const mismatch = inspectSharedUserDataRegion(userData, "cn", processes);
		assert.equal(mismatch.compatible, false);
		assert.match(mismatch.reason, /pid=.*region=global/);

		fs.writeFileSync(
			path.join(records, `${process.pid}.json`),
			`${JSON.stringify({ schemaVersion: 1, pid: process.pid, rootDir: knownRoot })}\n`,
		);
		const unknown = inspectSharedUserDataRegion(userData, "global", processes);
		assert.equal(unknown.compatible, false);
		assert.match(unknown.reason, /region=unknown/);

		fs.writeFileSync(
			path.join(records, `${process.pid}.json`),
			`${JSON.stringify({ schemaVersion: 1, pid: process.pid, region: "global", rootDir: knownRoot })}\n`,
		);
		const unrecorded = inspectSharedUserDataRegion(userData, "global", [
			...processes,
			{
				pid: process.pid + 2,
				command: `electron --type=renderer --user-data-dir=${userData} --app-path=/repo/unknown/apps/desktop`,
			},
		]);
		assert.equal(unrecorded.compatible, false);
		assert.match(unrecorded.reason, /not covered/);
		assert.match(unrecorded.reason, new RegExp(`pid=${process.pid + 2}`));
	} finally {
		fs.rmSync(userData, { recursive: true, force: true });
	}
});

test("desktop restart runner forwards user args (incl. --isolated) into the kill stage", () => {
	const root = "/repo/cindy";
	const steps = buildDesktopRestartSteps(
		["--region=global", "--isolated=tgbot-review", "--reuse-terminal", "--wait-ready"],
		root,
	);
	assert.deepEqual(steps[0].args, [
		stepScript(root, "restart-desktop-remote.mjs"),
		"--region=global",
		"--isolated=tgbot-review",
		"--reuse-terminal",
		"--kill-only",
	]);
	assert.deepEqual(steps[steps.length - 1].args, [
		stepScript(root, "restart-desktop-remote.mjs"),
		"--region=global",
		"--isolated=tgbot-review",
		"--reuse-terminal",
		"--wait-ready",
	]);
});

test("desktop restart runner keeps the kill-before-deps order by default", () => {
	const root = "/repo/cindy";
	const steps = buildDesktopRestartSteps(["--wait-ready"], root);
	assert.deepEqual(steps.map((step) => step.args), [
		[stepScript(root, "restart-desktop-remote.mjs"), "--kill-only"],
		[stepScript(root, "ensure-deps.mjs")],
		[stepScript(root, "ensure-dev-runtime-assets.mjs")],
		[stepScript(root, "restart-desktop-remote.mjs"), "--wait-ready"],
	]);
});

test("desktop restart reports each real step before running it and stops progress on failure", () => {
	const events = [];
	const run = (step) => {
		events.push('run:' + step.progress);
		if (step.progress === 'assets') throw new Error('missing runtime');
	};
	assert.throws(() => runDesktopRestart(
		['--isolated=progress-test'], '/repo/cindy', run,
		(step) => events.push('step:' + step),
	), /missing runtime/);
	assert.deepEqual(events, [
		'step:stopping', 'run:stopping',
		'step:dependencies', 'run:dependencies',
		'step:assets', 'run:assets',
	]);
});

test("desktop restart process-control phase does not initialize startup configuration", () => {
	const processControlEnv = {};
	assert.equal(
		applyDesktopStartupConfigForPhase({
			argv: ["--kill-only", "--region=global", "--endpoints-cdn"],
			env: processControlEnv,
			mode: "remote",
		}),
		null,
	);
	assert.deepEqual(processControlEnv, {});

	const startupEnv = {};
	assert.deepEqual(
		applyDesktopStartupConfigForPhase({
			argv: ["--region=global"],
			env: startupEnv,
			mode: "remote",
		}),
		{
			region: "global",
			endpointsCdn: false,
			endpointManifestFile: "config/endpoint.global.json",
		},
	);
	assert.deepEqual(startupEnv, {
		CINDY_AUTH_REGION: "global",
		VITE_CINDY_AUTH_REGION: "global",
		XDT_ENDPOINT_MANIFEST_FILE: "config/endpoint.global.json",
	});
});

test("desktop restart rejects an unmerged migration before the kill step when --shared is explicit", () => {
	const repo = fs.mkdtempSync(path.join(os.tmpdir(), "cindy-restart-policy-"));
	const calls = [];
	try {
		fs.mkdirSync(path.join(repo, "apps", "desktop", "drizzle"), { recursive: true });
		fs.writeFileSync(path.join(repo, "apps", "desktop", "drizzle", "0000_init.sql"), "SELECT 0;\n");
		const git = (...args) => {
			const result = spawnSync("git", args, { cwd: repo, encoding: "utf8" });
			assert.equal(result.status, 0, result.stderr);
		};
		git("init", "-b", "main");
		git("config", "user.name", "Restart Policy Test");
		git("config", "user.email", "restart-policy@example.invalid");
		git("add", ".");
		git("commit", "-m", "base");
		git("update-ref", "refs/remotes/origin/main", "HEAD");
		git("symbolic-ref", "refs/remotes/origin/HEAD", "refs/remotes/origin/main");
		git("switch", "-c", "feature");
		fs.writeFileSync(path.join(repo, "apps", "desktop", "drizzle", "0001_feature.sql"), "SELECT 1;\n");

		assert.throws(
			() => runDesktopRestart(["--wait-ready", "--", "--shared"], repo, (step) => calls.push(step)),
			/Shared Cindy userData cannot run migration artifacts/,
		);
		assert.deepEqual(calls, []);
	} finally {
		fs.rmSync(repo, { recursive: true, force: true });
	}
});

test("desktop restart defaults to the stable dev sandbox without the shared migration gate", () => {
	const steps = [];
	runDesktopRestart(["--wait-ready"], "/repo/cindy", (step) => steps.push(step));
	assert.equal(steps.length, 4);
	assert.ok(steps[0].args.includes(DEFAULT_ISOLATED_ARG));
	assert.equal(steps[0].args.at(-1), "--kill-only");
	assert.ok(steps.at(-1).args.includes(DEFAULT_ISOLATED_ARG));
	assert.equal(steps.at(-1).args.at(-1), "--wait-ready");
});

test("preserve-running skips every kill stage and reaches the readiness start", () => {
	const root = "/repo/cindy";
	const steps = buildDesktopRestartSteps(
		["--wait-ready", "--", "--preserve-running"],
		root,
	);
	assert.deepEqual(steps.map((step) => step.args), [
		[stepScript(root, "ensure-deps.mjs")],
		[stepScript(root, "ensure-dev-runtime-assets.mjs")],
		[
			stepScript(root, "restart-desktop-remote.mjs"),
			"--preserve-running",
			"--wait-ready",
		],
	]);
});

test("precise replacement stays in the preserve-running pipeline", () => {
	const root = "/repo/cindy";
	const steps = buildDesktopRestartSteps(
		["--wait-ready", "--", "--preserve-running", "--replace-running-root=/repo/old-preview"],
		root,
	);
	assert.deepEqual(steps.map((step) => step.args), [
		[stepScript(root, "ensure-deps.mjs")],
		[stepScript(root, "ensure-dev-runtime-assets.mjs")],
		[
			stepScript(root, "restart-desktop-remote.mjs"),
			"--preserve-running",
			"--replace-running-root=/repo/old-preview",
			"--wait-ready",
		],
	]);
});

test("local restart keeps --local on both process-control stages", () => {
	const root = "/repo/cindy";
	const steps = buildDesktopRestartSteps(["--local", "--wait-ready"], root);
	assert.deepEqual(steps[0].args, [
		stepScript(root, "restart-desktop-remote.mjs"),
		"--local",
		"--kill-only",
	]);
	assert.deepEqual(steps.at(-1).args, [
		stepScript(root, "restart-desktop-remote.mjs"),
		"--local",
		"--wait-ready",
	]);
});

// Exercise the flags and redirected output of the supervisor, which differ from an interactive smoke.
const supervisedEnv = { CINDY_PERSONAL_FIXED_APP: '/fixture/Cindy.app',
	CINDY_PERSONAL_GENERATION: 'test', CINDY_PERSONAL_MONITOR_DIR: '/fixture/launch' };
const sharedArgs = ['--shared', '--wait-ready', '--reuse-terminal'];
const sharedPolicy = resolveDesktopLaunchPolicy(sharedArgs, { env: supervisedEnv, platform: 'darwin', stdoutIsTTY: false });

test('only a supervised fixed app with redirected output gives Forge a separate Terminal', () => {
	assert.deepEqual(sharedPolicy, { reuseTerminal: false, coldBuildTimeoutMs: 600_000 });
	const resolve = (args, env, stdoutIsTTY = false) =>
		resolveDesktopLaunchPolicy(args, { env, platform: 'darwin', stdoutIsTTY });
	assert.equal(resolve(sharedArgs, supervisedEnv, true).reuseTerminal, true);
	assert.deepEqual(resolve(sharedArgs, {}), { reuseTerminal: true, coldBuildTimeoutMs: null });
	assert.deepEqual(resolve(['--isolated=smoke', '--mock', '--reuse-terminal'], supervisedEnv),
		{ reuseTerminal: true, coldBuildTimeoutMs: 600_000 });
	assert.deepEqual(resolve(['--shared'], supervisedEnv), { reuseTerminal: false, coldBuildTimeoutMs: null });
});

test('cold start waits for Forge, then bounds auth/database from the first window', async t => {
	const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'cindy-cold-start-'));
	t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
	const file = path.join(dir, 'status.json');
	// Use real status files with a virtual clock; polling must neither repeat the window
	// extension nor discard a concrete failure reported during a slow build.
	async function simulate(events, policy = sharedPolicy) {
		let time = 0;
		const write = status => fs.writeFileSync(file, JSON.stringify(status));
		write({ state: 'pending' });
		return waitForDesktopStartup(file, 180_000, { ...policy, now: () => time, wait: async () => {
			const next = events.shift();
			assert.ok(next, 'waiter outlived its deadline');
			time = next.at;
			if (next.state) write(next);
		} });
	}
	const window = { at: 570_000, state: 'window-ready' };
	const ready = { at: 720_000, state: 'ready', pid: 123 };
	assert.deepEqual(await simulate([{ at: 200_000 }, window, ready]), ready);
	await assert.rejects(simulate([window, { at: 700_000 }, { at: 750_000 }]), /after window-ready within 180s/);
	assert.deepEqual(readDesktopStartupStatus(file), { state: 'abandoned', at: 750_000 });
	await assert.rejects(simulate([{ at: 600_000 }]), /cold build and first window within 600s/);
	await assert.rejects(simulate([{ at: 200_000, state: 'failed', code: 'MIGRATE_FAILED', message: 'fixture' }]),
		error => error.startupStatus?.code === 'MIGRATE_FAILED');
	assert.equal(fs.existsSync(file), false);
	await assert.rejects(simulate([{ at: 180_000 }], { coldBuildTimeoutMs: null }), /window\/auth\/database startup within 180s/);
});

test("desktop readiness status is parsed only after an atomic status file appears", () => {
	const statusPath = new URL(`./startup-${process.pid}.json`, import.meta.url);
	try {
		assert.equal(readDesktopStartupStatus(statusPath), null);
		fs.writeFileSync(statusPath, '{"state":"ready","pid":123}\n');
		assert.deepEqual(readDesktopStartupStatus(statusPath), { state: "ready", pid: 123 });
	} finally {
		fs.rmSync(statusPath, { force: true });
	}
});

test("desktop readiness waiter removes an acknowledged ready status", async () => {
	const statusPath = fileURLToPath(new URL(`./startup-ready-${process.pid}.json`, import.meta.url));
	try {
		fs.writeFileSync(statusPath, '{"state":"ready","pid":123}\n');
		await waitForDesktopStartup(statusPath, 10);
		assert.equal(fs.existsSync(statusPath), false);
	} finally {
		fs.rmSync(statusPath, { force: true });
	}
});

test("desktop readiness waiter keeps waiting after ready-to-show and surfaces database failure", async () => {
	const statusPath = fileURLToPath(new URL(`./startup-db-failed-${process.pid}.json`, import.meta.url));
	try {
		fs.writeFileSync(statusPath, '{"state":"window-ready","pid":123}\n');
		setTimeout(() => {
			fs.writeFileSync(statusPath, JSON.stringify({
				state: "failed",
				code: "MIGRATE_FAILED",
				message: "applied migration runtime identity changed at seq 77 (0077_nebulous_veda.sql)",
			}) + "\n");
		}, 10);

		await assert.rejects(
			waitForDesktopStartup(statusPath, 1_000),
			/MIGRATE_FAILED.*seq 77.*0077_nebulous_veda\.sql/,
		);
		assert.equal(fs.existsSync(statusPath), false);
	} finally {
		fs.rmSync(statusPath, { force: true });
	}
});

test("desktop readiness timeout leaves an abandoned tombstone for late Electron events", async () => {
	const statusPath = fileURLToPath(new URL(`./startup-timeout-${process.pid}.json`, import.meta.url));
	try {
		fs.writeFileSync(statusPath, '{"state":"pending"}\n');
		await assert.rejects(waitForDesktopStartup(statusPath, 0), /did not finish window\/auth\/database startup/);
		assert.equal(readDesktopStartupStatus(statusPath)?.state, "abandoned");
	} finally {
		fs.rmSync(statusPath, { force: true });
	}
});

test("structured startup failures keep their actionable reason", () => {
	assert.equal(
		formatDesktopStartupFailure({
			state: "failed",
			code: "SINGLE_INSTANCE_OWNED",
			message: "Another Cindy instance owns the primary slot.",
			detail: { userDataDir: "/tmp/Cindy" },
		}),
		"[SINGLE_INSTANCE_OWNED] Another Cindy instance owns the primary slot. (userDataDir=/tmp/Cindy)",
	);
});

// Test value: identifyDesktopProcesses must return the actual profile so whoami
// can load its ready/source record. Windows Crashpad's /prefetch:4 was included
// in that path, producing WHOAMI_MISMATCH for a running dev instance. Existing
// fixtures only used --switch boundaries; the minimum missing input is an
// unquoted profile path followed by /prefetch:4. Unit tier, in-memory process facts.
test("desktop whoami excludes Windows prefetch from the Crashpad userData path", () => {
	const sourceRoot = path.join(os.tmpdir(), "whoami-source");
	const userData = path.join(os.tmpdir(), "Application Support", "CindyGlobal-dev");
	const electron = path.join(sourceRoot, "node_modules", "electron", "dist", "electron.exe");
	const appPath = path.join(sourceRoot, "apps", "desktop");
	const instances = identifyDesktopProcesses([
		{ pid: 10, ppid: 9, command: `"${electron}" .` },
		{ pid: 11, ppid: 10, command: `"${electron}" --type=crashpad-handler --user-data-dir=${userData} /prefetch:4 --no-rate-limit --database=unused` },
		{ pid: 12, ppid: 10, command: `"${electron}" --type=renderer --app-path="${appPath}" --enable-sandbox` },
	], [{ rootDir: sourceRoot, branch: null }]);

	assert.equal(instances.length, 1);
	assert.equal(instances[0].userDataDir, userData);
});

test("desktop whoami identifies multiple passive previews sharing one userData", () => {
	const previewRoot = path.resolve("/repo/cindy-preview");
	const previewRootTwo = path.resolve("/repo/cindy-preview-two");
	const userData = path.resolve("/tmp/Cindy");
	const worktrees = parseWorktreeEntries([
		`worktree ${previewRoot}`,
		"HEAD abc123",
		"branch refs/heads/carol/preview/example",
		"",
		`worktree ${previewRootTwo}`,
		"HEAD def456",
		"branch refs/heads/carol/preview/two",
	].join("\n"));
	const electronMain = path.join(previewRoot, "node_modules", "electron", "dist", "Electron");
	const electronHelper = path.join(previewRoot, "node_modules", "electron", "helper");
	const appPath = path.join(previewRoot, "apps", "desktop");
	const devEnv = path.join(previewRoot, "apps", "desktop", "scripts", "dev-remote-env.mjs");
	const electronMainTwo = path.join(previewRootTwo, "node_modules", "electron", "dist", "Electron");
	const electronHelperTwo = path.join(previewRootTwo, "node_modules", "electron", "helper");
	const appPathTwo = path.join(previewRootTwo, "apps", "desktop");
	const devEnvTwo = path.join(previewRootTwo, "apps", "desktop", "scripts", "dev-remote-env.mjs");
	const processes = [
		{ pid: 10, ppid: 9, command: `${electronMain} .` },
		{ pid: 11, ppid: 10, command: `${electronHelper} --type=renderer --user-data-dir=${userData} --app-path=${appPath}` },
		{ pid: 9, ppid: 8, command: `XDT_SCHEDULER_PASSIVE='1' node ${devEnv} electron-forge start` },
		{ pid: 20, ppid: 19, command: `${electronMainTwo} .` },
		{ pid: 21, ppid: 20, command: `${electronHelperTwo} --type=renderer --user-data-dir=${userData} --app-path=${appPathTwo}` },
		{ pid: 19, ppid: 18, command: `set "XDT_SCHEDULER_PASSIVE=1" && node ${devEnvTwo} electron-forge start` },
	];
	const instances = identifyDesktopProcesses(processes, worktrees);

	assert.deepEqual(instances, [{
		pid: 10,
		rootDir: previewRoot,
		branch: "carol/preview/example",
		state: "ready",
		ready: true,
		mode: "remote",
		passive: true,
		isolated: null,
		userDataDir: userData,
		commit: null,
		commitVerified: false,
		source: "process-scan",
	}, {
		pid: 20,
		rootDir: previewRootTwo,
		branch: "carol/preview/two",
		state: "ready",
		ready: true,
		mode: "remote",
		passive: true,
		isolated: null,
		userDataDir: userData,
		commit: null,
		commitVerified: false,
		source: "process-scan",
	}]);
});

test("passive previews do not use a one-slot userData lock", () => {
	const bootstrap = fs.readFileSync(
		new URL("../../apps/desktop/src/main/bootstrap-electron.ts", import.meta.url),
		"utf8",
	);
	assert.equal(bootstrap.includes(".passive-dev.lock"), false);
	assert.equal(
		fs.existsSync(new URL("../../apps/desktop/src/main/passiveDevLock.ts", import.meta.url)),
		false,
	);
});

test("desktop whoami prefers launch-time commit metadata over process inference", () => {
	const worktrees = [{ rootDir: "/repo/cindy-preview", branch: "carol/preview/example" }];
	const scanned = [{
		pid: 10,
		rootDir: "/repo/cindy-preview",
		branch: "carol/preview/example",
		state: "ready",
		ready: true,
		mode: "unknown",
		passive: false,
		isolated: null,
		userDataDir: "/tmp/Cindy",
		commit: null,
		commitVerified: false,
		source: "process-scan",
	}];
	const merged = mergeDesktopInstanceRecords(scanned, [{
		pid: 10,
		rootDir: "/repo/cindy-preview",
		state: "ready",
		mode: "remote",
		region: "global",
		passive: true,
		isolated: false,
		userDataDir: "/tmp/Cindy",
		commit: "abc123",
		startedAtMs: 1,
		updatedAtMs: 2,
	}], worktrees);

	assert.equal(merged[0].commit, "abc123");
	assert.equal(merged[0].commitVerified, true);
	assert.equal(merged[0].region, "global");
	assert.equal(merged[0].source, "record");
});

// ── 登录 scenario harness env 白名单透传(implementation-plan Step 0 WHAT4)──

test("devEnvPrefix passes XDT_LOGIN_SCENARIO and VITE_SPLASH_PHASE_FIXTURE through on macOS with shell-safe quoting", () => {
	const prefix = devEnvPrefix(
		{
			XDT_LOGIN_SCENARIO: "error:verify-code:INVALID_CODE",
			VITE_SPLASH_PHASE_FIXTURE: "spawn_failed",
		},
		"darwin",
	);
	assert.equal(
		prefix,
		"XDT_LOGIN_SCENARIO='error:verify-code:INVALID_CODE' VITE_SPLASH_PHASE_FIXTURE='spawn_failed' CINDY_CUA_SMOKE='0' ",
	);
});

test("devEnvPrefix escapes single quotes in scenario values on POSIX shells", () => {
	const prefix = devEnvPrefix({ XDT_LOGIN_SCENARIO: "providers:both'x" }, "darwin");
	// shellSingleQuote 语义:内嵌单引号切段转义,拼回后 shell 读到原值。
	assert.ok(prefix.startsWith("XDT_LOGIN_SCENARIO='"));
	assert.ok(prefix.includes("'\\''") || prefix.includes("'\"'\"'"));
});

test("devEnvPrefix passes harness envs through on Windows cmd with quote stripping", () => {
	const prefix = devEnvPrefix(
		{
			XDT_LOGIN_SCENARIO: 'providers:"both"',
			VITE_SPLASH_PHASE_FIXTURE: "updating",
		},
		"win32",
	);
	assert.equal(
		prefix,
		'set "XDT_LOGIN_SCENARIO=providers:both" && set "VITE_SPLASH_PHASE_FIXTURE=updating" && set "CINDY_CUA_SMOKE=0" && ',
	);
});

test("CINDY_HOST_API reaches the desktop only for an isolated restart", () => {
	const target = "http://127.0.0.1:3456";
	const isolated = { CINDY_HOST_API: target };
	assert.equal(retainHostClientTargetForIsolated(isolated, true), "kept");
	assert.ok(devEnvPrefix(isolated, "darwin").includes(`CINDY_HOST_API='${target}'`));
	assert.ok(devEnvPrefix(isolated, "win32").includes(`set "CINDY_HOST_API=${target}"`));

	// A shared/production restart drops it from every launch path: the spawned
	// runner inherits process.env, and a reused macOS Terminal gets it unset.
	const shared = { CINDY_HOST_API: target };
	assert.equal(retainHostClientTargetForIsolated(shared, false), "dropped");
	assert.equal(shared.CINDY_HOST_API, undefined);
	assert.ok(!devEnvPrefix(shared, "darwin").includes("CINDY_HOST_API"));
	assert.ok(darwinStaleDevEnvUnset(shared).includes("CINDY_HOST_API"));
	assert.equal(retainHostClientTargetForIsolated({}, false), "absent");
});

test("devEnvPrefix forwards only the requested local relay override and unsets stale macOS values", () => {
	const env = { XDT_DEVICE_LINK_LOCAL_URL: "http://127.0.0.1:33355", XDT_DEVICE_LINK_CN_LOCAL_URL: "http://127.0.0.1:33355", XDT_DEVICE_LINK_GLOBAL_LOCAL_URL: "http://127.0.0.1:33356" };
	assert.ok(devEnvPrefix(env, "darwin").includes("XDT_DEVICE_LINK_LOCAL_URL='http://127.0.0.1:33355'"));
	assert.ok(devEnvPrefix(env, "win32").includes('set "XDT_DEVICE_LINK_LOCAL_URL=http://127.0.0.1:33355"'));
	assert.ok(darwinStaleDevEnvUnset({}).includes("XDT_DEVICE_LINK_LOCAL_URL"));
	assert.ok(devEnvPrefix(env, "darwin").includes("XDT_DEVICE_LINK_GLOBAL_LOCAL_URL='http://127.0.0.1:33356'"));
	assert.ok(devEnvPrefix(env, "win32").includes('set "XDT_DEVICE_LINK_CN_LOCAL_URL=http://127.0.0.1:33355"'));
	assert.ok(darwinStaleDevEnvUnset({}).includes("XDT_DEVICE_LINK_GLOBAL_LOCAL_URL"));
});

test("devEnvPrefix carries the Cindy Make test-window marker through restart", () => {
	assert.equal(
		devEnvPrefix({ XDT_CINDY_MAKE_TEST: "1" }, "darwin"),
		"XDT_CINDY_MAKE_TEST='1' CINDY_CUA_SMOKE='0' ",
	);
	assert.equal(
		devEnvPrefix({ XDT_CINDY_MAKE_TEST: "1" }, "win32"),
		'set "XDT_CINDY_MAKE_TEST=1" && set "CINDY_CUA_SMOKE=0" && ',
	);
});

test("devEnvPrefix overrides a stale Computer Use smoke flag in the target shell", () => {
	for (const value of [
		undefined,
		"",
		"0",
		"1",
		"cursor-goal",
		"desktop-pointer",
		"folder-picker",
		"invalid",
	]) {
		const env = value === undefined ? {} : { CINDY_CUA_SMOKE: value };
		const node = process.platform === "win32" ? "%CINDY_TEST_NODE%" : "$CINDY_TEST_NODE";
		const result = spawnSync(
			`${devEnvPrefix(env)}"${node}" -p "process.env.CINDY_CUA_SMOKE"`,
			{
				shell: true,
				env: { ...process.env, CINDY_CUA_SMOKE: "1", CINDY_TEST_NODE: process.execPath },
				encoding: "utf8",
				timeout: 5000,
			},
		);
		assert.equal(result.status, 0, result.stderr);
		assert.equal(result.stdout.trim(), [
			"1",
			"cursor-goal",
			"desktop-pointer",
			"folder-picker",
		].includes(value) ? value : "0", `caller value: ${value}`);
	}
});

test("devEnvPrefix omits harness envs when unset (whitelist stays opt-in)", () => {
	assert.equal(devEnvPrefix({}, "darwin"), "CINDY_CUA_SMOKE='0' ");
});

// Regression: an Agent PTY now opens a fresh Terminal.app, which does not inherit
// an explicit NODE_OPTIONS override from the invoking shell. The real launcher
// must pass it to the runner, and clear a stale value when the caller did not set it.
// Minimal input: NODE_OPTIONS=--max-old-space-size=12288. Tier: unit.
test("macOS detached dev launch preserves explicit NODE_OPTIONS and clears a stale override", () => {
	const options = "--max-old-space-size=12288 --trace-warnings";
	const env = { NODE_OPTIONS: options };
	assert.ok(devEnvPrefix(env, "darwin").includes(`NODE_OPTIONS='${options}'`));
	assert.ok(!unsetKeys(darwinStaleDevEnvUnset(env)).includes("NODE_OPTIONS"));
	assert.ok(unsetKeys(darwinStaleDevEnvUnset({})).includes("NODE_OPTIONS"));
	// Windows cmd.exe already inherits NODE_OPTIONS through Start-Process. Do not
	// re-encode it with cmd's quote stripping, which can damage quoted arguments.
	assert.ok(!devEnvPrefix(env, "win32").includes("NODE_OPTIONS"));
});

test("devEnvPrefix passes the explicit isolated OAuth write escape hatch", () => {
	assert.equal(
		devEnvPrefix(
			{
				XDT_ISOLATED_AUTH: "1",
				XDT_ALLOW_DEV_OAUTH_WRITE: "1",
				XDT_ISOLATED_AUTH_PROOF: "proof-nonce",
			},
			"darwin",
		),
		"XDT_ISOLATED_AUTH='1' XDT_ALLOW_DEV_OAUTH_WRITE='1' " +
			"XDT_ISOLATED_AUTH_PROOF='proof-nonce' CINDY_CUA_SMOKE='0' ",
	);
});

test("devEnvPrefix passes explicit model catalog test controls to Desktop", () => {
	const prefix = devEnvPrefix(
		{
			XDT_MODELS_URL: "http://127.0.0.1:43181/api/model-catalog/catalog",
			XDT_MODELS_PATH: "/tmp/model catalog.json",
			XDT_DISABLE_MODELS_FETCH: "1",
		},
		"darwin",
	);
	assert.equal(
		prefix,
		"CINDY_CUA_SMOKE='0' XDT_MODELS_URL='http://127.0.0.1:43181/api/model-catalog/catalog' " +
			"XDT_MODELS_PATH='/tmp/model catalog.json' XDT_DISABLE_MODELS_FETCH='1' ",
	);
});

test("formatDesktopDevVerdict prints a grepable ready block", () => {
	const text = formatDesktopDevVerdict({
		state: "ready",
		mode: "isolated",
		sandbox: "local-ollama",
		root: "/repo/cindy-local-ollama",
		commit: "abc123",
		pid: 42,
		region: "global",
	});
	assert.equal(
		text,
		[
			`${DESKTOP_DEV_VERDICT_PREFIX}=ready`,
			"mode=isolated",
			"sandbox=local-ollama",
			"root=/repo/cindy-local-ollama",
			"commit=abc123",
			"pid=42",
			"region=global",
			"",
		].join("\n"),
	);
});

test("formatDesktopDevVerdict flattens failed messages and keeps next", () => {
	const text = formatDesktopDevVerdict({
		state: "failed",
		code: "MIGRATION_POLICY",
		message: "Shared Cindy userData cannot run\nmigration artifacts",
		next: ISOLATED_RESTART_NEXT,
	});
	assert.match(text, new RegExp(`^${DESKTOP_DEV_VERDICT_PREFIX}=failed\\n`));
	assert.match(text, /code=MIGRATION_POLICY/);
	assert.match(text, /message=Shared Cindy userData cannot run migration artifacts/);
	assert.match(text, /next=pnpm restart:desktop:remote -- --isolated=@worktree/);
});

test("isolationNameFromWorktree strips cindy-, adds a path digest, and stays within 32 chars", () => {
	const named = isolationNameFromWorktree("/Users/dash/Code/Cindy/cindy-local-ollama-models");
	assert.match(named, /^local-ollama-models-[0-9a-f]{6}$/);
	assert.notEqual(
		named,
		isolationNameFromWorktree("/tmp/cindy-local-ollama-models"),
	);
	assert.match(
		isolationNameFromWorktree("/tmp/cindy-desktop-dev-startup-verdict"),
		/^desktop-dev-startup-verdi-[0-9a-f]{6}$/,
	);
	assert.match(isolationNameFromWorktree("/tmp/!!!"), /^worktree-[0-9a-f]{6}$/);
	assert.ok(isolationNameFromWorktree(`/tmp/cindy-${"a".repeat(80)}`).length <= 32);
});

test("resolveIsolatedArg expands @worktree to a named sandbox", () => {
	const root = "/repo/cindy-local-ollama-models";
	const expanded = resolveIsolatedArg(WORKTREE_ISOLATED_ARG, root);
	assert.match(expanded, /^--isolated=local-ollama-models-[0-9a-f]{6}$/);
	assert.equal(expanded, resolveIsolatedArg(WORKTREE_ISOLATED_ARG, root));
	assert.equal(resolveIsolatedArg("--isolated=feature-a", "/repo/x"), "--isolated=feature-a");
	assert.equal(resolveIsolatedArg("--isolated", "/repo/x"), "--isolated");
});

test("shouldRefuseHostedRestart blocks same-checkout hosts and other-checkout shared starts", () => {
	const own = "/repo/cindy-feature";
	const other = "/repo/cindy-other";
	assert.equal(
		shouldRefuseHostedRestart(
			{ pid: 10, command: `electron-forge start ${own}` },
			{ preserveRunning: false, ownRootDir: own, isolated: true },
		),
		true,
	);
	assert.equal(
		shouldRefuseHostedRestart(
			{ pid: 10, command: `electron-forge start ${other}` },
			{ preserveRunning: false, ownRootDir: own, isolated: true },
		),
		false,
	);
	assert.equal(
		shouldRefuseHostedRestart(
			{ pid: 10, command: `electron-forge start ${other}` },
			{ preserveRunning: false, ownRootDir: own, isolated: false },
		),
		true,
	);
	assert.equal(
		shouldRefuseHostedRestart(
			{ pid: 10, command: `electron-forge start ${own}` },
			{ preserveRunning: true, ownRootDir: own },
		),
		false,
	);
	assert.equal(
		shouldRefuseHostedRestart(null, { preserveRunning: false, ownRootDir: own }),
		false,
	);
});

test("whoami match becomes a ready verdict", () => {
	const root = path.resolve("/repo/cindy-preview");
	const verdict = buildDesktopDevVerdictFromWhoami({
		match: true,
		expected: { rootDir: root, commit: "abc123" },
		instances: [{
			pid: 99,
			rootDir: root,
			ready: true,
			commitVerified: true,
			commit: "abc123",
			isolated: true,
			region: "global",
		}],
	}, { isolated: true, sandbox: "preview" });
	assert.deepEqual(verdict, {
		state: "ready",
		mode: "isolated",
		sandbox: "preview",
		root,
		commit: "abc123",
		pid: 99,
		region: "global",
	});
});

test("whoami mismatch on shared start suggests isolated retry", () => {
	const root = path.resolve("/repo/cindy-preview");
	const verdict = buildDesktopDevVerdictFromWhoami({
		match: false,
		expected: { rootDir: root, commit: "abc123" },
		instances: [],
	}, { isolated: false });
	assert.equal(verdict.state, "failed");
	assert.equal(verdict.code, "WHOAMI_MISMATCH");
	assert.equal(verdict.next, ISOLATED_RESTART_NEXT);
});

test("an unreadable process table is unavailable, not a mismatch", () => {
	const root = path.resolve("/repo/cindy-preview");
	const verdict = buildDesktopDevVerdictFromWhoami({
		match: false,
		expected: { rootDir: root, commit: "abc123" },
		processScan: { ok: false, code: "ENOBUFS", message: "spawnSync ps ENOBUFS" },
		instances: [],
	}, { isolated: false });
	assert.equal(verdict.state, "failed");
	assert.equal(verdict.code, "WHOAMI_UNAVAILABLE");
	assert.match(verdict.message, /ENOBUFS/);
	// 重开沙箱解决不了「读不到进程表」，不要再建议重启。
	assert.equal(verdict.next, undefined);
});

test("a readable process table keeps the mismatch verdict", () => {
	const root = path.resolve("/repo/cindy-preview");
	const verdict = buildDesktopDevVerdictFromWhoami({
		match: false,
		expected: { rootDir: root, commit: "abc123" },
		processScan: { ok: true },
		instances: [],
	}, { isolated: false });
	assert.equal(verdict.code, "WHOAMI_MISMATCH");
});

test("shared migration policy failure keeps an isolated next command", () => {
	const verdict = buildDesktopDevVerdictFromFailure(
		new Error("Shared Cindy userData cannot run migration artifacts that are not canonical on origin/main."),
		{ isolated: false, rootDir: "/repo/cindy-feature" },
	);
	assert.equal(verdict.state, "failed");
	assert.equal(verdict.code, "MIGRATION_POLICY");
	assert.equal(verdict.next, ISOLATED_RESTART_NEXT);
	assert.equal(verdict.root, "/repo/cindy-feature");
});

test("isolated failures do not suggest another isolated start", () => {
	assert.equal(shouldSuggestIsolatedNext({ isolated: true, code: "MIGRATE_FAILED" }), false);
	const verdict = buildDesktopDevVerdictFromFailure(
		Object.assign(new Error("[MIGRATE_FAILED] applied identity changed"), {
			startupStatus: { code: "MIGRATE_FAILED", message: "applied identity changed" },
		}),
		{ isolated: true, sandbox: "feature" },
	);
	assert.equal(verdict.code, "MIGRATE_FAILED");
	assert.equal(verdict.next, undefined);
	assert.equal(verdict.mode, "isolated");
});

test("userData conflicts in the shared dev sandbox suggest a per-worktree sandbox", () => {
	const verdict = buildDesktopDevVerdictFromFailure(
		new Error("Target userData is already in use by another checkout's dev instance: /x"),
		{ isolated: true, sandbox: "dev", code: "USERDATA_IN_USE" },
	);
	assert.equal(verdict.code, "USERDATA_IN_USE");
	assert.equal(verdict.next, ISOLATED_RESTART_NEXT);
});

test("failure verdict carries the dev terminal log path", () => {
	const verdict = buildDesktopDevVerdictFromFailure(new Error("boom"), {
		isolated: true,
		log: "/repo/cindy-feature/apps/desktop/logs/dev-terminal.log",
	});
	assert.match(
		formatDesktopDevVerdict(verdict),
		/^log=\/repo\/cindy-feature\/apps\/desktop\/logs\/dev-terminal\.log$/m,
	);
});

test("inferDesktopDevFailureCode reads tagged startup failures", () => {
	assert.equal(inferDesktopDevFailureCode("[SINGLE_INSTANCE_OWNED] owned"), "SINGLE_INSTANCE_OWNED");
	assert.equal(
		inferDesktopDevFailureCode("Desktop dev did not finish window/auth/database startup within 120s."),
		"STARTUP_TIMEOUT",
	);
});

test("collectDesktopWhoamiReport can be built from injected process facts", () => {
	const root = path.resolve("/repo/cindy-preview");
	const report = collectDesktopWhoamiReport({
		rootDir: root,
		commit: "abc123",
		worktrees: [{ rootDir: root, branch: "dash/preview" }],
		processes: [],
		scanned: [{
			pid: 10,
			rootDir: root,
			branch: "dash/preview",
			state: "ready",
			ready: true,
			mode: "remote",
			passive: true,
			isolated: null,
			userDataDir: "/tmp/Cindy",
			commit: null,
			commitVerified: false,
			source: "process-scan",
		}],
		records: [{
			schemaVersion: 1,
			pid: 10,
			rootDir: root,
			state: "ready",
			mode: "remote",
			region: "global",
			passive: true,
			isolated: false,
			userDataDir: "/tmp/Cindy",
			commit: "abc123",
			startedAtMs: 1,
			updatedAtMs: 2,
		}],
	});
	assert.equal(report.match, true);
	assert.deepEqual(report.processScan, { ok: true });
	assert.equal(buildDesktopDevVerdictFromWhoami(report).state, "ready");
});

test("process scans report ENOBUFS instead of an empty process table", () => {
	// Node spawnSync 默认 maxBuffer 是 1 MiB；大进程表上 ps 会 ENOBUFS，status 为 null，
	// stdout 只有半截。旧实现 return []，等于告诉调用方「系统里一个进程都没有」。
	const enobufs = {
		status: null,
		error: Object.assign(new Error("spawnSync ps ENOBUFS"), { code: "ENOBUFS" }),
		stdout: "1 0 s001 /sbin/launchd\n",
	};
	const runCommand = () => enobufs;

	const posix = scanProcessTable({ platform: "darwin", runCommand });
	assert.deepEqual(posix.processes, []);
	assert.equal(posix.error.code, "ENOBUFS");
	assert.match(posix.error.message, /ENOBUFS/);

	const win32 = scanProcessTable({ platform: "win32", runCommand });
	assert.equal(win32.error.code, "ENOBUFS");

	assert.throws(
		() => scanRestartProcessTable({ platform: "darwin", runCommand }),
		/\[PROCESS_SCAN_FAILED\].*ENOBUFS/,
	);
	assert.throws(
		() => scanRestartProcessTable({ platform: "win32", runCommand }),
		/\[PROCESS_SCAN_FAILED\].*ENOBUFS/,
	);
});

test("restart scan failure gets its own verdict code", () => {
	assert.equal(
		inferDesktopDevFailureCode("[PROCESS_SCAN_FAILED] Could not read the process table (ENOBUFS)"),
		"PROCESS_SCAN_FAILED",
	);
	const verdict = buildDesktopDevVerdictFromFailure(
		new Error("[PROCESS_SCAN_FAILED] Could not read the process table (ENOBUFS)"),
		{ isolated: false, rootDir: "/repo/cindy-feature" },
	);
	assert.equal(verdict.code, "PROCESS_SCAN_FAILED");
	assert.equal(verdict.next, undefined);
});

test("process scans ask ps for more than the 1 MiB spawnSync default", () => {
	const output = [
		"  501     1 s001 /sbin/launchd",
		"  777   501 s002 /repo/cindy/node_modules/electron/Electron.app/Contents/MacOS/Electron .",
	].join("\n");
	const calls = [];
	const runCommand = (command, args, options) => {
		calls.push({ command, args, options });
		return { status: 0, stdout: output };
	};

	const whoamiScan = scanProcessTable({ platform: "darwin", runCommand });
	assert.equal(whoamiScan.error, null);
	assert.deepEqual(whoamiScan.processes.map((proc) => proc.pid), [501, 777]);

	const restartScan = scanRestartProcessTable({ platform: "darwin", runCommand });
	assert.equal(restartScan[1].pid, 777);
	assert.equal(restartScan[1].ppid, 501);
	assert.equal(restartScan[1].tty, "s002");
	assert.match(restartScan[1].command, /node_modules\/electron\//);

	assert.deepEqual(calls.map((call) => call.command), ["ps", "ps"]);
	for (const call of calls) assert.ok(call.options.maxBuffer >= 4 * 1024 * 1024);
});

test("Windows scans read process tables larger than the spawnSync default", () => {
	// #6537 / review P1: the existing buffer regression only covered ps. Exercise
	// both production scanners with >1 MiB JSON; a fake spawn boundary reproduces
	// ENOBUFS without a real subprocess in the default runner tier.
	const commandLine = `node ${"x".repeat(1024 * 1024)}`;
	const stdout = JSON.stringify({ ProcessId: 777, ParentProcessId: 501, CommandLine: commandLine });
	const runCommand = (command, _args, options = {}) => {
		assert.equal(command, "powershell.exe");
		if (Buffer.byteLength(stdout) > (options.maxBuffer ?? 1024 * 1024)) {
			return {
				status: null, stdout: "",
				error: Object.assign(new Error("spawnSync powershell.exe ENOBUFS"), { code: "ENOBUFS" }),
			};
		}
		return { status: 0, stdout };
	};
	const expected = [{ pid: 777, ppid: 501, command: commandLine }];
	const whoami = scanProcessTable({ platform: "win32", runCommand });
	assert.equal(whoami.error, null);
	assert.deepEqual(whoami.processes, expected);
	assert.deepEqual(scanRestartProcessTable({ platform: "win32", runCommand }), expected);
});

test("posix process rows parse the pid/ppid/command columns", () => {
	assert.deepEqual(
		parsePosixProcessTable("  501     1 /sbin/launchd\n   12 501 node script.mjs\n"),
		[
			{ pid: 501, ppid: 1, command: "/sbin/launchd" },
			{ pid: 12, ppid: 501, command: "node script.mjs" },
		],
	);
});

test("isolatedRestartNextCommand keeps region and local mode", () => {
	assert.equal(isolatedRestartNextCommand(), ISOLATED_RESTART_NEXT);
	assert.equal(
		isolatedRestartNextCommand({ region: "cn" }),
		"pnpm restart:desktop:remote --region=cn -- --isolated=@worktree",
	);
	assert.equal(
		isolatedRestartNextCommand({ local: true }),
		"pnpm restart:desktop:local -- --isolated=@worktree",
	);
	const verdict = buildDesktopDevVerdictFromFailure(
		new Error("Shared Cindy userData cannot run migration artifacts that are not canonical on origin/main."),
		{ isolated: false, region: "cn" },
	);
	assert.equal(verdict.next, "pnpm restart:desktop:remote --region=cn -- --isolated=@worktree");
});

test("host identity uses the same conservative path match as kill", () => {
	const own = "/repo/cindy-feature";
	assert.equal(commandContainsPath(`electron-forge start ${own} --isolated=feature`, own), false);
	assert.equal(commandContainsPath(`${own}/node_modules/electron`, own), true);
	assert.equal(
		shouldRefuseHostedRestart(
			{ pid: 10, command: `${own}/node_modules/electron` },
			{ preserveRunning: false, ownRootDir: own, isolated: true },
		),
		true,
	);
	assert.equal(
		shouldRefuseHostedRestart(
			{ pid: 10, command: `${own} extra/node_modules/electron` },
			{ preserveRunning: false, ownRootDir: own, isolated: true },
		),
		false,
	);
});

test("hosted restart sees XDT_ISOLATED as isolation intent", () => {
	const own = "/repo/cindy-feature";
	const other = "/repo/cindy-other/node_modules/electron";
	assert.equal(
		shouldRefuseHostedRestart(
			{ pid: 10, command: other },
			{ preserveRunning: false, ownRootDir: own, isolated: true },
		),
		false,
	);
});

test("restartContextFromArgv reads --region cn and XDT_ISOLATED", () => {
	assert.equal(restartContextFromArgv(["--region", "cn"]).region, "cn");
	assert.equal(restartContextFromArgv([], { XDT_ISOLATED: "1" }).isolated, true);
	assert.equal(
		buildDesktopDevVerdictFromFailure(new Error("WHOAMI_MISMATCH"), {
			...restartContextFromArgv(["--region", "cn"]),
		}).next,
		"pnpm restart:desktop:remote --region=cn -- --isolated=@worktree",
	);
});

test("worktree sandbox hash follows the foldCase option from the volume", () => {
	assert.equal(
		isolationNameFromWorktree("/repo/Foo/cindy-feature", { foldCase: true }),
		isolationNameFromWorktree("/repo/foo/cindy-feature", { foldCase: true }),
	);
	assert.notEqual(
		isolationNameFromWorktree("/repo/Foo/cindy-feature", { foldCase: false }),
		isolationNameFromWorktree("/repo/foo/cindy-feature", { foldCase: false }),
	);
});

test("named isolated does not keep another checkout's inherited userData dir", () => {
	const derived = defaultIsolatedUserDataDir("local-ollama-models-abc123", "global");
	assert.equal(
		inheritedUserDataBlocksNamedIsolation(
			"--isolated=local-ollama-models-abc123",
			defaultIsolatedUserDataDir("other-sandbox", "global"),
			derived,
		),
		true,
	);
	assert.equal(
		inheritedUserDataBlocksNamedIsolation("--isolated=local-ollama-models-abc123", derived, derived),
		false,
	);
	assert.equal(
		inheritedUserDataBlocksNamedIsolation("--isolated", defaultIsolatedUserDataDir("other-sandbox", "global"), derived),
		false,
	);
	assert.equal(
		inheritedUserDataBlocksNamedIsolation("--isolated=local-ollama-models-abc123", "/custom/profile", derived),
		false,
	);
});

test("assertDesktopRestartStepSucceeded throws so runner can print a verdict", () => {
	assert.throws(
		() => assertDesktopRestartStepSucceeded(
			{ label: "verify desktop dependencies", args: ["ensure-deps.mjs"] },
			{ status: 1 },
		),
		(error) => error instanceof DesktopRestartStepError
			&& error.alreadyHasVerdict === false
			&& error.exitCode === 1,
	);
	assert.throws(
		() => assertDesktopRestartStepSucceeded(
			{ label: "start desktop and wait for readiness", args: ["restart.mjs", "--wait-ready"] },
			{ status: 2 },
		),
		(error) => error instanceof DesktopRestartStepError && error.alreadyHasVerdict === true,
	);
	assert.throws(
		() => assertDesktopRestartStepSucceeded(
			{ label: "stop existing desktop dev processes", args: ["restart.mjs", "--kill-only"] },
			{ status: 1 },
		),
		(error) => error instanceof DesktopRestartStepError && error.alreadyHasVerdict === true,
	);
});

test('Linux readiness binds the reported renderer to a live descendant in the same checkout', () => {
  const rootDir = path.resolve('/repo/cindy');
  const executable = path.join(rootDir, 'node_modules', 'electron', 'dist', 'electron');
  const scanned = [{ pid: 10, rootDir, ready: false, state: 'starting' }];
  const records = [{ pid: 10, rootDir, state: 'ready', rendererPid: 12 }];
  const processes = [
    { pid: 10, ppid: 1, command: `${executable} .` },
    { pid: 11, ppid: 10, command: `${executable} --type=zygote` },
    { pid: 12, ppid: 11, command: `${executable} --type=zygote` },
  ];
  assert.equal(applyLinuxRendererEvidence(scanned, records, processes, 'linux')[0].ready, true);
  for (const recordsVariant of [[], [{ ...records[0], rendererPid: 99 }],
    [{ ...records[0], rootDir: path.resolve('/other') }], [{ ...records[0], state: 'starting' }]]) {
    assert.equal(applyLinuxRendererEvidence(scanned, recordsVariant, processes, 'linux')[0].ready, false);
  }
  for (const replacement of [
    { ...processes[2], ppid: 99 },
    { ...processes[2], command: '/other/electron --type=zygote' },
    { ...processes[2], command: `${executable} --type=utility` },
  ]) {
    assert.equal(applyLinuxRendererEvidence(scanned, records, [...processes.slice(0, 2), replacement], 'linux')[0].ready, false);
  }
  assert.equal(applyLinuxRendererEvidence(scanned, records, processes, 'darwin')[0].ready, false);
  assert.equal(applyLinuxRendererEvidence(scanned, records, processes, 'win32')[0].ready, false);
});

function unsetKeys(prefix) {
	const match = /^unset ([^;]+); $/.exec(prefix);
	return match ? match[1].split(" ") : [];
}

test("darwinStaleDevEnvUnset clears every forwarded variable this launch did not set", () => {
	const keys = unsetKeys(darwinStaleDevEnvUnset({}));
	// 身份与数据目录类:Terminal 残留会让预览落进别的沙箱或认领错误钥匙串身份。
	for (const key of [
		"XDT_ISOLATED",
		"XDT_ISOLATED_NAME",
		"XDT_USER_DATA_DIR",
		"XDT_USER_DATA_DIR_EPOCH",
		"XDT_DEVICE_ID_OVERRIDE",
		"XDT_SCHEDULER_PASSIVE",
		"XDT_ISOLATED_AUTH",
		"XDT_ISOLATED_AUTH_PROOF",
	]) {
		assert.ok(keys.includes(key), `${key} should be unset`);
	}
	// CINDY_CUA_SMOKE 总由 devEnvPrefix 显式赋值,不需要也不应被清。
	assert.ok(!keys.includes("CINDY_CUA_SMOKE"));
});

test("darwinStaleDevEnvUnset keeps variables this launch forwards (isolated without isolated-auth)", () => {
	const env = {
		XDT_ISOLATED: "1",
		XDT_ISOLATED_NAME: "src-feature-1a2b3c",
		XDT_USER_DATA_DIR: "/tmp/CindyGlobal-dev2-src-feature-1a2b3c",
	};
	const keys = unsetKeys(darwinStaleDevEnvUnset(env));
	for (const key of Object.keys(env)) assert.ok(!keys.includes(key), `${key} must not be unset`);
	for (const key of ["XDT_USER_DATA_DIR_EPOCH", "XDT_ISOLATED_AUTH", "XDT_ISOLATED_AUTH_PROOF"]) {
		assert.ok(keys.includes(key), `${key} should be unset`);
	}
	// 被转发的值与被清除的键互不重叠:同一次命令里不会先赋值再 unset。
	const forwarded = devEnvPrefix(env, "darwin");
	for (const key of keys) assert.ok(!forwarded.includes(`${key}=`), `${key} both forwarded and unset`);
});

test("darwin dev terminal output is recorded through script(1) under the checkout logs without placing a FIFO in logs", () => {
	const logPath = desktopDevTerminalLogPath("/repo/cindy feature");
	assert.equal(logPath, path.join("/repo/cindy feature", "apps", "desktop", "logs", "dev-terminal.log"));
	const fifoDir = path.join(os.tmpdir(), "cindy-fifo-root");
	const command = darwinTerminalLoggedCommand("'node' 'runner.mjs' 'remote'", logPath, {
		envPrefix: "XDT_ISOLATED='1' ",
		maxBytes: 1024,
		fifoDir,
	});
	assert.match(command, /^\{ /);
	assert.ok(command.includes(`head -c 1024 > '${logPath}'`), command);
	// FIFO 必须建在临时目录而不是 apps/desktop/logs/ 下，避免 dev 运行时递归 grep 阻塞在活跃 FIFO 上。
	assert.ok(command.includes(`mktemp -d '${path.join(fifoDir, "cindy-dev-term.XXXXXX")}'`), command);
	assert.ok(!command.includes(`${logPath}.fifo`), command);
	// 环境变量前缀必须紧贴 script，才能传给 dev 进程。
	assert.match(command, /&& XDT_ISOLATED='1' \/usr\/bin\/script -q -F "\$cindyDevFifo" 'node' 'runner\.mjs' 'remote'; /);
	assert.match(command, /\(exit \$cindyDevExit\); \}$/);
});

test("logged terminal command keeps the child exit code, caps the log size, and keeps FIFOs out of the log dir", {
	skip: process.platform !== "darwin" ? "script(1) flags differ outside macOS" : false,
}, () => {
	const dir = fs.mkdtempSync(path.join(os.tmpdir(), "cindy-dev-term-"));
	const fifoDir = fs.mkdtempSync(path.join(os.tmpdir(), "cindy-dev-term-fifo-"));
	try {
		const logPath = path.join(dir, "dev-terminal.log");
		const probePath = path.join(dir, "running-entries.txt");
		const child = `sh -c 'ls -A "${dir}" > "${probePath}"; i=0; while [ $i -lt 2000 ]; do echo line-$i-$CINDY_PROBE; i=$((i+1)); done; exit 4'`;
		const logged = darwinTerminalLoggedCommand(child, logPath, {
			envPrefix: "CINDY_PROBE='ok' ",
			maxBytes: 64,
			fifoDir,
		});
		const result = spawnSync("/bin/sh", ["-c", `cd / && ${logged}; echo exit=$?`], {
			encoding: "utf8",
			stdio: ["ignore", "pipe", "pipe"],
		});
		assert.match(result.stdout, /exit=4\s*$/);
		assert.equal(fs.statSync(logPath).size, 64);
		assert.match(fs.readFileSync(logPath, "utf8"), /line-0-ok/);
		// 运行期间日志目录下不能出现任何 .fifo，退出后临时目录也被清理。
		assert.doesNotMatch(fs.readFileSync(probePath, "utf8"), /\.fifo\b/);
		assert.equal(fs.existsSync(`${logPath}.fifo`), false);
		assert.deepEqual(fs.readdirSync(fifoDir), []);
	} finally {
		fs.rmSync(dir, { recursive: true, force: true });
		fs.rmSync(fifoDir, { recursive: true, force: true });
	}
});

test("reusing a terminal refuses headless input instead of opening a window", () => {
	if (process.platform !== "darwin" || !process.stdin.isTTY) {
		assert.throws(() => currentDarwinTerminal(), /requires a live macOS terminal/);
	}
});

test("explicit terminal reuse drains redirected output after ready", {
	skip: process.platform !== "darwin", timeout: 30_000,
}, (t) => {
	const dir = fs.mkdtempSync(path.join(os.tmpdir(), "cindy-one-terminal-"));
	t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
	const module = new URL("../restart-desktop-remote.mjs", import.meta.url).href;
	const quote = value => `'${value.replaceAll("'", "'\\''")}'`;
	const app = path.join(dir, "app with 'quotes.mjs");
	fs.writeFileSync(app, `
import fs from 'node:fs';
if (!process.stdin.isTTY || !process.stdout.isTTY) process.exit(91);
console.log('fixture-ready');
setTimeout(() => {
  for (let i = 0; i < 144; i++) fs.writeSync(1, 'x'.repeat(65536));
  console.log('fixture-after-log-cap');
  process.exit(7);
}, 150);
`);
	const coordinator = path.join(dir, "coordinator.mjs");
	fs.writeFileSync(coordinator, `
import fs from 'node:fs';
import { currentDarwinTerminal, launchDarwinDevInCurrentTerminal } from ${JSON.stringify(module)};
if (!process.stdin.isTTY || process.stdout.isTTY) process.exit(92);
const tty = currentDarwinTerminal();
const child = launchDarwinDevInCurrentTerminal(${JSON.stringify(`${quote(process.execPath)} ${quote(app)}`)}, ${JSON.stringify(path.join(dir, "dev.log"))});
child.on('error', error => { throw error; });
child.on('exit', code => { console.log(JSON.stringify({code, tty})); process.exit(code); });
`);
	const supervisor = path.join(dir, "supervisor.mjs");
	fs.writeFileSync(supervisor, `
import fs from 'node:fs';
import { spawnSync } from 'node:child_process';
const output = fs.openSync(${JSON.stringify(path.join(dir, "coordinator.log"))}, 'w');
const result = spawnSync(process.execPath, [${JSON.stringify(coordinator)}], {
  detached: true, stdio: ['inherit', output, output], timeout: 20000,
});
fs.closeSync(output);
process.exit(result.status ?? 93);
`);
	const display = fs.openSync(path.join(dir, "terminal.log"), "w");
	let result;
	try {
		// A test PTY stands in for an existing Terminal window. The production
		// coordinator receives its stdin while its stdout is redirected to a file.
		result = spawnSync("/usr/bin/script", ["-q", "/dev/null", process.execPath, supervisor], {
			stdio: ["ignore", display, display], timeout: 25000,
		});
	} finally { fs.closeSync(display); }
	assert.equal(result.error, undefined);
	assert.equal(result.status, 7, fs.readFileSync(path.join(dir, "coordinator.log"), "utf8"));
	const receipt = JSON.parse(fs.readFileSync(path.join(dir, "coordinator.log"), "utf8"));
	assert.match(receipt.tty, /^\/dev\/tty/);
	assert.equal(receipt.code, 7);
	assert.equal(fs.statSync(path.join(dir, "dev.log")).size, 8 * 1024 * 1024);
	assert.match(fs.readFileSync(path.join(dir, "dev.log"), "utf8").slice(0, 100), /fixture-ready/);
	assert.match(fs.readFileSync(path.join(dir, "terminal.log"), "utf8").slice(-200), /fixture-after-log-cap/);
	assert.equal(fs.existsSync(path.join(dir, "dev.log.fifo")), false);
});

test("readDesktopDevLogTail strips terminal control sequences and keeps the last lines", () => {
	const dir = fs.mkdtempSync(path.join(os.tmpdir(), "cindy-dev-log-"));
	try {
		const logPath = path.join(dir, "dev-terminal.log");
		fs.writeFileSync(
			logPath,
			"\x04\b\bstart\r\n\x1b[32mvite ready\x1b[0m\r\nprogress 1\rprogress 2\r\n\r\nError: boom\r\n",
		);
		assert.deepEqual(readDesktopDevLogTail(logPath), ["start", "vite ready", "progress 2", "Error: boom"]);
		assert.deepEqual(readDesktopDevLogTail(logPath, 2), ["progress 2", "Error: boom"]);
		assert.deepEqual(readDesktopDevLogTail(path.join(dir, "missing.log")), []);
	} finally {
		fs.rmSync(dir, { recursive: true, force: true });
	}
});

// Shared signed runtimes must still identify each release/profile independently;
// otherwise an upgrade can overlook a running instance or claim another release ready.
// Minimal input: two releases sharing one binary; only one has a live renderer. Tier: unit + temp receipt.
// PR #10066 regression: the existing no-argument input missed whitespace after
// apps/desktop; one trailing --user-data-dir argument made both instances vanish.
// Production identifyDesktopProcesses must retain checkout ownership/readiness
// without accepting desktop-other. Unit fixture; full file runs in about 1 second.
test('whoami attributes a shared personal shell to its business checkout', { skip: process.platform !== 'darwin' && 'macOS-only fixed app runtime' }, () => {
 const dir=fs.mkdtempSync(path.join(os.tmpdir(),'shared-shell-whoami-'));
 try {
  const roots=['first','second'].map(n=>path.join(dir,n)), runtime=path.join(dir,'runtime');
  for(const root of roots){const resources=path.join(root,'apps/desktop/resources');fs.mkdirSync(resources,{recursive:true});
   fs.writeFileSync(path.join(resources,'personal-native.json'),JSON.stringify({runtime:{directory:runtime,key:'runtime-fixture',digest:'fixture-digest'}}));}
  const fixed=path.join(dir,'Cindy Personal.app');
  fs.writeFileSync(fixed+'.personal-install.json',JSON.stringify({key:'runtime-fixture',digest:'fixture-digest'}));
  const binary=path.join(runtime,'Cindy.app/Contents/MacOS/Electron');
  const processes=[{pid:11,ppid:1,command:`${binary} ${roots[0]}/apps/desktop`},
   {pid:12,ppid:11,command:`helper --type=renderer --app-path=${roots[0]}/apps/desktop --user-data-dir=${dir}/sandbox`},
   {pid:21,ppid:1,command:`${fixed}/Contents/MacOS/Electron ${roots[1]}/apps/desktop`}];
  for (const separator of ['', ' ', '\t']) {
   const suffix = separator ? `${separator}--user-data-dir=${dir}/sandbox --enable-logging` : '';
   const candidates = processes.map(proc => ({ ...proc, command: proc.command + suffix }));
   candidates.push(
    {pid:31,ppid:1,command:`${binary} ${roots[0]}/apps/desktop-other${suffix}`},
    {pid:41,ppid:1,command:`${fixed}/Contents/MacOS/Electron ${roots[1]}/apps/desktop-other${suffix}`},
   );
   const found=identifyDesktopProcesses(candidates,roots.map(rootDir=>({rootDir,branch:null})));
   assert.deepEqual(found.map(i=>[i.pid,i.rootDir,i.ready]),[[11,roots[0],true],[21,roots[1],false]],
    `shared and fixed runtimes with separator ${JSON.stringify(separator)}`);
  }
  assert.equal(isRepositoryDesktopDevProcess(processes[0],[roots[0]],999),true);
  assert.equal(isRepositoryDesktopDevProcess(processes[0],[roots[1]],999),false);
  assert.equal(isRepositoryDesktopDevProcess(processes[2],[roots[1]],999),true);
  assert.ok(devEnvPrefix({CINDY_PERSONAL_FIXED_APP:fixed},'darwin').includes(`CINDY_PERSONAL_FIXED_APP='${fixed}'`));
  assert.ok(darwinStaleDevEnvUnset({}).includes('CINDY_PERSONAL_FIXED_APP'));
  fs.unlinkSync(fixed+'.personal-install.json');
  assert.equal(identifyDesktopProcesses(processes,roots.map(rootDir=>({rootDir,branch:null}))).length,1);
 } finally {fs.rmSync(dir,{recursive:true,force:true});}
});

// Real kill partition: changing userData never makes a shared instance in this checkout safe
// to restart. This is the missing regression behind personal manual-check's unsafe rehearsal.
test('isolated preview refuses a shared instance in its checkout before stopping or clearing caches', () => {
 const root='/tmp/fixture-personal-baseline';
 const processes=[{pid:42,ppid:1,command:`/Users/fixture/Applications/Cindy Personal.app/Contents/MacOS/Electron ${root}/apps/desktop --user-data-dir=/tmp/shared`}];
 const dev=processes.filter(p=>isRepositoryDesktopDevProcess(p,[root]));
 assert.equal(dev.length,1);
 assert.throws(()=>assertNoRestartTargets(dev,root,[root]),/occupied checkout/);
 assert.doesNotThrow(()=>assertNoRestartTargets(processes,'/tmp/another-candidate',[root,'/tmp/another-candidate']));
});

// An ambiguous endpoint source must not stop the currently running dev client.
test("desktop restart rejects conflicting private endpoint flags before process control", () => {
  const steps = [];
  assert.throws(() => runDesktopRestart(
    ["--region=cn", "--endpoints-file=/private/cloud test/endpoint.json", "--endpoints-cdn"],
    "/repo/cindy", (step) => steps.push(step), () => {},
  ), /cannot be combined/);
  assert.deepEqual(steps, []);
});

// Regression: Antigravity (`agy`) and PTY-backed agent harnesses allocate a real PTY
// (stdin.isTTY && stdout.isTTY === true) with TERM=dumb and/or agent env markers.
// Treating that PTY as an interactive human terminal keeps desktop-dev-runner attached
// to the agent command forever after DESKTOP_DEV_VERDICT=ready, blocking the ACP turn.
// Minimal input: PTY flags true + TERM=dumb or agent markers. Tier: unit.
test("agent PTYs launch desktop dev in an independent system terminal instead of hanging the command", () => {
  const pty = { stdinIsTTY: true, stdoutIsTTY: true };

  // Human interactive terminals keep inline launch on both macOS and Windows (where TERM is unset).
  assert.equal(hasInteractiveTty({ ...pty, env: { TERM: "xterm-256color" } }), true);
  assert.equal(hasInteractiveTty({ ...pty, env: {} }), true);
  assert.equal(hasInteractiveTty({ ...pty, env: { ANTIGRAVITY_AGENT: "0", CLAUDECODE: "false" } }), true);
  assert.equal(shouldLaunchInSystemTerminal({ ...pty, platform: "darwin", env: { TERM: "xterm-256color" } }), false);
  assert.equal(shouldLaunchInSystemTerminal({ ...pty, platform: "win32", env: {} }), false);

  // Dumb PTYs and agent-hosted PTYs must detach into Terminal.app / cmd.exe.
  assert.equal(hasInteractiveTty({ ...pty, env: { TERM: "dumb" } }), false);
  assert.equal(hasInteractiveTty({ ...pty, env: { Term: " DUMB " } }), false);
  for (const env of [
    { TERM: "xterm-256color", ANTIGRAVITY_AGENT: "1" },
    { TERM: "xterm-256color", CLAUDECODE: "1" },
    { TERM: "xterm-256color", CODEX_CI: "1" },
    { TERM: "xterm-256color", CODEX_THREAD_ID: "thread-123" },
    { TERM: "xterm-256color", CINDY_GHOST_ID: "_root__cindy-antigravity-acp" },
    { antigravity_agent: "1" },
  ]) {
    assert.equal(hasInteractiveTty({ ...pty, env }), false, `expected non-interactive for ${JSON.stringify(env)}`);
    assert.equal(shouldLaunchInSystemTerminal({ ...pty, platform: "darwin", env }), true);
    assert.equal(shouldLaunchInSystemTerminal({ ...pty, platform: "win32", env }), true);
    assert.equal(shouldLaunchInSystemTerminal({ ...pty, platform: "linux", env }), false);
  }

  // Explicit --reuse-terminal still owns the current terminal instead of opening another window.
  assert.equal(
    shouldLaunchInSystemTerminal({
      ...pty,
      reuseTerminal: true,
      platform: "darwin",
      env: { TERM: "dumb", ANTIGRAVITY_AGENT: "1" },
    }),
    false,
  );

  // Detached Windows cmd.exe must not inherit caller agent markers or TERM=dumb.
  assert.deepEqual(
    stripNonInteractiveAgentEnv({
      PATH: "/usr/bin",
      TERM: "dumb",
      ANTIGRAVITY_AGENT: "1",
      claudecode: "1",
      CODEX_CI: "1",
      CODEX_THREAD_ID: "t-1",
      CINDY_GHOST_ID: "_root__cindy-antigravity-acp",
      XDT_ISOLATED: "1",
    }),
    { PATH: "/usr/bin", XDT_ISOLATED: "1" },
  );
  assert.deepEqual(
    stripNonInteractiveAgentEnv({ TERM: "xterm-256color", FOO: "bar" }),
    { TERM: "xterm-256color", FOO: "bar" },
  );
  // Inherited Cindy cli-proxy-bridge proxies are stripped while user proxies and NO_PROXY survive.
  assert.deepEqual(
    stripNonInteractiveAgentEnv({
      PATH: "/usr/bin",
      HTTPS_PROXY: "http://127.0.0.1:54620",
      https_proxy: "http://127.0.0.1:54620/",
      HTTP_PROXY: "http://127.0.0.1:7890",
      NO_PROXY: "localhost,127.0.0.1,::1",
      CINDY_CLI_PROXY_BRIDGE_URL: "http://127.0.0.1:54620",
    }),
    {
      PATH: "/usr/bin",
      HTTP_PROXY: "http://127.0.0.1:7890",
      NO_PROXY: "localhost,127.0.0.1,::1",
    },
  );
});

test("darwinStaleCliProxyBridgeUnset strips leaked bridge proxies in sh/zsh while keeping user proxies", {
  skip: process.platform === "win32" && "POSIX shell snippet",
}, () => {
  const snippet = darwinStaleCliProxyBridgeUnset();
  const shells = ["/bin/sh", ...(fs.existsSync("/bin/zsh") ? ["/bin/zsh"] : [])];
  const probe = `${snippet}printf '%s|%s|%s|%s' "\${HTTPS_PROXY:-}" "\${https_proxy:-}" "\${NO_PROXY:-}" "\${CINDY_CLI_PROXY_BRIDGE_URL:-}"`;
  const cases = [
    [
      "matching bridge is cleared",
      {
        HTTPS_PROXY: "http://127.0.0.1:54620",
        https_proxy: "http://127.0.0.1:54620/",
        NO_PROXY: "localhost,127.0.0.1,::1",
        CINDY_CLI_PROXY_BRIDGE_URL: "http://127.0.0.1:54620",
      },
      "||localhost,127.0.0.1,::1|",
    ],
    [
      "user override is preserved while stale lowercase bridge is cleared",
      {
        HTTPS_PROXY: "http://127.0.0.1:7890",
        https_proxy: "http://127.0.0.1:54620",
        NO_PROXY: "corp.local",
        CINDY_CLI_PROXY_BRIDGE_URL: "http://127.0.0.1:54620",
      },
      "http://127.0.0.1:7890||corp.local|",
    ],
    [
      "non-loopback marker never strips a user proxy",
      {
        HTTPS_PROXY: "http://corp.proxy:8080",
        https_proxy: "http://corp.proxy:8080",
        CINDY_CLI_PROXY_BRIDGE_URL: "http://corp.proxy:8080",
      },
      "http://corp.proxy:8080|http://corp.proxy:8080||",
    ],
  ];
  for (const shell of shells) {
    for (const [label, extraEnv, expected] of cases) {
      const result = spawnSync(shell, ["-eu", "-c", probe], {
        env: { PATH: process.env.PATH, ...extraEnv },
        encoding: "utf8",
      });
      assert.equal(result.status, 0, `${shell} (${label}): ${result.stderr}`);
      assert.equal(result.stdout, expected, `${shell} (${label})`);
    }
  }
});

// Unit: macOS dev/personal launches prefer Ghostty tabs when installed, allow CINDY_DEV_TERMINAL
// overrides, and format concise tab titles for multi-tab single-window management.
// Minimal input: env + app existence fake + tab context. Tier: unit.
test("macOS terminal backend selection and Ghostty tab title formatting", () => {
  const installed = new Set(["/Applications/Ghostty.app"]);
  const userInstalled = new Set([path.join("/Users/dev", "Applications", "Ghostty.app")]);
  const existsIn = (set) => (candidate) => set.has(candidate);
  const appPaths = ["/Applications/Ghostty.app", path.join("/Users/dev", "Applications", "Ghostty.app")];

  assert.deepEqual(
    resolveDarwinTerminalBackend({ env: {}, existsSync: existsIn(installed), appPaths }),
    { backend: "ghostty", explicit: false },
  );
  assert.deepEqual(
    resolveDarwinTerminalBackend({ env: { CINDY_DEV_TERMINAL: "AUTO" }, existsSync: existsIn(userInstalled), appPaths }),
    { backend: "ghostty", explicit: false },
  );
  assert.deepEqual(
    resolveDarwinTerminalBackend({ env: {}, existsSync: () => false, appPaths }),
    { backend: "terminal", explicit: false },
  );
  assert.deepEqual(
    resolveDarwinTerminalBackend({ env: { CINDY_DEV_TERMINAL: "terminal" }, existsSync: existsIn(installed), appPaths }),
    { backend: "terminal", explicit: true },
  );
  assert.deepEqual(
    resolveDarwinTerminalBackend({ env: { cindy_dev_terminal: "Terminal.app" }, existsSync: existsIn(installed), appPaths }),
    { backend: "terminal", explicit: true },
  );
  assert.deepEqual(
    resolveDarwinTerminalBackend({ env: { CINDY_DEV_TERMINAL: "ghostty" }, existsSync: existsIn(installed), appPaths }),
    { backend: "ghostty", explicit: true },
  );
  assert.throws(
    () => resolveDarwinTerminalBackend({ env: { CINDY_DEV_TERMINAL: "ghostty" }, existsSync: () => false, appPaths }),
    /Ghostty\.app was not found/,
  );
  assert.throws(
    () => resolveDarwinTerminalBackend({ env: { CINDY_DEV_TERMINAL: "iterm" }, existsSync: existsIn(installed), appPaths }),
    /Unsupported CINDY_DEV_TERMINAL/,
  );

  assert.equal(
    formatDarwinTerminalTabTitle({
      rootDir: path.resolve("/repo/cindy-src"),
      mode: "remote",
      env: { CINDY_PERSONAL_MONITOR_DIR: "/tmp/mon", CINDY_PERSONAL_GENERATION: "gen-1" },
    }),
    "Cindy Personal · Desktop",
  );
  assert.equal(
    formatDarwinTerminalTabTitle({
      rootDir: path.resolve("/repo/cindy-src/.cindy-worktrees/my-wt"),
      mode: "remote",
      env: { XDT_ISOLATED: "1", XDT_ISOLATED_NAME: "my-wt" },
    }),
    "Cindy Dev · my-wt",
  );
  assert.equal(
    formatDarwinTerminalTabTitle({
      rootDir: path.resolve("/repo/cindy-src"),
      mode: "local",
      env: {},
    }),
    "Cindy Dev · cindy-src · local",
  );
});

// Unit: Ghostty launch opens a named tab in front window without stealing focus, auto-falls back
// to Terminal.app if Ghostty AppleScript fails, and cleans up the launch script on explicit failure.
// Minimal input: injected osascript runner/spawner + temp dir. Tier: unit.
test("macOS Ghostty launch opens named tab, falls back in auto mode, and fails closed when forced", () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "cindy-ghostty-launch-"));
  try {
    const fakeChild = () => ({ pid: 4321, on() {}, unref() {} });
    const installed = () => true;

    // 1. Happy path: Ghostty opens named tab in existing window without `activate`.
    const runCalls = [];
    const spawnCalls = [];
    const logs = [];
    const ok = launchDarwinDevTerminal("echo hello", {
      mode: "remote",
      rootDir: path.resolve("/repo/cindy-src"),
      env: { XDT_ISOLATED: "1", XDT_ISOLATED_NAME: "feature-x" },
      dir,
      existsSync: installed,
      runCommand: (cmd, args, opts) => {
        runCalls.push({ cmd, args, opts });
        return { status: 0, stdout: "created\n", stderr: "" };
      },
      spawnCommand: (...args) => {
        spawnCalls.push(args);
        return fakeChild();
      },
      logger: { log: (m) => logs.push(m), warn: (m) => logs.push(`WARN:${m}`) },
    });
    assert.equal(ok.backend, "ghostty");
    assert.equal(ok.fallback, false);
    assert.equal(ok.tabTitle, "Cindy Dev · feature-x");
    assert.equal(spawnCalls.length, 0);
    assert.equal(runCalls.length, 1);
    const ghosttyLines = appleScriptLines(runCalls[0].args);
    assert.ok(ghosttyLines.includes("set targetTab to new tab in front window with configuration cfg"));
    // The script must run under an explicit /bin/zsh rather than the shell the user configured in
    // Ghostty, and the outer shell must exit right after so the tab closes on its own: Ghostty's
    // command mode keeps the exited surface open (wait after command false does not apply).
    assert.ok(ghosttyLines.includes(
      'set initial input of cfg to "/bin/zsh -li " & quoted form of scriptPath & " ; exit" & linefeed',
    ));
    assert.ok(!ghosttyLines.some((line) => line.includes("command of cfg")));
    assert.ok(!ghosttyLines.includes("activate"), "Ghostty tab launch must not steal focus");
    assert.equal(runCalls[0].args.at(-2), ok.scriptPath);
    assert.equal(runCalls[0].args.at(-1), "Cindy Dev · feature-x");
    assert.ok(fs.existsSync(ok.scriptPath));

    // 1b. The tab was created before a later AppleScript step failed: falling back would open a
    // second terminal for the same script, so the launch counts as successful (with a warning).
    const partialSpawns = [];
    const partialWarnings = [];
    const partial = launchDarwinDevTerminal("echo partial", {
      mode: "remote",
      rootDir: path.resolve("/repo/cindy-src"),
      env: {},
      dir,
      existsSync: installed,
      runCommand: () => ({ status: 1, stdout: "created\n", stderr: "Ghostty got an error: name override failed" }),
      spawnCommand: (...args) => {
        partialSpawns.push(args);
        return fakeChild();
      },
      logger: { log: () => {}, warn: (m) => partialWarnings.push(m) },
    });
    assert.equal(partial.backend, "ghostty");
    assert.equal(partial.fallback, false);
    assert.equal(partialSpawns.length, 0, "an already-created Ghostty tab must not trigger a Terminal fallback");
    assert.match(partialWarnings.join("\n"), /osascript exited abnormally/);

    // 2. Auto fallback: Ghostty AppleScript failure before tab creation falls back to Terminal.app.
    const fallbackSpawns = [];
    const fallbackRuns = [];
    const fallbackWarnings = [];
    const fb = launchDarwinDevTerminal("echo fallback", {
      mode: "remote",
      rootDir: path.resolve("/repo/cindy-src"),
      env: {},
      dir,
      existsSync: installed,
      runCommand: (cmd, args) => {
        fallbackRuns.push({ cmd, args });
        return fallbackRuns.length === 1
          ? { status: 1, stdout: "", stderr: "Not authorized to send Apple events to Ghostty" }
          : { status: 0, stdout: "created /dev/ttys004\n", stderr: "" };
      },
      spawnCommand: (cmd, args) => {
        fallbackSpawns.push({ cmd, args });
        return fakeChild();
      },
      logger: { log: () => {}, warn: (m) => fallbackWarnings.push(m) },
    });
    assert.equal(fb.backend, "terminal");
    assert.equal(fb.fallback, true);
    assert.equal(fallbackSpawns.length, 1);
    assert.equal(fallbackRuns.length, 2);
    assert.equal(fallbackRuns[1].args.at(-1), darwinTerminalLaunchCommand(fb.scriptPath));
    assert.equal(fallbackSpawns[0].args.at(-1), "/dev/ttys004");
    const watcherLines = appleScriptLines(fallbackSpawns[0].args);
    const cleanupHandler = appleScriptLines(osascriptCloseDarwinTerminalTtyArgs("/dev/ttys004"));
    assert.deepEqual(watcherLines.slice(0, cleanupHandler.indexOf("on run argv")),
      cleanupHandler.slice(0, cleanupHandler.indexOf("on run argv")));
    assert.match(fallbackWarnings.join("\n"), /falling back to Terminal\.app/);
    assert.ok(fs.existsSync(fb.scriptPath));

    // 3. Explicit CINDY_DEV_TERMINAL=ghostty: removes temp script and throws instead of falling back.
    const beforeScripts = new Set(fs.readdirSync(dir));
    assert.throws(
      () => launchDarwinDevTerminal("echo strict", {
        mode: "remote",
        rootDir: path.resolve("/repo/cindy-src"),
        env: { CINDY_DEV_TERMINAL: "ghostty" },
        dir,
        existsSync: installed,
        runCommand: () => ({ status: 1, stdout: "", stderr: "AppleScript disabled" }),
        spawnCommand: () => {
          throw new Error("must not fall back to Terminal.app");
        },
        logger: { log: () => {}, warn: () => {} },
      }),
      /Failed to open Ghostty tab/,
    );
    assert.deepEqual(new Set(fs.readdirSync(dir)), beforeScripts, "failed explicit launch must clean up temp script");
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("Terminal.app launch reports AppleScript failure and never starts a watcher", () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "cindy-terminal-denied-"));
  try {
    for (const backend of ["terminal", "auto"]) {
      let attempts = 0;
      assert.throws(() => launchDarwinDevTerminal("echo no", {
        dir,
        env: { CINDY_DEV_TERMINAL: backend },
        existsSync: () => true,
        runCommand: () => {
          attempts += 1;
          return { status: 1, stderr: "Not authorized to send Apple events" };
        },
        spawnCommand: () => assert.fail("no watcher without a confirmed tab"),
        logger: { log: () => assert.fail("the launch must not report success"), warn: () => {} },
      }), /Failed to open Terminal\.app \(Not authorized to send Apple events\)/);
      assert.equal(attempts, backend === "terminal" ? 1 : 2);
      assert.deepEqual(fs.readdirSync(dir), []);
    }
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("Terminal.app launch without a TTY receipt preserves the accepted startup script", () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "cindy-terminal-no-tty-"));
  const warnings = [];
  try {
    const result = launchDarwinDevTerminal("echo accepted", {
      dir,
      env: { CINDY_DEV_TERMINAL: "terminal" },
      runCommand: () => ({ status: 0, stdout: "created\n" }),
      spawnCommand: () => assert.fail("no watcher without an identified TTY"),
      logger: { log: () => {}, warn: (message) => warnings.push(message) },
    });
    assert.equal(result.backend, "terminal");
    assert.ok(fs.existsSync(result.scriptPath));
    assert.match(warnings.join("\n"), /automatic tab cleanup is unavailable/);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

// Unit: closing stale dev TTYs must only talk to already-running terminal apps so AppleScript
// never launches a closed Terminal.app or Ghostty.app during restart.
// Minimal input: fake process table + osascript spy. Tier: unit.
test("macOS stale TTY cleanup targets only running terminal apps and short-circuits after Ghostty closes", () => {
  const ghosttyProc = { pid: 100, command: "/Applications/Ghostty.app/Contents/MacOS/ghostty" };
  const terminalProc = { pid: 200, command: "/System/Applications/Utilities/Terminal.app/Contents/MacOS/Terminal" };

  assert.deepEqual([...runningDarwinTerminalBackends([ghosttyProc])], ["ghostty"]);
  assert.deepEqual([...runningDarwinTerminalBackends([terminalProc])], ["terminal"]);
  assert.deepEqual([...runningDarwinTerminalBackends([{ pid: 300, command: "/bin/zsh" }])], []);

  // Only Ghostty running -> never invokes Terminal AppleScript.
  const ghosttyOnlyCalls = [];
  closeDarwinTerminalTtys(["/dev/ttys012"], {
    platform: "darwin",
    processes: [ghosttyProc],
    runCommand: (cmd, args) => {
      ghosttyOnlyCalls.push({ cmd, args });
      return { status: 0, stdout: "closed\n", stderr: "" };
    },
    logger: { warn: () => {} },
  });
  assert.equal(ghosttyOnlyCalls.length, 1);
  assert.deepEqual(ghosttyOnlyCalls[0].args, osascriptCloseDarwinGhosttyTtyArgs("/dev/ttys012"));

  // Both running: ttys012 closed by Ghostty (skips Terminal), ttys013 not in Ghostty (falls through to Terminal).
  const mixedCalls = [];
  closeDarwinTerminalTtys(["/dev/ttys012", "/dev/ttys013"], {
    platform: "darwin",
    processes: [ghosttyProc, terminalProc],
    runCommand: (_cmd, args) => {
      const isGhostty = appleScriptLines(args).some((line) => line.includes('application "Ghostty"'));
      const tty = args.at(-1);
      mixedCalls.push({ backend: isGhostty ? "ghostty" : "terminal", tty });
      return { status: 0, stdout: isGhostty && tty === "/dev/ttys012" ? "closed\n" : "", stderr: "" };
    },
    logger: { warn: () => {} },
  });
  assert.deepEqual(mixedCalls, [
    { backend: "ghostty", tty: "/dev/ttys012" },
    { backend: "ghostty", tty: "/dev/ttys013" },
    { backend: "terminal", tty: "/dev/ttys013" },
  ]);

  // Neither running -> zero osascript invocations.
  const noneCalls = [];
  closeDarwinTerminalTtys(["/dev/ttys012"], {
    platform: "darwin",
    processes: [{ pid: 300, command: "/bin/zsh" }],
    runCommand: (...args) => {
      noneCalls.push(args);
      return { status: 0, stdout: "", stderr: "" };
    },
    logger: { warn: () => {} },
  });
  assert.equal(noneCalls.length, 0);

  // Unreadable process table -> skip cleanup instead of assuming Terminal.app is running,
  // which would relaunch a closed Terminal window just to close a tab.
  const scanFailureCalls = [];
  const scanFailureWarnings = [];
  closeDarwinTerminalTtys(["/dev/ttys012"], {
    platform: "darwin",
    runCommand: (cmd) => {
      scanFailureCalls.push(cmd);
      return { status: 1, stdout: "", stderr: "ps failed" };
    },
    logger: { warn: (message) => scanFailureWarnings.push(message) },
  });
  assert.ok(!scanFailureCalls.includes("osascript"), "unreadable process table must not touch any terminal app");
  assert.match(scanFailureWarnings.join("\n"), /Skipped macOS terminal cleanup/);
});

// Unit: interactive human shells can opt into detaching into a Ghostty / system terminal via
// --detach-terminal or CINDY_DEV_TERMINAL_DETACH=1, while --reuse-terminal and CINDY_DEV_TERMINAL_SPAWNED=1
// prevent unwanted extra tabs or recursive relaunches.
// Minimal input: interactive PTY + detach flag/env + conflict argv. Tier: unit.
test("interactive shells opt into detached system terminal without breaking reuse-terminal or recursion guard", () => {
  const pty = { stdinIsTTY: true, stdoutIsTTY: true };

  // Explicit --detach-terminal detaches an interactive macOS or Windows shell, never Linux.
  assert.equal(shouldLaunchInSystemTerminal({ ...pty, detachTerminal: true, platform: "darwin", env: { TERM: "xterm-256color" } }), true);
  assert.equal(shouldLaunchInSystemTerminal({ ...pty, detachTerminal: true, platform: "win32", env: {} }), true);
  assert.equal(shouldLaunchInSystemTerminal({ ...pty, detachTerminal: true, platform: "linux", env: { TERM: "xterm-256color" } }), false);

  // CINDY_DEV_TERMINAL_DETACH=1 detaches interactive shells, and is ignored once CINDY_DEV_TERMINAL_SPAWNED=1 is set.
  assert.equal(hasDetachTerminalEnv({ CINDY_DEV_TERMINAL_DETACH: "1" }), true);
  assert.equal(hasDetachTerminalEnv({ cindy_dev_terminal_detach: "true" }), true);
  assert.equal(hasDetachTerminalEnv({ CINDY_DEV_TERMINAL_DETACH: "0" }), false);
  assert.equal(hasDetachTerminalEnv({ CINDY_DEV_TERMINAL_DETACH: "1", CINDY_DEV_TERMINAL_SPAWNED: "1" }), false);
  assert.equal(shouldLaunchInSystemTerminal({ ...pty, platform: "darwin", env: { TERM: "xterm-256color", CINDY_DEV_TERMINAL_DETACH: "1" } }), true);
  assert.equal(
    shouldLaunchInSystemTerminal({
      ...pty,
      platform: "darwin",
      env: { TERM: "xterm-256color", CINDY_DEV_TERMINAL_DETACH: "1", CINDY_DEV_TERMINAL_SPAWNED: "1" },
    }),
    false,
  );

  // Supervised --reuse-terminal still wins over CINDY_DEV_TERMINAL_DETACH=1.
  assert.equal(
    shouldLaunchInSystemTerminal({
      ...pty,
      reuseTerminal: true,
      platform: "darwin",
      env: { TERM: "xterm-256color", CINDY_DEV_TERMINAL_DETACH: "1" },
    }),
    false,
  );

  // Combining --detach-terminal and --reuse-terminal is rejected before stopping any process.
  assert.match(
    desktopRestartArgvConflictMessage(["--detach-terminal", "--reuse-terminal"]) ?? "",
    /--detach-terminal cannot be combined with --reuse-terminal/,
  );

  // Guard snippet unsets CINDY_DEV_TERMINAL_DETACH and exports CINDY_DEV_TERMINAL_SPAWNED=1;
  // stripNonInteractiveAgentEnv also strips detach markers for Windows Start-Process.
  assert.equal(
    darwinDetachedTerminalGuardPrefix(),
    "unset CINDY_DEV_TERMINAL_DETACH; export CINDY_DEV_TERMINAL_SPAWNED=1; ",
  );
  assert.deepEqual(
    stripNonInteractiveAgentEnv({
      PATH: "/usr/bin",
      CINDY_DEV_TERMINAL_DETACH: "1",
      CINDY_DEV_TERMINAL_SPAWNED: "1",
    }),
    { PATH: "/usr/bin" },
  );
});

// Unit: launchDarwinDevTerminal honors sanitized explicit tabTitle and label overrides for
// reuse across non-restart manual dev entrypoints.
// Minimal input: injected osascript runner + custom tabTitle with control chars. Tier: unit.
test("launchDarwinDevTerminal applies explicit sanitized tabTitle and label overrides", () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "cindy-ghostty-title-"));
  try {
    const logs = [];
    const calls = [];
    const launched = launchDarwinDevTerminal("echo ok", {
      dir,
      env: { CINDY_DEV_TERMINAL: "ghostty" },
      tabTitle: "Cindy Dev · wt\n\t· mobile",
      label: "mobile",
      existsSync: () => true,
      runCommand: (cmd, args) => {
        calls.push({ cmd, args });
        return { status: 0, stdout: "created\n", stderr: "" };
      },
      logger: { log: (msg) => logs.push(msg), warn: () => {} },
    });
    assert.equal(launched.backend, "ghostty");
    assert.equal(launched.tabTitle, "Cindy Dev · wt · mobile");
    assert.equal(calls[0].args.at(-1), "Cindy Dev · wt · mobile");
    assert.match(logs.join("\n"), /Opened mobile in a Ghostty tab \(Cindy Dev · wt · mobile\)/);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});
