#!/usr/bin/env node
import { execFileSync, spawn } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { createRequire } from "node:module";
import { fileURLToPath } from "node:url";
import {
	electronBinaryCheckSkipReason,
	findElectronBinaryIssue,
} from "./ensure-deps.mjs";
import { resolvePnpmInvocation } from "./shared/pnpm-invocation.mjs";
import { extractFlakyRetriedLines, stripAnsi } from "./shared/vitest-flaky-reporter.mjs";
import {
	DEFAULT_LOCAL_VITEST_MAX_WORKERS,
	isVitestCiEnvironment,
	resolveLocalVitestWorkerBudget,
	resolveWorkspaceVitestWorkerCap,
	VITEST_MAX_WORKERS_ENV,
} from "./shared/vitest-local-workers.mjs";
import {
	acquireTestGateLock,
	shouldUseTestGateLock,
	TEST_GATE_LOCK_ENV,
} from "./test-gate-lock.mjs";
import { createRelatedUnitPlan } from "./test-related.mjs";

export { extractFlakyRetriedLines };

export const VITEST_RETRY_ENV = "XDT_VITEST_RETRY";
export const DEFAULT_CI_VITEST_UNIT_RETRY = 3;
const DESKTOP_FILE_TIMINGS_ENV = "XDT_VITEST_FILE_TIMINGS";
const VITEST_FLAKY_REPORTER_REL_PATH = path.join(
	"scripts",
	"shared",
	"vitest-flaky-reporter.mjs",
);

const ROOT = path.resolve(fileURLToPath(new URL("..", import.meta.url)));
const require = createRequire(import.meta.url);
const IGNORED_PARTS = new Set([
	"node_modules",
	"dist",
	"build",
	"release",
	"coverage",
	".git",
	".cache",
	"tmp",
]);
const NESTED_NON_WORKSPACES = ["apps/desktop/cindy-updater", "tools"];
const VALID_STATUSES = new Set([
	"required",
	"notApplicable",
	"manual",
	"external",
	"deferred",
]);
const VALID_COVERAGE_MODES = new Set(["workspace", "allowlist"]);
const VALID_EXECUTION_MODES = new Set(["normal", "exclusive"]);
const MAX_DEFAULT_WORKSPACE_CONCURRENCY = 4;
const DEFAULT_CAPTURED_OUTPUT_LIMIT = 2 * 1024 * 1024;

export function normalizeRelPath(value) {
	return value.replace(/\\/g, "/");
}

export function parseWorkspacePatterns(text) {
	const patterns = [];
	let inPackages = false;
	for (const line of text.split(/\r?\n/)) {
		if (!inPackages) {
			if (/^packages:\s*(?:#.*)?$/.test(line)) inPackages = true;
			continue;
		}
		if (!line.trim() || /^\s*#/.test(line)) continue;
		if (/^\S/.test(line) && !/^-\s/.test(line)) break;
		const pattern = line.trim().match(/^-\s+["']?([^"']+)["']?$/)?.[1];
		if (pattern) patterns.push(pattern);
	}
	return patterns;
}

export function parseCliOptions(args) {
	const options = {
		all: false,
		tier: "unit",
		workspaces: [],
		excludeWorkspaces: [],
		workspaceConcurrency: undefined,
		lock: false,
		noLock: false,
		related: false,
	};
	for (let index = 0; index < args.length; index += 1) {
		const arg = args[index];
		if (arg === "--") continue;
		if (arg === "--all") {
			options.all = true;
			continue;
		}
		if (arg === "--lock") {
			options.lock = true;
			continue;
		}
		if (arg === "--no-lock") {
			options.noLock = true;
			continue;
		}
		if (arg === "--related") {
			options.related = true;
			continue;
		}
		if (arg === "--tier") {
			const value = args[index + 1];
			if (!value || value.startsWith("--"))
				throw new Error("--tier requires a value");
			options.tier = value;
			index += 1;
			continue;
		}
		if (arg === "--workspace" || arg === "--exclude-workspace") {
			const value = args[index + 1];
			if (!value || value.startsWith("--"))
				throw new Error(`${arg} requires a value`);
			const selectors = parseWorkspaceSelectorValue(value);
			if (selectors.length === 0) throw new Error(`${arg} requires a value`);
			if (arg === "--workspace") options.workspaces.push(...selectors);
			else options.excludeWorkspaces.push(...selectors);
			index += 1;
			continue;
		}
		if (
			arg === "--workspace-concurrency" ||
			arg.startsWith("--workspace-concurrency=")
		) {
			const inlineValue = arg.startsWith("--workspace-concurrency=")
				? arg.slice("--workspace-concurrency=".length)
				: undefined;
			const value = inlineValue ?? args[index + 1];
			if (!value || (!inlineValue && value.startsWith("--")))
				throw new Error("--workspace-concurrency requires a positive integer");
			options.workspaceConcurrency = parseWorkspaceConcurrency(value);
			if (inlineValue === undefined) index += 1;
			continue;
		}
		throw new Error(`Unknown option: ${arg}`);
	}
	if (options.lock && options.noLock) {
		throw new Error("--lock cannot be combined with --no-lock");
	}
	if (options.related && options.all) {
		throw new Error("--related cannot be combined with --all");
	}
	return options;
}

export function parseWorkspaceConcurrency(value) {
	if (!/^[1-9]\d*$/.test(String(value)))
		throw new Error("--workspace-concurrency requires a positive integer");
	const parsed = Number(value);
	if (!Number.isSafeInteger(parsed))
		throw new Error("--workspace-concurrency requires a positive integer");
	return parsed;
}

export function defaultWorkspaceConcurrency(
	availableParallelism = os.availableParallelism(),
) {
	const available = Number.isFinite(availableParallelism)
		? Math.floor(availableParallelism)
		: 1;
	return Math.max(1, Math.min(MAX_DEFAULT_WORKSPACE_CONCURRENCY, available));
}

export function parseWorkspaceSelectorValue(value) {
	return value
		.split(",")
		.map((part) => part.trim())
		.filter(Boolean);
}

export function expandWorkspacePatterns(root = ROOT, patterns) {
	const workspaces = [];
	const excluded = new Set();
	for (const pattern of patterns) {
		const normalizedPattern = normalizeRelPath(pattern);
		if (/^![^!*?{}\[\]]+$/.test(normalizedPattern)) {
			excluded.add(normalizedPattern.slice(1));
			continue;
		}
		if (
			normalizedPattern.startsWith("!") ||
			!normalizedPattern.endsWith("/*") ||
			normalizedPattern.slice(0, -2).includes("*")
		)
			throw new Error(`Unsupported workspace pattern: ${pattern}`);
		const base = normalizedPattern.slice(0, -2);
		const absBase = path.join(root, ...base.split("/"));
		if (!fs.existsSync(absBase)) continue;
		for (const entry of fs.readdirSync(absBase, { withFileTypes: true })) {
			if (!entry.isDirectory()) continue;
			const cwd = normalizeRelPath(path.join(base, entry.name));
			if (fs.existsSync(path.join(root, cwd, "package.json")))
				workspaces.push(cwd);
		}
	}
	return workspaces.filter((workspace) => !excluded.has(workspace)).sort();
}

export function isIgnoredFile(file) {
	const normalized = normalizeRelPath(file);
	if (
		NESTED_NON_WORKSPACES.some(
			(prefix) => normalized === prefix || normalized.startsWith(`${prefix}/`),
		)
	)
		return true;
	const parts = normalized.split("/");
	const directoryParts = parts.slice(0, -1);
	return (
		parts.some((part) => IGNORED_PARTS.has(part)) ||
		directoryParts.some((part) => /^generated$/i.test(part))
	);
}

export function discoverTestFiles(files) {
	return files
		.map(normalizeRelPath)
		.filter((file) => /\.(test|spec)\.[cm]?[jt]sx?$/.test(file))
		.filter((file) => !isIgnoredFile(file));
}

function escapeRegExp(value) {
	return value.replace(/[|\\{}()[\]^$+?.]/g, "\\$&");
}

export function globToRegExp(glob) {
	const normalized = normalizeRelPath(glob);
	let source = "";
	for (let index = 0; index < normalized.length; index += 1) {
		const char = normalized[index];
		if (char === "*" && normalized[index + 1] === "*") {
			if (normalized[index + 2] === "/") {
				source += "(?:.*/)?";
				index += 2;
			} else {
				source += ".*";
				index += 1;
			}
			continue;
		}
		if (char === "*") {
			source += "[^/]*";
			continue;
		}
		if (char === "{") {
			const end = normalized.indexOf("}", index);
			if (end > index) {
				const options = normalized
					.slice(index + 1, end)
					.split(",")
					.map((part) => escapeRegExp(part.trim()));
				source += `(?:${options.join("|")})`;
				index = end;
				continue;
			}
		}
		source += escapeRegExp(char);
	}
	return new RegExp(`^${source}$`);
}

export function matchesAny(file, patterns = []) {
	return patterns.some((pattern) =>
		globToRegExp(normalizeRelPath(pattern)).test(file),
	);
}

export function selectFilesForTier(workspace, tierConfig, allFiles) {
	const prefix = `${normalizeRelPath(workspace.cwd)}/`;
	const workspaceFiles = discoverTestFiles(allFiles).filter((file) =>
		file.startsWith(prefix),
	);
	return workspaceFiles.filter((file) => {
		const rel = file.slice(prefix.length);
		const include = tierConfig?.include?.length
			? matchesAny(rel, tierConfig.include)
			: true;
		const exclude = tierConfig?.exclude?.length
			? matchesAny(rel, tierConfig.exclude)
			: false;
		return include && !exclude;
	});
}

export function checkTestFiles(workspace, tier, tierConfig, allFiles) {
	if (workspace.status !== "required")
		return { status: "skipped", reason: workspace.reason };
	if (!isRunnableTier(tierConfig))
		return {
			status: "skipped",
			reason: tierConfig?.reason ?? "tier not required",
		};
	const selected = selectFilesForTier(workspace, tierConfig, allFiles);
	if (selected.length === 0)
		throw new Error(
			`No tests selected for runnable tier ${workspace.cwd} ${tier}`,
		);
	return { status: "ok", selected };
}

export function checkIncludeCoverage(workspace, tier, tierConfig, allFiles) {
	if (!isRunnableTier(tierConfig)) return;
	const prefix = `${normalizeRelPath(workspace.cwd)}/`;
	if (tierConfig.coverage === "allowlist") {
		const selected = selectFilesForTier(workspace, tierConfig, allFiles);
		for (const pattern of tierConfig.include ?? []) {
			if (
				!selected.some((file) =>
					matchesAny(file.slice(prefix.length), [pattern]),
				)
			) {
				throw new Error(
					`${workspace.cwd} ${tier} allowlist include matched no tests: ${pattern}`,
				);
			}
		}
		return;
	}
	const workspaceFiles = discoverTestFiles(allFiles).filter((file) =>
		file.startsWith(prefix),
	);
	const selected = new Set(selectFilesForTier(workspace, tierConfig, allFiles));
	for (const file of workspaceFiles) {
		const rel = file.slice(prefix.length);
		if (!selected.has(file) && !matchesAny(rel, tierConfig.exclude ?? [])) {
			throw new Error(
				`${file} is not covered by manifest include/exclude for ${workspace.cwd} ${tier}`,
			);
		}
	}
}

function isRunnableTier(config) {
	return config?.status === "required" || config?.status === "manual";
}

export function validateManifestCoverage(workspaceCwds, manifestWorkspaces) {
	const actual = new Set(workspaceCwds.map(normalizeRelPath));
	const declared = new Set(
		manifestWorkspaces.map((item) => normalizeRelPath(item.cwd)),
	);
	for (const cwd of actual) {
		if (!declared.has(cwd))
			throw new Error(`Manifest is missing pnpm workspace: ${cwd}`);
	}
	for (const cwd of declared) {
		if (!actual.has(cwd))
			throw new Error(`Manifest declares non-pnpm workspace: ${cwd}`);
	}
}

export function validateManifest(manifestWorkspaces) {
	for (const workspace of manifestWorkspaces) {
		if (!VALID_STATUSES.has(workspace.status))
			throw new Error(`${workspace.cwd} has invalid status`);
		if (workspace.status !== "required" && !workspace.reason)
			throw new Error(`${workspace.cwd} requires reason`);
		for (const [tier, config] of Object.entries(workspace.tiers ?? {})) {
			if (!VALID_STATUSES.has(config.status))
				throw new Error(`${workspace.cwd} ${tier} has invalid status`);
			if (
				config.coverage &&
				!VALID_COVERAGE_MODES.has(config.coverage)
			)
				throw new Error(`${workspace.cwd} ${tier} has invalid coverage mode`);
			if (
				isRunnableTier(config) &&
				config.coverage === "allowlist" &&
				!config.include?.length
			)
				throw new Error(
					`${workspace.cwd} ${tier} allowlist coverage requires include patterns`,
				);
			if (workspace.status !== "required" && isRunnableTier(config))
				throw new Error(
					`${workspace.cwd} ${tier} cannot be runnable when workspace status is ${workspace.status}`,
				);
			if (config.status !== "required" && !config.reason)
				throw new Error(`${workspace.cwd} ${tier} requires reason`);
			if (isRunnableTier(config) && !config.command)
				throw new Error(`${workspace.cwd} ${tier} requires command`);
			if (
				config.execution !== undefined &&
				!VALID_EXECUTION_MODES.has(config.execution)
			)
				throw new Error(
					`${workspace.cwd} ${tier} has invalid execution mode`,
				);
		}
	}
}

export function planRuns(manifestWorkspaces, options) {
	const tier = options.tier ?? "unit";
	const includeManual = options.explicit !== false;
	const runs = [];
	for (const workspace of manifestWorkspaces) {
		const tierConfig = workspace.tiers?.[tier];
		if (
			tierConfig?.status !== "required" &&
			!(includeManual && tierConfig?.status === "manual")
		)
			continue;
		if (
			workspace.cwd === "apps/desktop" &&
			tier === "unit" &&
			tierConfig.command?.type === "packageScript" &&
			tierConfig.command.script === "test"
		) {
			throw new Error("desktop unit cannot use package test script");
		}
		runs.push({ workspace, tier, tierConfig });
	}
	return runs;
}

function workspaceMatchesSelector(workspace, selector) {
	const normalizedSelector = normalizeRelPath(selector);
	return (
		workspace.name === selector ||
		normalizeRelPath(workspace.cwd) === normalizedSelector
	);
}

export function validateWorkspaceSelectors(
	manifestWorkspaces,
	selectors,
	flag,
) {
	for (const selector of selectors ?? []) {
		if (
			!manifestWorkspaces.some((workspace) =>
				workspaceMatchesSelector(workspace, selector),
			)
		) {
			throw new Error(`${flag} matched no workspace: ${selector}`);
		}
	}
}

export function filterRunsByWorkspace(runs, options = {}) {
	const workspaces = options.workspaces ?? [];
	const excludeWorkspaces = options.excludeWorkspaces ?? [];
	return runs.filter((run) => {
		const included =
			workspaces.length === 0 ||
			workspaces.some((selector) =>
				workspaceMatchesSelector(run.workspace, selector),
			);
		const excluded = excludeWorkspaces.some((selector) =>
			workspaceMatchesSelector(run.workspace, selector),
		);
		return included && !excluded;
	});
}

export function listConfiguredTiers(manifestWorkspaces) {
	return [
		...new Set(
			manifestWorkspaces.flatMap((workspace) =>
				Object.keys(workspace.tiers ?? {}),
			),
		),
	];
}

function describeTierStatus(manifestWorkspaces, tier) {
	const entries = manifestWorkspaces.flatMap((workspace) => {
		const tierConfig = workspace.tiers?.[tier];
		if (!tierConfig) return [];
		const existingScript = tierConfig.existingScript
			? ` existing script: pnpm --dir ${workspace.cwd} run ${tierConfig.existingScript}.`
			: "";
		return [
			`${workspace.cwd} ${tierConfig.status}.${existingScript} ${tierConfig.reason ?? ""}`.trim(),
		];
	});
	return entries.length ? entries.join(" ") : "Tier is not declared in manifest.";
}

function hasOnlyVitestTimeouts(output) {
	if (!/Test timed out in \d+ms\./.test(output)) return false;
	if (/^\.\.\. \d+ output characters omitted \.\.\.$/m.test(output)) return false;
	let awaitingError = false;
	let foundTimeout = false;
	for (const line of stripAnsi(output).split(/\r?\n/)) {
		if (/^\s*FAIL\s+/.test(line)) {
			awaitingError = true;
		} else if (awaitingError) {
			if (!/^Error: Test timed out in \d+ms\.$/.test(line)) return false;
			awaitingError = false;
			foundTimeout = true;
		} else if (/^(?:Caused by: |⎯+ Unhandled |\w*Error(?: \[\w+\])?:)/.test(line)) {
			return false;
		}
	}
	return foundTimeout && !awaitingError;
}

export function classifyFailure({ stage, exitCode, output }) {
	if (stage === "preflight") return "PREFLIGHT_FAILED";
	if (exitCode === 0) return null;
	if (/No test files found/i.test(output)) return "NO_TESTS_REQUIRED";
	if (/Failed Suites|Cannot find module|Error: Failed to load/i.test(output))
		return "TEST_COLLECT_FAILED";
	if (hasOnlyVitestTimeouts(output)) return "TEST_TIMEOUT";
	if (/FAIL|AssertionError|expected /i.test(output))
		return "TEST_ASSERTION_FAILED";
	if (/Test timed out/i.test(output)) return "TEST_TIMEOUT";
	return "COMMAND_FAILED";
}

function undersizedVitestShardArgs(commandSpec, selectedFiles) {
	if (commandSpec.type !== "packageBin" || commandSpec.bin !== "vitest")
		return [];
	const shardArg = (commandSpec.args ?? []).find((arg) =>
		arg.startsWith("--shard="),
	);
	const match = /^--shard=(\d+)\/(\d+)$/.exec(shardArg ?? "");
	if (!match) return [];
	const index = Number(match[1]);
	const count = Number(match[2]);
	if (
		!Number.isSafeInteger(index) ||
		!Number.isSafeInteger(count) ||
		index < 1 ||
		count < 1 ||
		index > count
	)
		return [];

	const fileCount = selectedFiles.length;
	if (fileCount < count) return ["--passWithNoTests"];
	const shardStart = Math.ceil(fileCount / count) * (index - 1);
	return shardStart >= fileCount ? ["--passWithNoTests"] : [];
}

function toWorkspaceRelativeFile(workspace, file) {
	const workspacePrefix = `${normalizeRelPath(workspace.cwd)}/`;
	const normalized = normalizeRelPath(file);
	if (!normalized.startsWith(workspacePrefix)) {
		throw new Error(
			`Selected test file is outside workspace ${workspace.cwd}: ${file}`,
		);
	}
	return normalized.slice(workspacePrefix.length);
}

function vitestRelatedArgs(commandSpec) {
	const rest = (commandSpec.args ?? []).filter((arg) => arg !== "run");
	return ["related", "--run", ...rest];
}

export function resolveVitestRetryCount({ tier, env = process.env } = {}) {
	if (tier !== "unit") return 0;
	const raw = env?.[VITEST_RETRY_ENV];
	if (raw !== undefined && raw !== null && String(raw).trim() !== "") {
		const normalized = String(raw).trim();
		if (!/^(?:0|[1-9]\d*)$/.test(normalized)) {
			throw new Error(`${VITEST_RETRY_ENV} must be a non-negative integer`);
		}
		const parsed = Number(normalized);
		if (!Number.isSafeInteger(parsed)) {
			throw new Error(`${VITEST_RETRY_ENV} must be a non-negative integer`);
		}
		return parsed;
	}
	return isVitestCiEnvironment(env) ? DEFAULT_CI_VITEST_UNIT_RETRY : 0;
}

export function vitestRetryArgs({
	root = ROOT,
	workspace,
	commandSpec,
	tier,
	env = process.env,
} = {}) {
	if (commandSpec?.type !== "packageBin" || commandSpec?.bin !== "vitest") {
		return [];
	}
	const retryCount = resolveVitestRetryCount({ tier, env });
	if (retryCount <= 0) return [];
	const existingArgs = commandSpec.args ?? [];
	const hasExplicitRetry = existingArgs.some(
		(arg) => arg === "--retry" || arg.startsWith("--retry="),
	);
	const args = hasExplicitRetry ? [] : [`--retry=${retryCount}`];
	const hasExplicitReporter = existingArgs.some(
		(arg) => arg === "--reporter" || arg.startsWith("--reporter="),
	);
	const desktopUsesConfigReporters =
		normalizeRelPath(workspace?.cwd ?? "") === "apps/desktop" &&
		Boolean(env?.[DESKTOP_FILE_TIMINGS_ENV]);
	if (!hasExplicitReporter && !desktopUsesConfigReporters) {
		args.push("--reporter=default");
		if (env?.GITHUB_ACTIONS === "true") args.push("--reporter=github-actions");
		args.push(`--reporter=${path.join(root, VITEST_FLAKY_REPORTER_REL_PATH)}`);
	}
	return args;
}

function resolveEffectiveVitestWorkers(configured, workerCap, execution) {
	if (configured > workerCap) return workerCap;
	if (
		execution === "exclusive" &&
		configured === DEFAULT_LOCAL_VITEST_MAX_WORKERS &&
		workerCap > configured
	) {
		return workerCap;
	}
	return configured;
}

export function applyVitestWorkerCapArgs(
	args,
	{ workerCap, execution = "normal" } = {},
) {
	if (!Number.isSafeInteger(workerCap) || workerCap < 1) return [...args];
	const updated = [...args];
	for (let index = 0; index < updated.length; index += 1) {
		const arg = updated[index];
		if (arg.startsWith("--maxWorkers=")) {
			const raw = arg.slice("--maxWorkers=".length);
			if (/^[1-9]\d*$/.test(raw)) {
				const configured = Number(raw);
				updated[index] =
					`--maxWorkers=${resolveEffectiveVitestWorkers(configured, workerCap, execution)}`;
			}
			continue;
		}
		if (arg === "--maxWorkers" && index + 1 < updated.length) {
			const raw = updated[index + 1];
			if (/^[1-9]\d*$/.test(raw)) {
				const configured = Number(raw);
				updated[index + 1] = String(
					resolveEffectiveVitestWorkers(configured, workerCap, execution),
				);
			}
			index += 1;
		}
	}
	return updated;
}

export function buildPnpmArgs(
	root,
	workspace,
	commandSpec,
	tierConfig = {},
	selectedFiles = [],
	relatedFiles,
	options = {},
) {
	const workspaceAbs = path.join(root, workspace.cwd);
	if (commandSpec.type === "packageScript")
		return ["--dir", workspaceAbs, "run", commandSpec.script];
	if (commandSpec.type === "packageBin") {
		const useRelated =
			commandSpec.bin === "vitest" && Array.isArray(relatedFiles);
		const selectedArgs = useRelated
			? relatedFiles.map((file) => toWorkspaceRelativeFile(workspace, file))
			: tierConfig.include?.length
				? selectedFiles.map((file) => toWorkspaceRelativeFile(workspace, file))
				: [];
		const rawBinArgs = useRelated
			? vitestRelatedArgs(commandSpec)
			: (commandSpec.args ?? []);
		const binArgs =
			commandSpec.bin === "vitest"
				? applyVitestWorkerCapArgs(rawBinArgs, {
						workerCap: options.workerCap,
						execution: options.execution ?? tierConfig.execution ?? "normal",
					})
				: rawBinArgs;
		const retryArgs = vitestRetryArgs({
			root,
			workspace,
			commandSpec,
			tier: options.tier,
			env: options.env,
		});
		const args = [
			"--dir",
			workspaceAbs,
			"exec",
			commandSpec.bin,
			...binArgs,
			...retryArgs,
			...(useRelated ? ["--passWithNoTests"] : undersizedVitestShardArgs(commandSpec, selectedFiles)),
			...selectedArgs,
		];
		for (const pattern of tierConfig.exclude ?? []) {
			args.push("--exclude", pattern);
		}
		return args;
	}
	throw new Error(`Unsupported command type: ${commandSpec.type}`);
}

export function buildPreflightArgs(root, workspace, preflight) {
	const workspaceAbs = path.join(root, workspace.cwd);
	if (preflight.type === "packageScript")
		return ["--dir", workspaceAbs, "run", preflight.script];
	throw new Error(`Unsupported preflight type: ${preflight.type}`);
}

function resolveVitestEntry(workspaceDir) {
	const manifest = require.resolve("vitest/package.json", { paths: [workspaceDir, ROOT] });
	const { bin } = require(manifest);
	return path.resolve(path.dirname(manifest), typeof bin === "string" ? bin : bin.vitest);
}

export function resolveTestInvocation(pnpmArgs, options = {}) {
	const platform = options.platform ?? process.platform;
	if (platform !== "win32" || pnpmArgs[2] !== "exec" || pnpmArgs[3] !== "vitest") {
		return resolvePnpmInvocation(pnpmArgs, options);
	}
	const execPath = options.execPath ?? process.execPath;
	const vitestEntry = options.vitestEntry ?? resolveVitestEntry(pnpmArgs[1]);
	const env = { ...(options.env ?? process.env) };
	const pathKeys = Object.keys(env).filter((key) => key.toLowerCase() === "path");
	const pathKey = pathKeys[0] ?? "Path";
	const existingPath = env[pathKey] ?? "";
	for (const key of pathKeys) delete env[key];
	env[pathKey] = [
		path.dirname(execPath),
		path.join(pnpmArgs[1], "node_modules", ".bin"),
		path.join(ROOT, "node_modules", ".bin"),
		existingPath,
	].join(";");
	return {
		command: execPath,
		args: [vitestEntry, ...pnpmArgs.slice(4)],
		shell: false,
		env,
	};
}

export function createOutputForwarder(stream) {
	let writable = Boolean(stream);
	let unexpectedError = null;
	const onError = (error) => {
		writable = false;
		if (error?.code !== "EPIPE") unexpectedError = error;
	};
	stream?.on?.("error", onError);
	return {
		write(chunk) {
			if (!writable) return;
			try {
				stream.write(chunk);
			} catch (error) {
				onError(error);
			}
		},
		finish() {
			stream?.off?.("error", onError);
			return unexpectedError;
		},
	};
}

export function resolveOutputStream(configured, fallback) {
	return configured === undefined ? fallback : configured;
}

export function createBoundedOutputBuffer(
	maxChars = DEFAULT_CAPTURED_OUTPUT_LIMIT,
) {
	const limit =
		Number.isFinite(maxChars) && maxChars > 0
			? Math.floor(maxChars)
			: DEFAULT_CAPTURED_OUTPUT_LIMIT;
	const headLimit = Math.floor(limit / 4);
	const tailLimit = limit - headLimit;
	let head = "";
	let tail = "";
	let totalChars = 0;
	return {
		append(value) {
			let text = String(value);
			totalChars += text.length;
			if (head.length < headLimit) {
				const headRemaining = headLimit - head.length;
				head += text.slice(0, headRemaining);
				text = text.slice(headRemaining);
			}
			if (text.length > 0) {
				const tailInput =
					text.length > tailLimit ? text.slice(-tailLimit) : text;
				tail = `${tail}${tailInput}`.slice(-tailLimit);
			}
		},
		toString() {
			if (totalChars <= limit) return `${head}${tail}`;
			const omitted = totalChars - head.length - tail.length;
			return (
				`${head}\n... ${omitted} output characters omitted ...\n${tail}`
			);
		},
	};
}

export function runCommand(command, args, options = {}) {
	return new Promise((resolve) => {
		const child = spawn(command, args, {
			cwd: options.cwd,
			env: options.env,
			shell: options.shell,
			windowsVerbatimArguments: options.windowsVerbatimArguments,
			windowsHide: true,
		});
		const output = createBoundedOutputBuffer(options.maxOutputChars);
		let settled = false;
		const stdout = createOutputForwarder(resolveOutputStream(options.stdout, process.stdout));
		const stderr = createOutputForwarder(resolveOutputStream(options.stderr, process.stderr));
		const finish = (result) => {
			if (settled) return;
			settled = true;
			const stdoutError = stdout.finish();
			const stderrError = stderr.finish();
			const forwardingError = stdoutError ?? stderrError;
			if (forwardingError) {
				output.append(
					`\nOutput forwarding failed: ${forwardingError.message ?? String(forwardingError)}`,
				);
				resolve({ exitCode: 1, output: output.toString() });
				return;
			}
			resolve({ ...result, output: output.toString() });
		};
		child.stdout?.on("data", (chunk) => {
			const text = chunk.toString();
			output.append(text);
			stdout.write(chunk);
		});
		child.stderr?.on("data", (chunk) => {
			const text = chunk.toString();
			output.append(text);
			stderr.write(chunk);
		});
		child.on("error", (error) => {
			output.append(error.message);
			finish({ exitCode: 1 });
		});
		child.on("close", (code) => {
			finish({ exitCode: code ?? 1 });
		});
	});
}

export async function mapWithConcurrency(items, concurrency, runItem) {
	const limit = parseWorkspaceConcurrency(concurrency);
	const results = new Array(items.length);
	let nextIndex = 0;
	const workers = Array.from(
		{ length: Math.min(limit, items.length) },
		async () => {
			while (true) {
				const index = nextIndex;
				nextIndex += 1;
				if (index >= items.length) return;
				results[index] = await runItem(items[index], index);
			}
		},
	);
	await Promise.all(workers);
	return results;
}

export async function runWithExclusiveBarriers(
	runs,
	concurrency,
	runItem,
) {
	const results = [];
	let normalSegment = [];
	const flushNormalSegment = async () => {
		if (normalSegment.length === 0) return;
		const activeWorkspaces = Math.min(
			parseWorkspaceConcurrency(concurrency),
			normalSegment.length,
		);
		results.push(
			...(await mapWithConcurrency(normalSegment, concurrency, (run, index) =>
				runItem(run, { execution: "normal", activeWorkspaces, index }),
			)),
		);
		normalSegment = [];
	};
	for (const run of runs) {
		if (run.tierConfig.execution !== "exclusive") {
			normalSegment.push(run);
			continue;
		}
		await flushNormalSegment();
		results.push(
			await runItem(run, { execution: "exclusive", activeWorkspaces: 1, index: 0 }),
		);
	}
	await flushNormalSegment();
	return results;
}

function formatElapsed(durationMs) {
	if (durationMs < 1_000) return `${durationMs}ms`;
	return `${(durationMs / 1_000).toFixed(1)}s`;
}

export function createWorkspaceRunReporter({
	stdout = process.stdout,
	now = Date.now,
} = {}) {
	const startedAt = new Map();
	return {
		onRunStart(run) {
			const key = `${run.workspace.cwd}\0${run.tier}`;
			startedAt.set(key, now());
			stdout.write(`START ${run.workspace.cwd} ${run.tier}\n`);
		},
		onCommandComplete({ run, stage, commandResult }) {
			if (commandResult.exitCode === 0) {
				const flakyLines = extractFlakyRetriedLines(commandResult.output);
				if (flakyLines.length === 0) return;
				stdout.write(
					`\n[${run.workspace.cwd} ${run.tier} ${stage} flaky-retried (${flakyLines.length})]\n${flakyLines.join("\n")}\n`,
				);
				return;
			}
			if (!commandResult.output) return;
			const output = commandResult.output.endsWith("\n")
				? commandResult.output
				: `${commandResult.output}\n`;
			stdout.write(
				`\n[${run.workspace.cwd} ${run.tier} ${stage}]\n${output}`,
			);
		},
		onRunComplete(run, result) {
			const key = `${run.workspace.cwd}\0${run.tier}`;
			const started = startedAt.get(key);
			const fallbackDurationMs =
				started === undefined ? 0 : Math.max(0, now() - started);
			const durationMs = Number.isFinite(result.durationMs)
				? Math.max(0, result.durationMs)
				: fallbackDurationMs;
			startedAt.delete(key);
			const status = result.exitCode === 0 ? "PASS" : `FAIL ${result.failure}`;
			stdout.write(
				`${status} ${run.workspace.cwd} ${run.tier} (${formatElapsed(durationMs)})\n`,
			);
		},
	};
}

export function readAllFiles(root) {
	const files = [];
	function visit(absDir) {
		let entries;
		try {
			entries = fs.readdirSync(absDir, { withFileTypes: true });
		} catch (error) {
			if (error && (error.code === "EPERM" || error.code === "EACCES" || error.code === "ENOENT")) {
				return;
			}
			throw error;
		}
		for (const entry of entries) {
			const abs = path.join(absDir, entry.name);
			const rel = normalizeRelPath(path.relative(root, abs));
			if (isIgnoredFile(rel)) continue;
			if (entry.isDirectory()) {
				visit(abs);
				continue;
			}
			if (entry.isFile()) files.push(rel);
		}
	}
	visit(root);
	return files;
}

export async function runPlannedTests({
	root = ROOT,
	manifest,
	tier = "unit",
	all = false,
	workspaces = [],
	excludeWorkspaces = [],
	workspaceCwds,
	allFiles,
	runCommandImpl = runCommand,
	workspaceConcurrency,
	relatedFilesByWorkspace,
	reporter,
	env = process.env,
	availableParallelism = os.availableParallelism(),
	totalMemBytes = os.totalmem(),
	now = Date.now,
}) {
	const manifestWorkspaces = manifest.workspaces;
	const actualWorkspaceCwds =
		workspaceCwds ??
		expandWorkspacePatterns(
			root,
			parseWorkspacePatterns(
				fs.readFileSync(path.join(root, "pnpm-workspace.yaml"), "utf8"),
			),
		);
	validateManifest(manifestWorkspaces);
	validateManifestCoverage(actualWorkspaceCwds, manifestWorkspaces);
	validateWorkspaceSelectors(manifestWorkspaces, workspaces, "--workspace");
	validateWorkspaceSelectors(
		manifestWorkspaces,
		excludeWorkspaces,
		"--exclude-workspace",
	);
	const discoveredFiles = allFiles ?? discoverTestFiles(readAllFiles(root));
	const tiers = all ? listConfiguredTiers(manifestWorkspaces) : [tier];
	const results = [];
	const concurrency =
		workspaceConcurrency ?? defaultWorkspaceConcurrency(availableParallelism);
	const totalWorkerBudget = resolveLocalVitestWorkerBudget({
		env,
		availableParallelism,
		totalMemBytes,
	});
	for (const currentTier of tiers) {
		const runs = filterRunsByWorkspace(
			planRuns(manifestWorkspaces, {
				tier: currentTier,
				explicit: !all,
			}),
			{ workspaces, excludeWorkspaces },
		);
		if (!all && runs.length === 0) {
			throw new Error(
				`No runnable test runs configured for tier ${currentTier}. ${describeTierStatus(manifestWorkspaces, currentTier)}`,
			);
		}
		const tierResults = await runWithExclusiveBarriers(
			runs,
			concurrency,
			async (run, schedule) => {
			const startedAt = now();
			reporter?.onRunStart?.(run);
			const fileCheck = checkTestFiles(
				run.workspace,
				currentTier,
				run.tierConfig,
				discoveredFiles,
			);
			checkIncludeCoverage(
				run.workspace,
				currentTier,
				run.tierConfig,
				discoveredFiles,
			);
			const cwd = path.join(root, run.workspace.cwd);
			for (const preflight of run.tierConfig.preflight ?? []) {
				const pnpmArgs = buildPreflightArgs(root, run.workspace, preflight);
				const invocation = resolvePnpmInvocation(pnpmArgs);
				const commandResult = await runCommandImpl(
					invocation.command,
					invocation.args,
					{
						cwd,
						env: createChildTestEnv(invocation.env, env),
						shell: invocation.shell,
						windowsVerbatimArguments: invocation.windowsVerbatimArguments,
						stdout: reporter ? null : undefined,
						stderr: reporter ? null : undefined,
					},
				);
				reporter?.onCommandComplete?.({
					run,
					stage: "preflight",
					commandResult,
				});
				if (commandResult.exitCode !== 0) {
					const result = {
						workspace: run.workspace.cwd,
						tier: currentTier,
						stage: "preflight",
						command: invocation.command,
						args: invocation.args,
						exitCode: commandResult.exitCode,
						output: commandResult.output,
						failure: classifyFailure({
							stage: "preflight",
							exitCode: commandResult.exitCode,
							output: commandResult.output,
						}),
						durationMs: Math.max(0, now() - startedAt),
					};
					reporter?.onRunComplete?.(run, result);
					return result;
				}
			}
			const execution = schedule?.execution ?? run.tierConfig.execution ?? "normal";
			const activeWorkspaces = schedule?.activeWorkspaces ?? 1;
			const workerCap = resolveWorkspaceVitestWorkerCap({
				totalBudget: totalWorkerBudget,
				activeWorkspaces,
				execution,
			});
			const relatedFiles =
				relatedFilesByWorkspace?.[normalizeRelPath(run.workspace.cwd)];
			const pnpmArgs = buildPnpmArgs(
				root,
				run.workspace,
				run.tierConfig.command,
				run.tierConfig,
				fileCheck.selected,
				Array.isArray(relatedFiles) ? relatedFiles : undefined,
				{ tier: currentTier, env, workerCap, execution },
			);
			const testEnv = createChildTestEnv(undefined, env, {
				vitestMaxWorkers: workerCap,
			});
			if (pnpmArgs[2] === "exec" && pnpmArgs[3] === "vitest" && !isVitestCiEnvironment(testEnv)
				&& !pnpmArgs.some(arg => arg === "-c" || arg === "--config" || arg.startsWith("--config="))
				&& fs.existsSync(path.join(root, "scripts/shared/vitest-work-budget.mjs"))
				&& !fs.readdirSync(cwd).some(file => /^(?:vitest|vite)\.config\.[cm]?[jt]s$/.test(file))) {
				pnpmArgs.push("--config", path.join(root, "scripts/shared/vitest-work-budget.mjs"));
			}
			const invocation = resolveTestInvocation(pnpmArgs, { env: testEnv });
			const commandResult = await runCommandImpl(
				invocation.command,
				invocation.args,
				{
					cwd,
					env: createChildTestEnv(invocation.env, testEnv),
					shell: invocation.shell,
					windowsVerbatimArguments: invocation.windowsVerbatimArguments,
					stdout: reporter ? null : undefined,
					stderr: reporter ? null : undefined,
				},
			);
			reporter?.onCommandComplete?.({
				run,
				stage: "test",
				commandResult,
			});
			const flakyRetried = extractFlakyRetriedLines(commandResult.output);
			const result = {
				workspace: run.workspace.cwd,
				tier: currentTier,
				stage: "test",
				command: invocation.command,
				args: invocation.args,
				exitCode: commandResult.exitCode,
				output: commandResult.output,
				...(flakyRetried.length > 0 ? { flakyRetried } : {}),
				failure: classifyFailure({
					stage: "test",
					exitCode: commandResult.exitCode,
					output: commandResult.output,
				}),
				durationMs: Math.max(0, now() - startedAt),
			};
			reporter?.onRunComplete?.(run, result);
			return result;
			},
		);
		results.push(...tierResults.filter(Boolean));
	}
	return results;
}

export function printSummary(results, manifest) {
	console.log("\nTest workspace summary\n");
	for (const result of results) {
		const status = result.exitCode === 0 ? "PASS" : `FAIL ${result.failure}`;
		const workspaceCwd = result.workspace?.cwd ?? result.workspace;
		const elapsed =
			Number.isFinite(result.durationMs)
				? ` (${formatElapsed(result.durationMs)})`
				: "";
		console.log(`${status} ${workspaceCwd} ${result.tier}${elapsed}`);
		if (result.command)
			console.log(`  command: ${[result.command, ...(result.args ?? [])].join(" ")}`);
		for (const flakyLine of result.flakyRetried ?? []) {
			console.log(`  ${flakyLine}`);
		}
	}
	for (const workspace of manifest.workspaces) {
		if (workspace.status !== "required")
			console.log(`SKIP ${workspace.cwd} ${workspace.status}: ${workspace.reason}`);
		for (const [tier, tierConfig] of Object.entries(workspace.tiers ?? {})) {
			if (tierConfig.status === "deferred")
				console.log(`DEFER ${workspace.cwd} ${tier}: ${tierConfig.reason}`);
		}
	}
}

export function createRepoGitRunner(root = ROOT) {
	return (args) =>
		execFileSync("git", args, {
			cwd: root,
			encoding: "utf8",
			stdio: ["ignore", "pipe", "pipe"],
		});
}

export function createChildTestEnv(
	extraEnv,
	baseEnv = process.env,
	{ vitestMaxWorkers } = {},
) {
	const env = { ...baseEnv, ...extraEnv };
	for (const key of Object.keys(env)) {
		if (key.toUpperCase() === TEST_GATE_LOCK_ENV) delete env[key];
	}
	if (Number.isSafeInteger(vitestMaxWorkers) && vitestMaxWorkers >= 1) {
		for (const key of Object.keys(env)) {
			if (key.toUpperCase() === VITEST_MAX_WORKERS_ENV) delete env[key];
		}
		env[VITEST_MAX_WORKERS_ENV] = String(vitestMaxWorkers);
	}
	return env;
}

export async function runRootTestRunner({
	root = ROOT,
	runCommandImpl = runCommand,
	now = Date.now,
} = {}) {
	console.log("START test:runner");
	const startedAt = now();
	const invocation = resolvePnpmInvocation(["run", "test:runner"]);
	const commandResult = await runCommandImpl(
		invocation.command,
		invocation.args,
		{
			cwd: root,
			env: createChildTestEnv(invocation.env),
			shell: invocation.shell,
			windowsVerbatimArguments: invocation.windowsVerbatimArguments,
		},
	);
	const status = commandResult.exitCode === 0 ? "PASS" : "FAIL";
	console.log(
		`${status} test:runner (${formatElapsed(Math.max(0, now() - startedAt))})`,
	);
	return commandResult;
}

function intersectRelatedRuns(runs, requested, manifestWorkspaces) {
	if (requested.length === 0) return runs;
	return runs.filter((run) => {
		const workspace = manifestWorkspaces.find(
			(item) => normalizeRelPath(item.cwd) === normalizeRelPath(run.cwd),
		);
		return (
			workspace &&
			requested.some((selector) => workspaceMatchesSelector(workspace, selector))
		);
	});
}

export function selectionNeedsElectron(
	manifestWorkspaces,
	{ workspaces = [], excludeWorkspaces = [] } = {},
) {
	const desktop = manifestWorkspaces.filter(
		(workspace) => normalizeRelPath(workspace.cwd) === "apps/desktop",
	);
	return (
		filterRunsByWorkspace(
			desktop.map((workspace) => ({ workspace })),
			{ workspaces, excludeWorkspaces },
		).length > 0
	);
}

export const AGENT_ENV_TEST_POLLUTANTS = Object.freeze([
	"NODE_ENV",
	"NODE_DEBUG",
	"CLAUDE_CODE_IDE_SKIP_AUTO_INSTALL",
	"CINDY_INPUT_HANDOFF_ROUTE",
]);

export function stripAgentEnvPollutants(env = process.env) {
	const removed = AGENT_ENV_TEST_POLLUTANTS.filter((name) => env[name] !== undefined);
	for (const name of removed) delete env[name];
	return removed;
}

export function findDependencyInstallIssues(
	root = ROOT,
	env = process.env,
	{ needsElectron = true } = {},
) {
	if (!fs.existsSync(path.join(root, "node_modules", ".modules.yaml"))) {
		return ["依赖尚未安装：请先在当前 checkout 运行 pnpm install"];
	}
	if (!needsElectron || electronBinaryCheckSkipReason(env)) return [];
	if (!fs.existsSync(path.join(root, "node_modules", "electron", "package.json"))) {
		return ["依赖安装不完整（缺少 node_modules/electron）：请在当前 checkout 运行 pnpm install"];
	}
	const electronIssue = findElectronBinaryIssue(root);
	if (!electronIssue) return [];
	return [
		`Electron 安装不完整（${electronIssue.reason}: ${path.relative(root, electronIssue.missingPath)}）：` +
			"请运行 pnpm install，或 node scripts/ensure-deps.mjs --electron-binary 单独补装",
	];
}

async function main() {
	const options = parseCliOptions(process.argv.slice(2));
	const strippedEnv = stripAgentEnvPollutants();
	if (strippedEnv.length > 0) console.log(`ENV ignored for tests: ${strippedEnv.join(", ")}`);
	const {
		all,
		tier,
		excludeWorkspaces,
		workspaceConcurrency,
		lock: useLock,
		noLock,
		related,
	} = options;
	let workspaces = options.workspaces;
	let relatedFilesByWorkspace;
	let relatedPlan;

	if (related) {
		const manifest = (await import("./test-workspaces.config.mjs")).default;
		relatedPlan = createRelatedUnitPlan({
			root: ROOT,
			manifest,
			runGit: createRepoGitRunner(ROOT),
		});
		console.log(`RELATED ${relatedPlan.mode}: ${relatedPlan.reason}`);
		if (relatedPlan.mode === "skip") return;
		if (relatedPlan.mode === "related") {
			const selectedRuns = intersectRelatedRuns(
				relatedPlan.runs,
				workspaces,
				manifest.workspaces,
			);
			workspaces = selectedRuns.map((run) => run.cwd);
			relatedFilesByWorkspace = Object.fromEntries(
				selectedRuns.map((run) => [run.cwd, run.relatedFiles]),
			);
		}
	}

	const willRunWorkspaces =
		!related ||
		relatedPlan?.mode === "full" ||
		workspaces.length > 0;
	const willRunTestRunner =
		related &&
		(relatedPlan?.mode === "full" || relatedPlan?.runTestRunner);
	if (related && !willRunWorkspaces && !willRunTestRunner) return;
	if (willRunWorkspaces) {
		const manifest = (await import("./test-workspaces.config.mjs")).default;
		const installIssues = findDependencyInstallIssues(ROOT, process.env, {
			needsElectron: selectionNeedsElectron(manifest.workspaces, {
				workspaces,
				excludeWorkspaces,
			}),
		});
		if (installIssues.length > 0) {
			for (const issue of installIssues) console.error(`DEPENDENCY_SETUP_INCOMPLETE ${issue}`);
			process.exitCode = 1;
			return;
		}
	}

	const lock = shouldUseTestGateLock({ all, tier, lock: useLock, noLock })
		? await acquireTestGateLock({
				repoRoot: ROOT,
				owner: {
					pid: process.pid,
					tier: all ? "all" : tier,
					cwd: ROOT,
					startedAt: new Date().toISOString(),
				},
			})
		: null;
	try {
		if (willRunTestRunner) {
			const runnerResult = await runRootTestRunner();
			if (runnerResult.exitCode !== 0) {
				process.exitCode = 1;
				return;
			}
		}
		if (!willRunWorkspaces) return;

		const manifest = (await import("./test-workspaces.config.mjs")).default;
		const results = await runPlannedTests({
			root: ROOT,
			manifest,
			tier,
			all,
			workspaces,
			excludeWorkspaces,
			workspaceConcurrency,
			relatedFilesByWorkspace,
			reporter: createWorkspaceRunReporter(),
		});
		printSummary(results, manifest);
		if (results.some((result) => result.exitCode !== 0)) process.exitCode = 1;
	} finally {
		await lock?.release();
	}
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
	for (const stream of [process.stdout, process.stderr]) {
		stream.on("error", (error) => {
			if (error?.code !== "EPIPE") throw error;
		});
	}
	main().catch((error) => {
		console.error(error);
		process.exitCode = error?.exitCode ?? 1;
	});
}
