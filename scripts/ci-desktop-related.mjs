#!/usr/bin/env node
import fs from "node:fs";
import { createRequire } from "node:module";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { assignByDuration, medianWeight } from "./shared/duration-shards.mjs";
import { analyzeStaticFileReads, mayReadRepoFiles } from "./shared/static-file-reads.mjs";
import manifest from "./test-workspaces.config.mjs";
import {
	buildPnpmArgs,
	createChildTestEnv,
	createWorkspaceRunReporter,
	findDependencyInstallIssues,
	globToRegExp,
	matchesAny,
	normalizeRelPath,
	printSummary,
	readAllFiles,
	resolveTestInvocation,
	runCommand,
	runPlannedTests,
	selectFilesForTier,
	stripAgentEnvPollutants,
} from "./test-workspaces.mjs";

const ROOT = path.resolve(fileURLToPath(new URL("..", import.meta.url)));
const DESKTOP_CWD = "apps/desktop";
const DESKTOP_FILE_TIMINGS_REL = "apps/desktop/src/test/vitest/fileTimings.json";
const TEST_HYGIENE_BASELINE_REL = "scripts/test-hygiene-baseline.json";

export const MAX_SCOPED_DESKTOP_CHANGED_FILES = 30;
export const MAX_SCOPED_DESKTOP_TESTS = 1800;
export const MAX_TARGETED_DESKTOP_TESTS = 50;
export const MAX_SHARD_CMD_CHARS = 24_000;

export const DESKTOP_VITEST_UNIT_INCLUDE = Object.freeze([
	"src/main/__tests__/**/*.test.ts",
	"src/main/**/__tests__/**/*.test.ts",
	"src/renderer/**/*.test.ts",
	"src/renderer/**/*.test.tsx",
	"src/preload/__tests__/**/*.test.ts",
	"src/shared/__tests__/**/*.test.ts",
	"scripts/**/*.test.mjs",
]);

const CODE_EXTENSIONS = [
	".ts",
	".tsx",
	".mts",
	".cts",
	".js",
	".jsx",
	".mjs",
	".cjs",
];
const SCOPED_SOURCE_EXT_RE = /\.(?:[cm]?[jt]s|[jt]sx)$/;
const VITEST_REGEX_SPECIAL_RE = /[\[\]()+$^*?{}]/;
const TEST_SUPPORT_RE =
	/\.test\.(?:tsx?|mjs)$|\/__tests__\/|^apps\/desktop\/src\/test\/|^apps\/desktop\/scripts\//;
const DYNAMIC_READ_SCOPE_RE = /^(?:|apps|apps\/desktop|apps\/desktop\/(?:src|scripts)(?:\/.*)?)$/;
const LOCALES_DIR_RE = /^apps\/desktop\/src\/renderer\/i18n\/locales(?:\/|$)/;
const requireDesktop = createRequire(new URL("../apps/desktop/package.json", import.meta.url));
const INDEX_CANDIDATES = CODE_EXTENSIONS.map((ext) => `/index${ext}`);

const UNSAFE_SCOPED_DESKTOP_PREFIXES = [
	"apps/desktop/src/main/localDb/",
	"apps/desktop/src/renderer/i18n/locales/",
	"apps/desktop/src/test/",
	"apps/desktop/src/preload/",
	"apps/desktop/src/shared/",
	"apps/desktop/src/capture-renderer/",
];
const UNSAFE_SCOPED_DESKTOP_EXACT = new Set([
	"apps/desktop/src/main/index.ts",
	"apps/desktop/src/renderer/index.tsx",
	"apps/desktop/src/renderer/main.tsx",
	"apps/desktop/src/renderer/App.tsx",
]);

const DESKTOP_ALIASES = [
	{
		exact: "@cindy/ext-apps/react",
		target: "apps/desktop/src/main/mcp-apps/viewStateSdkReact.js",
	},
	{
		exact: "@cindy/ext-apps",
		target: "apps/desktop/src/main/mcp-apps/viewStateSdk.js",
	},
	{
		prefix: "@/",
		targetPrefix: "apps/desktop/src/renderer/",
	},
];

export function getDesktopWorkspace(workspaces = manifest.workspaces) {
	const desktop = workspaces.find(
		(workspace) => normalizeRelPath(workspace.cwd) === DESKTOP_CWD,
	);
	if (!desktop) throw new Error("Manifest is missing apps/desktop workspace");
	return desktop;
}

export function isDesktopUnitTestPath(file, desktopWorkspace = getDesktopWorkspace()) {
	const normalized = normalizeRelPath(file);
	const prefix = `${DESKTOP_CWD}/`;
	if (!normalized.startsWith(prefix)) return false;
	if (VITEST_REGEX_SPECIAL_RE.test(normalized)) return false;
	const rel = normalized.slice(prefix.length);
	if (!matchesAny(rel, DESKTOP_VITEST_UNIT_INCLUDE)) return false;
	const exclude = desktopWorkspace.tiers?.unit?.exclude ?? [];
	return !matchesAny(rel, exclude);
}

export function isSafeDesktopScopedSourceFile(file) {
	const normalized = normalizeRelPath(file);
	if (
		!normalized.startsWith("apps/desktop/src/main/") &&
		!normalized.startsWith("apps/desktop/src/renderer/")
	) {
		return false;
	}
	if (normalized.endsWith(".d.ts")) return false;
	if (!SCOPED_SOURCE_EXT_RE.test(normalized)) return false;
	if (UNSAFE_SCOPED_DESKTOP_EXACT.has(normalized)) return false;
	if (UNSAFE_SCOPED_DESKTOP_PREFIXES.some((prefix) => normalized.startsWith(prefix))) {
		return false;
	}
	return true;
}

export function parseShardSpec(value) {
	if (value == null || String(value).trim() === "") return null;
	const match = /^(\d+)\/(\d+)$/.exec(String(value).trim());
	if (!match) throw new Error(`XDT_UNIT_TEST_SHARD must use <index>/<count>, got: ${value}`);
	const index = Number(match[1]);
	const count = Number(match[2]);
	if (
		!Number.isSafeInteger(index) ||
		!Number.isSafeInteger(count) ||
		index < 1 ||
		count < 1 ||
		index > count
	) {
		throw new Error(`XDT_UNIT_TEST_SHARD must satisfy 1 <= index <= count, got: ${value}`);
	}
	return { index, count };
}

function stripQueryAndHash(specifier) {
	return specifier.replace(/[?#].*$/, "");
}

export function extractImportSpecifiers(source) {
	const specifiers = new Set();
	const globs = new Set();

	const patterns = [
		/(?:^|[^\w$])(?:from\s+|(?:import|export)\s+)(['"])([^'"\r\n]+)\1/gm,
		/(?:^|[^\w$])(?:import|require)\s*\(\s*(['"])([^'"\r\n]+)\1\s*\)/gm,
		/\bvi\.(?:mock|doMock|unmock|importActual|importMock)\s*(?:<[^>()]*>)?\s*\(\s*(['"])([^'"\r\n]+)\1/gm,
		/\bnew\s+URL\s*\(\s*(['"])([^'"\r\n]+)\1\s*,\s*import\.meta\.url\s*\)/gm,
	];

	for (const pattern of patterns) {
		for (const match of source.matchAll(pattern)) {
			const spec = stripQueryAndHash(match[2].trim());
			if (spec) specifiers.add(spec);
		}
	}

	const globPattern = /\bimport\.meta\.glob\s*(?:<[^>()]*>)?\s*\(\s*(\[[\s\S]*?\]|['"][^'"\r\n]+['"])/gm;
	for (const match of source.matchAll(globPattern)) {
		const raw = match[1];
		for (const literal of raw.matchAll(/(['"])([^'"\r\n]+)\1/g)) {
			const spec = stripQueryAndHash(literal[2].trim());
			if (spec && !spec.startsWith("!")) globs.add(spec);
		}
	}

	return { specifiers: [...specifiers], globs: [...globs] };
}

function resolveCandidateInKnown(basePath, knownFiles) {
	const normalized = path.posix.normalize(basePath);
	if (knownFiles.has(normalized)) return normalized;

	const stripped = normalized.replace(/\.(?:[cm]?js|jsx)$/, "");
	if (stripped !== normalized) {
		for (const ext of CODE_EXTENSIONS) {
			const candidate = `${stripped}${ext}`;
			if (knownFiles.has(candidate)) return candidate;
		}
		if (knownFiles.has(`${stripped}.d.ts`)) return `${stripped}.d.ts`;
	}

	for (const ext of CODE_EXTENSIONS) {
		const candidate = `${normalized}${ext}`;
		if (knownFiles.has(candidate)) return candidate;
	}
	if (knownFiles.has(`${normalized}.json`)) return `${normalized}.json`;
	if (knownFiles.has(`${normalized}.d.ts`)) return `${normalized}.d.ts`;

	for (const suffix of INDEX_CANDIDATES) {
		const candidate = `${normalized}${suffix}`;
		if (knownFiles.has(candidate)) return candidate;
	}
	return null;
}

export function resolveDesktopSpecifier(importerRel, specifier, knownFiles) {
	for (const alias of DESKTOP_ALIASES) {
		if (alias.exact && specifier === alias.exact) {
			return resolveCandidateInKnown(alias.target, knownFiles);
		}
		if (alias.prefix && specifier.startsWith(alias.prefix)) {
			const mapped = `${alias.targetPrefix}${specifier.slice(alias.prefix.length)}`;
			return resolveCandidateInKnown(mapped, knownFiles);
		}
	}
	if (specifier.startsWith("./") || specifier.startsWith("../")) {
		const joined = path.posix.join(path.posix.dirname(importerRel), specifier);
		return resolveCandidateInKnown(joined, knownFiles);
	}
	return null;
}

function collectScopedSourceDirectories(files) {
	const directories = new Set();
	for (const file of files) {
		if (!isSafeDesktopScopedSourceFile(file)) continue;
		let directory = file;
		while (directory) {
			directory = directory.includes("/") ? directory.slice(0, directory.lastIndexOf("/")) : "";
			if (directories.has(directory)) break;
			directories.add(directory);
		}
	}
	return directories;
}

export function buildDesktopReverseImportGraph(options) {
	return buildDesktopDependencyGraph({ ...options, includeTextReads: false }).reverseGraph;
}

export function buildDesktopDependencyGraph({
	root = ROOT,
	files,
	readFile = (absPath) => fs.readFileSync(absPath, "utf8"),
	includeTextReads = true,
}) {
	const normalizedFiles = files.map(normalizeRelPath);
	const knownFiles = new Set(normalizedFiles);
	const scannableFiles = normalizedFiles.filter(
		(file) =>
			(file.startsWith("apps/desktop/src/") ||
				file.startsWith("apps/desktop/scripts/")) &&
			SCOPED_SOURCE_EXT_RE.test(file),
	);

	/** @type {Map<string, Set<string>>} */
	const reverseGraph = new Map();
	/** @type {Map<string, Set<string>>} */
	const textReaders = new Map();
	const unresolvedReaders = new Set();
	const scopedSourceDirectories = collectScopedSourceDirectories(normalizedFiles);
	const addEdge = (target, importer, graph = reverseGraph) => {
		if (!target || target === importer) return;
		let set = graph.get(target);
		if (!set) {
			set = new Set();
			graph.set(target, set);
		}
		set.add(importer);
	};

	for (const importer of scannableFiles) {
		let source;
		try {
			source = readFile(path.join(root, ...importer.split("/")));
		} catch {
			continue;
		}
		const { specifiers, globs } = extractImportSpecifiers(source);
		for (const spec of specifiers) {
			const target = resolveDesktopSpecifier(importer, spec, knownFiles);
			if (target) addEdge(target, importer);
		}
		for (const globSpec of globs) {
			if (!globSpec.startsWith("./") && !globSpec.startsWith("../") && !globSpec.startsWith("@/")) {
				continue;
			}
			const fullPattern = globSpec.startsWith("@/")
				? `apps/desktop/src/renderer/${globSpec.slice(2)}`
				: path.posix.normalize(path.posix.join(path.posix.dirname(importer), globSpec));
			const re = globToRegExp(fullPattern);
			for (const candidate of normalizedFiles) {
				if (re.test(candidate)) addEdge(candidate, importer);
			}
		}
		if (!includeTextReads || !TEST_SUPPORT_RE.test(importer) || !mayReadRepoFiles(source)) continue;
		const ts = requireDesktop("typescript");
		let reads;
		try {
			reads = analyzeStaticFileReads({ ts, file: importer, source, cwd: DESKTOP_CWD });
		} catch (error) {
			const reason = `${error.name}: ${error.message}`.replace(/\s+/g, " ").slice(0, 200);
			console.warn(`DESKTOP_CI cannot analyze file reads in ${importer} (${reason}); always selecting it`);
			unresolvedReaders.add(importer);
			continue;
		}
		for (const file of reads.files) {
			if (knownFiles.has(file)) addEdge(file, importer, textReaders);
		}
		if (
			reads.unresolved ||
			reads.listedDirectories.some((directory) => scopedSourceDirectories.has(directory)) ||
			reads.dynamicDirectories.some(
				(directory) => DYNAMIC_READ_SCOPE_RE.test(directory) && !LOCALES_DIR_RE.test(directory),
			)
		) {
			unresolvedReaders.add(importer);
		}
	}
	return { reverseGraph, textReaders, unresolvedReaders };
}

function collectReverseClosure(seedFiles, reverseGraph) {
	const visited = new Set(seedFiles);
	const queue = [...seedFiles];
	while (queue.length > 0) {
		const current = queue.pop();
		const importers = reverseGraph.get(current);
		if (!importers) continue;
		for (const importer of importers) {
			if (visited.has(importer)) continue;
			visited.add(importer);
			queue.push(importer);
		}
	}
	return visited;
}

export function loadDesktopFileTimings(root = ROOT) {
	try {
		const raw = fs.readFileSync(path.join(root, ...DESKTOP_FILE_TIMINGS_REL.split("/")), "utf8");
		const parsed = JSON.parse(raw);
		if (parsed && typeof parsed.files === "object" && parsed.files !== null) {
			return new Map(Object.entries(parsed.files));
		}
	} catch {
	}
	return new Map();
}

export function loadBaselineSourceReadUnitTests(root = ROOT, unitTestSet) {
	try {
		const raw = fs.readFileSync(path.join(root, ...TEST_HYGIENE_BASELINE_REL.split("/")), "utf8");
		const parsed = JSON.parse(raw);
		const files = parsed?.files;
		if (!files || typeof files !== "object") return null;
		const result = [];
		for (const [file, counts] of Object.entries(files)) {
			const normalized = normalizeRelPath(file);
			if (counts?.sourceReads > 0 && unitTestSet.has(normalized)) {
				result.push(normalized);
			}
		}
		return result.sort();
	} catch {
		return null;
	}
}

export function selectDesktopShardFiles(selectedFiles, shardCount, timings = new Map()) {
	const prefix = `${DESKTOP_CWD}/`;
	const fallback = medianWeight(timings.values());
	const items = selectedFiles.map((file) => {
		const normalized = normalizeRelPath(file);
		const rel = normalized.startsWith(prefix) ? normalized.slice(prefix.length) : normalized;
		return {
			file: normalized,
			key: rel,
			weight: timings.get(rel) ?? fallback,
		};
	});
	return assignByDuration(items, shardCount).map((bin) =>
		bin.map((item) => item.file).sort(),
	);
}

function estimateDesktopCommandChars(files, desktopWorkspace) {
	const exclude = desktopWorkspace.tiers?.unit?.exclude ?? [];
	let total = 1500;
	for (const pattern of exclude) total += 11 + pattern.length;
	for (const file of files) {
		const rel = file.startsWith(`${DESKTOP_CWD}/`)
			? file.slice(DESKTOP_CWD.length + 1)
			: file;
		total += rel.length + 1;
	}
	return total;
}

export function planScopedDesktopUnitFiles({
	root = ROOT,
	changedFiles,
	desktopWorkspace = getDesktopWorkspace(),
	allFiles,
	shardCount = 1,
	timings,
	baselineSourceReadTests,
	readFile,
	maxChangedFiles = MAX_SCOPED_DESKTOP_CHANGED_FILES,
	maxScopedTests = MAX_SCOPED_DESKTOP_TESTS,
	maxShardCmdChars = MAX_SHARD_CMD_CHARS,
}) {
	const normalizedChanged = [...new Set((changedFiles ?? []).map(normalizeRelPath))].sort();
	if (normalizedChanged.length === 0) {
		return { mode: "full", reason: "no changed Desktop files provided" };
	}
	if (normalizedChanged.length > maxChangedFiles) {
		return {
			mode: "full",
			reason: `${normalizedChanged.length} changed Desktop files exceeds limit (${maxChangedFiles})`,
		};
	}

	const desktopFiles = allFiles
		? allFiles.map(normalizeRelPath)
		: readAllFiles(path.join(root, DESKTOP_CWD)).map((file) => `${DESKTOP_CWD}/${file}`);
	const knownSet = new Set(desktopFiles);
	const unitTests = selectFilesForTier(
		desktopWorkspace,
		desktopWorkspace.tiers.unit,
		desktopFiles,
	).filter((file) => isDesktopUnitTestPath(file, desktopWorkspace));
	const unitTestSet = new Set(unitTests);

	let hasNonTestSource = false;
	for (const file of normalizedChanged) {
		if (!knownSet.has(file)) {
			return { mode: "full", reason: `deleted or missing Desktop file: ${file}` };
		}
		if (unitTestSet.has(file)) continue;
		if (!isSafeDesktopScopedSourceFile(file)) {
			return { mode: "full", reason: `wide or non-JS/TS Desktop file: ${file}` };
		}
		hasNonTestSource = true;
	}

	const { reverseGraph, textReaders, unresolvedReaders } = buildDesktopDependencyGraph({
		root,
		files: desktopFiles,
		readFile,
	});
	const closure = collectReverseClosure(normalizedChanged, reverseGraph);

	for (const node of closure) {
		if (node.startsWith("apps/desktop/src/test/")) {
			return {
				mode: "full",
				reason: `reverse-import closure reached shared test harness: ${node}`,
			};
		}
	}

	const impacted = new Set();
	const impactedReaders = new Set();
	for (const node of closure) {
		if (unitTestSet.has(node)) impacted.add(node);
	}
	for (const reader of new Set(normalizedChanged.flatMap((file) => [...(textReaders.get(file) ?? [])]))) {
		const readerTests = [...collectReverseClosure([reader], reverseGraph)].filter((file) => unitTestSet.has(file));
		if (readerTests.length === 0 && reader.startsWith("apps/desktop/src/test/")) {
			return {
				mode: "full",
				reason: `shared test harness reads a changed file: ${reader}`,
			};
		}
		for (const file of readerTests) impactedReaders.add(file);
	}

	if (hasNonTestSource) {
		const sourceReadTests =
			baselineSourceReadTests !== undefined
				? baselineSourceReadTests
				: loadBaselineSourceReadUnitTests(root, unitTestSet);
		if (!Array.isArray(sourceReadTests)) {
			return {
				mode: "full",
				reason: "test-hygiene baseline unreadable; falling back to full Desktop suite",
			};
		}
		for (const file of sourceReadTests) impacted.add(file);
		for (const file of collectReverseClosure(unresolvedReaders, reverseGraph)) {
			if (unitTestSet.has(file)) impactedReaders.add(file);
		}
	}

	const selectedFiles = [...new Set([...impacted, ...impactedReaders])].sort();
	if (selectedFiles.some((file) => VITEST_REGEX_SPECIAL_RE.test(file))) {
		return {
			mode: "full",
			reason: "impacted test path contains Vitest filter metacharacters",
		};
	}
	if (selectedFiles.length > maxScopedTests) {
		return {
			mode: "full",
			reason: `${selectedFiles.length} impacted Desktop tests exceeds scoped limit (${maxScopedTests})`,
		};
	}

	const resolvedTimings = timings ?? loadDesktopFileTimings(root);
	const shardBins = selectDesktopShardFiles(selectedFiles, shardCount, resolvedTimings);
	const binsWithoutReaders = selectDesktopShardFiles([...impacted].sort(), shardCount, resolvedTimings);
	for (let index = 0; index < shardCount; index += 1) {
		const cmdChars = Math.max(
			estimateDesktopCommandChars(shardBins[index], desktopWorkspace),
			estimateDesktopCommandChars(binsWithoutReaders[index], desktopWorkspace),
		);
		if (cmdChars > maxShardCmdChars) {
			return {
				mode: "full",
				reason: `shard ${index + 1}/${shardCount} command length (${cmdChars}) exceeds budget (${maxShardCmdChars})`,
			};
		}
	}

	return {
		mode: "scoped",
		reason: `${selectedFiles.length} impacted Desktop unit tests from ${normalizedChanged.length} changed file(s)`,
		selectedFiles,
		shardBins,
	};
}

export function planTargetedDesktopUnitFiles({
	root = ROOT,
	changedFiles,
	desktopWorkspace = getDesktopWorkspace(),
	allFiles,
	readFile,
	maxTargetedTests = MAX_TARGETED_DESKTOP_TESTS,
	maxShardCmdChars = MAX_SHARD_CMD_CHARS,
}) {
	const normalizedChanged = [...new Set((changedFiles ?? []).map(normalizeRelPath))].sort();
	if (normalizedChanged.length === 0) {
		return { mode: "full", reason: "no targeted Desktop test files provided" };
	}

	const desktopFiles = allFiles
		? allFiles.map(normalizeRelPath)
		: readAllFiles(path.join(root, DESKTOP_CWD)).map((file) => `${DESKTOP_CWD}/${file}`);
	const knownSet = new Set(desktopFiles);
	const unitTests = selectFilesForTier(
		desktopWorkspace,
		desktopWorkspace.tiers.unit,
		desktopFiles,
	).filter((file) => isDesktopUnitTestPath(file, desktopWorkspace));
	const unitTestSet = new Set(unitTests);

	for (const file of normalizedChanged) {
		if (!knownSet.has(file) || !unitTestSet.has(file)) {
			return { mode: "full", reason: `not an existing Desktop unit test: ${file}` };
		}
	}

	const reverseGraph = buildDesktopReverseImportGraph({
		root,
		files: desktopFiles,
		readFile,
	});
	const closure = collectReverseClosure(normalizedChanged, reverseGraph);
	const selectedFiles = [...closure].filter((file) => unitTestSet.has(file)).sort();

	if (selectedFiles.length === 0 || selectedFiles.length > maxTargetedTests) {
		return {
			mode: "full",
			reason: `targeted closure size (${selectedFiles.length}) outside limit (${maxTargetedTests})`,
		};
	}
	if (selectedFiles.some((file) => VITEST_REGEX_SPECIAL_RE.test(file))) {
		return {
			mode: "full",
			reason: "targeted test path contains Vitest filter metacharacters",
		};
	}
	const cmdChars = estimateDesktopCommandChars(selectedFiles, desktopWorkspace);
	if (cmdChars > maxShardCmdChars) {
		return {
			mode: "full",
			reason: `targeted command length (${cmdChars}) exceeds budget (${maxShardCmdChars})`,
		};
	}

	return {
		mode: "targeted",
		reason: `${selectedFiles.length} targeted Desktop unit test(s)`,
		selectedFiles,
	};
}

export function buildExplicitDesktopVitestArgs({
	root = ROOT,
	desktopWorkspace = getDesktopWorkspace(),
	selectedFiles,
	env = process.env,
}) {
	const unitTier = desktopWorkspace.tiers.unit;
	const commandWithoutShard = {
		...unitTier.command,
		args: (unitTier.command.args ?? []).filter((arg) => !arg.startsWith("--shard=")),
	};
	const explicitTierConfig = {
		...unitTier,
		include: ["__explicit__"],
	};
	return buildPnpmArgs(
		root,
		desktopWorkspace,
		commandWithoutShard,
		explicitTierConfig,
		selectedFiles,
		undefined,
		{ tier: "unit", env },
	);
}

async function runFullDesktopUnitTests(env) {
	const results = await runPlannedTests({
		root: ROOT,
		manifest,
		tier: "unit",
		workspaces: ["desktop"],
		reporter: createWorkspaceRunReporter(),
		env,
	});
	printSummary(results, manifest);
	if (results.some((result) => result.exitCode !== 0)) process.exitCode = 1;
}

async function runExplicitDesktopTests(selectedFiles, label, env) {
	const desktopWorkspace = getDesktopWorkspace();
	const pnpmArgs = buildExplicitDesktopVitestArgs({
		root: ROOT,
		desktopWorkspace,
		selectedFiles,
		env,
	});
	const invocation = resolveTestInvocation(pnpmArgs, { env });
	const cwd = path.join(ROOT, desktopWorkspace.cwd);
	console.log(`START ${DESKTOP_CWD} unit (${label}: ${selectedFiles.length} files)`);
	const startedAt = Date.now();
	const result = await runCommand(invocation.command, invocation.args, {
		cwd,
		env: createChildTestEnv(invocation.env, env),
		shell: invocation.shell,
		windowsVerbatimArguments: invocation.windowsVerbatimArguments,
	});
	const elapsed = ((Date.now() - startedAt) / 1000).toFixed(1);
	if (result.exitCode !== 0) {
		console.error(`FAIL ${DESKTOP_CWD} unit (${label}, ${elapsed}s)`);
		process.exitCode = result.exitCode || 1;
		return;
	}
	console.log(`PASS ${DESKTOP_CWD} unit (${label}, ${elapsed}s)`);
}

function parseModeArg(argv) {
	for (let index = 0; index < argv.length; index += 1) {
		const arg = argv[index];
		if (arg.startsWith("--mode=")) return arg.slice("--mode=".length);
		if (arg === "--mode" && argv[index + 1]) return argv[index + 1];
	}
	return process.env.XDT_CI_DESKTOP_UNIT_MODE || "full";
}

function parseFilesFromEnv(raw) {
	if (!raw || !raw.trim()) return [];
	const parsed = JSON.parse(raw);
	if (!Array.isArray(parsed) || !parsed.every((item) => typeof item === "string")) {
		throw new Error("XDT_CI_DESKTOP_FILES_JSON must be a JSON string array");
	}
	return parsed;
}

async function main() {
	const strippedEnv = stripAgentEnvPollutants();
	if (strippedEnv.length > 0) {
		console.log(`ENV ignored for tests: ${strippedEnv.join(", ")}`);
	}
	const installIssues = findDependencyInstallIssues(ROOT, process.env, {
		needsElectron: true,
	});
	if (installIssues.length > 0) {
		for (const issue of installIssues) {
			console.error(`DEPENDENCY_SETUP_INCOMPLETE ${issue}`);
		}
		process.exitCode = 1;
		return;
	}

	const mode = parseModeArg(process.argv.slice(2));
	const shard = parseShardSpec(process.env.XDT_UNIT_TEST_SHARD);

	if (mode === "full") {
		console.log("DESKTOP_CI mode=full");
		await runFullDesktopUnitTests(process.env);
		return;
	}

	let changedFiles;
	try {
		changedFiles = parseFilesFromEnv(process.env.XDT_CI_DESKTOP_FILES_JSON);
	} catch (error) {
		console.warn(`DESKTOP_CI invalid XDT_CI_DESKTOP_FILES_JSON (${error.message}); falling back to full`);
		await runFullDesktopUnitTests(process.env);
		return;
	}

	if (mode === "targeted") {
		const plan = planTargetedDesktopUnitFiles({ root: ROOT, changedFiles });
		console.log(`DESKTOP_CI mode=${plan.mode}: ${plan.reason}`);
		if (plan.mode !== "targeted") {
			await runFullDesktopUnitTests(process.env);
			return;
		}
		await runExplicitDesktopTests(plan.selectedFiles, "targeted", process.env);
		return;
	}

	if (mode === "scoped") {
		const shardCount = shard?.count ?? 1;
		const shardIndex = shard?.index ?? 1;
		const plan = planScopedDesktopUnitFiles({
			root: ROOT,
			changedFiles,
			shardCount,
		});
		console.log(`DESKTOP_CI mode=${plan.mode}: ${plan.reason}`);
		if (plan.mode !== "scoped") {
			await runFullDesktopUnitTests(process.env);
			return;
		}
		const slice = plan.shardBins[shardIndex - 1] ?? [];
		const label = shard ? `scoped shard ${shardIndex}/${shardCount}` : "scoped";
		if (slice.length === 0) {
			console.log(`SKIP ${DESKTOP_CWD} unit (${label}: 0 impacted tests in this shard)`);
			return;
		}
		await runExplicitDesktopTests(slice, label, process.env);
		return;
	}

	console.warn(`DESKTOP_CI unknown mode "${mode}"; falling back to full`);
	await runFullDesktopUnitTests(process.env);
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
	main().catch((error) => {
		console.error(error);
		process.exitCode = error?.exitCode ?? 1;
	});
}
