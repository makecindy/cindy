#!/usr/bin/env node
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import {
	getDesktopWorkspace,
	isDesktopUnitTestPath,
	isSafeDesktopScopedSourceFile,
	MAX_SCOPED_DESKTOP_CHANGED_FILES,
} from "./ci-desktop-related.mjs";
import {
	buildDependentMap,
	collectTransitiveDependents,
	isTestFile,
	normalizeRelPath,
	readWorkspacePackages,
	workspaceForFile,
} from "./test-related.mjs";
import manifest from "./test-workspaces.config.mjs";
import { matchesAny } from "./test-workspaces.mjs";

const ROOT = path.resolve(fileURLToPath(new URL("..", import.meta.url)));
const COMPARE_API_FILE_CAP = 300;
const SHA40 = /^[a-f0-9]{40}$/i;
const MAX_TARGETED_DESKTOP_CHANGED_FILES = 25;

// Cross-app reference allowlists (each direction is enforced against the real
// repository by scripts/__tests__/dev-docs-contract.test.mjs so newly added
// cross-app imports/reads fail CI unless registered here).
export const CROSS_APP_MOBILE_TO_DESKTOP_PATTERNS = Object.freeze([
	"apps/mobile/src/plugins/**",
	"apps/mobile/src/device-link/**",
	"apps/mobile/src/session/coldStartProjection.ts",
	"apps/mobile/src/session/mobileColdStartCache.ts",
	"apps/mobile/src/session/backgroundCacheFlushRegistry.ts",
	"apps/mobile/src/session/sessionRightStatus.ts",
	"apps/mobile/src/session/utf8ByteLength.ts",
	"apps/mobile/src/i18n/locales/**",
	"apps/mobile/src/settings/appIconPreviews.generated.ts",
	"apps/mobile/src/utils/gzipBase64*",
	"apps/mobile/app/sessions/[sessionId].tsx",
	"apps/mobile/plugins/usage-widgets/**",
	"apps/mobile/assets/app-icons/**",
	"apps/mobile/assets/icon.png",
	"apps/mobile/assets/bot-presets/cindy.png",
]);

export const CROSS_APP_DESKTOP_TO_MOBILE_PATTERNS = Object.freeze([
	"apps/desktop/src/renderer/i18n/locales/**",
	"apps/desktop/src/main/device-link/**",
	"apps/desktop/src/main/pathResolver.ts",
	"apps/desktop/src/main/localDb/ipc/sessions.ts",
	"apps/desktop/src/main/maker-host/model-visibility-mirror*",
	"apps/desktop/src/main/mcp-apps/history.ts",
	"apps/desktop/src/main/uiText.ts",
	"apps/desktop/src/shared/cloudSettingsErrors.ts",
	"apps/desktop/src/shared/dataOwnerPush.ts",
	"apps/desktop/src/shared/ipc-errors.ts",
	"apps/desktop/src/shared/pluginAuthor.ts",
	"apps/desktop/src/shared/pluginContributionContract.ts",
	"apps/desktop/src/shared/pluginContributions.ts",
	"apps/desktop/src/shared/writableDirectoryGrantError.ts",
	"apps/desktop/src/renderer/voice-input/startCue*",
	"apps/desktop/src/renderer/components/sidebar/VendorIcon.tsx",
	"apps/desktop/src/renderer/assets/login/**",
	"apps/desktop/src/renderer/assets/bot-presets/**",
	"apps/desktop/resources/legacy-teammate-avatars/**",
	"apps/desktop/resources/mac-permission-locales.json",
	"apps/desktop/native/menubar/**",
	"apps/desktop/native/agent-island/**",
	"apps/desktop/src/renderer/vendor/drawio/**",
]);

// Mobile paths loaded directly (or transitively at runtime) by apps/host tests.
export const CROSS_APP_MOBILE_TO_HOST_PATTERNS = Object.freeze([
	"apps/mobile/tsconfig.json",
	"apps/mobile/src/device-link/historyViewCapability.ts",
	"apps/mobile/src/device-link/piSubagentControl.ts",
	"apps/mobile/src/device-link/remoteRetry.ts",
	"apps/mobile/src/session/cancelledCreationDraft.ts",
	"apps/mobile/src/session/durableOutbox.ts",
	"apps/mobile/src/session/durableOutboxDelivery.ts",
	"apps/mobile/src/session/outboxHistoryConfirmation.ts",
	"apps/mobile/src/session/newSessionWorktree.ts",
	"apps/mobile/src/session/sessionLinks.ts",
	"apps/mobile/src/session/messageMarkdown.ts",
	"apps/mobile/src/session/markdownRegexSearch.ts",
	"apps/mobile/src/session/chatPathCandidate.ts",
	"apps/mobile/src/session/attachmentIntrinsicSizeCache.ts",
	"apps/mobile/src/auth/authOwnerGeneration.ts",
	"apps/mobile/src/chat/chatServerClient.ts",
	"apps/mobile/src/chat/chatServerMediaCache.ts",
	"apps/mobile/src/i18n/locale.ts",
]);

// Renderer paths referenced directly by apps/host or transitively through
// apps/desktop/src/main/** (enforced by dev-docs-contract.test.mjs).
export const CROSS_APP_DESKTOP_RENDERER_TO_HOST_PATTERNS = Object.freeze([
	"apps/desktop/src/renderer/contexts/dataOwnerGeneration.ts",
	"apps/desktop/src/renderer/vite-env.d.ts",
	"apps/desktop/src/renderer/lib/ccAgent.types.ts",
	"apps/desktop/src/renderer/lib/memorySettingsStore.ts",
	"apps/desktop/src/renderer/lib/userPreferences.types.ts",
	"apps/desktop/src/renderer/features/cc-agent/lib/modelWindowConfirmation.ts",
	"apps/desktop/src/renderer/state/workerCreationPrefs.ts",
	"apps/desktop/src/renderer/vendor/tapdb/**",
	"apps/desktop/src/renderer/i18n/locales/**",
	"apps/desktop/src/renderer/i18n/crossLocaleStrings.generated.json",
	"apps/desktop/src/renderer/assets/login/wordmark.png",
	"apps/desktop/src/renderer/assets/splash/**",
]);

// Host paths read/imported directly by Mobile tests.
export const CROSS_APP_HOST_TO_MOBILE_PATTERNS = Object.freeze([
	"apps/host/src/test-support/**",
]);

// Desktop paths imported directly or transitively by apps/remote-daemon.
export const CROSS_APP_DESKTOP_TO_REMOTE_DAEMON_PATTERNS = Object.freeze([
	"apps/desktop/src/main/remote-desktop/**",
	"apps/desktop/native/remote-desktop/**",
	"apps/desktop/src/main/logger.ts",
	"apps/desktop/src/main/bounded-log-writer.ts",
	"apps/desktop/src/main/cc-debug-raw-tailer.ts",
	"apps/desktop/src/shared/logRetention.ts",
	"apps/desktop/src/shared/mainLogRecordFormat.ts",
	"apps/desktop/src/shared/remoteDesktop*.ts",
	"apps/desktop/tsconfig.json",
]);

// Reverse Desktop -> package/workspace test data & source dependencies.
export const CROSS_APP_DESKTOP_TO_PACKAGE_RULES = Object.freeze([
	{
		workspace: "apps/remote-daemon",
		patterns: CROSS_APP_DESKTOP_TO_REMOTE_DAEMON_PATTERNS,
	},
	{
		workspace: "packages/cindy-tools",
		patterns: Object.freeze([
			"apps/desktop/resources/system-skills/cindy-plugin-creator/references/examples/forge-simulation/**",
		]),
	},
	{
		workspace: "packages/lizi-im",
		patterns: Object.freeze([
			"apps/desktop/src/renderer/i18n/locales/**",
			"apps/desktop/package.json",
		]),
	},
	{
		workspace: "packages/design-tokens",
		patterns: Object.freeze([
			"apps/desktop/src/shared/windowBackdrop.ts",
			"apps/desktop/src/shared/generated/appearance-tokens.ts",
			"apps/desktop/src/renderer/styles/generated/**",
			"apps/desktop/src/renderer/themes/colors.ts",
			"apps/desktop/src/renderer/themes/builtin/**",
			"apps/desktop/src/renderer/themes/__tests__/fixtures/desktop-color-defaults.json",
			"apps/desktop/tailwind.config.ts",
		]),
	},
]);

// Business/app paths directly loaded by root scripts/__tests__/* suites.
// Changes here trigger full Linux + Windows test:runner coverage.
export const CROSS_APP_BUSINESS_TO_RUNNER_PATTERNS = Object.freeze([
	"apps/desktop/scripts/**",
	"apps/desktop/package.json",
	"apps/desktop/src/main/bootstrap-electron.ts",
	"apps/desktop/src/shared/pluginPageManual.mjs",
	"apps/mobile/eas.json",
	"apps/host/scripts/host-regression-durations.tsv",
	"apps/host/scripts/test-regressions.ts",
	"apps/host/src/main.ts",
	"apps/host/src/server.mjs",
	"packages/lizi-mcps/src/browser/result-cache.ts",
]);

const FULL_CI_ROOT_FILES = new Set([
	".github/workflows/ci.yml",
	".gitattributes",
	".npmrc",
	".nvmrc",
	".node-version",
	"package.json",
	"pnpm-lock.yaml",
	"pnpm-workspace.yaml",
	"tsconfig.json",
]);

const FULL_CI_PREFIXES = [
	"scripts/",
	"patches/",
	"config/",
	"i18n/",
	"tools/",
	"apps/web/",
];

const DEVICE_LINK_SMOKE_PACKAGES = new Set([
	"packages/device-link",
	"packages/device-link-protocol",
	"packages/device-link-relay",
	"packages/device-link-sharing",
	"packages/maker-shared",
]);

export function fullCiChanges() {
	return {
		client: true,
		host: true,
		desktop_unit_mode: "full",
		desktop_files_json: "[]",
		desktop_main_typecheck: true,
		desktop_renderer_typecheck: true,
		desktop_companion_db: true,
		mobile_unit: true,
		mobile_typecheck: true,
		packages_unit: true,
		packages_workspaces: "",
		pi_manager_integration: true,
		verify_guards: true,
		guard_workspaces: "",
		runner_full: true,
		verify_deep_history: true,
		built_in_skills: true,
		db_validate: true,
		device_link_smoke: true,
		git_integration: true,
		windows_git_checks: true,
		database_maybe: true,
		windows_runner_checks: true,
	};
}

export function docsOnlyCiChanges() {
	return {
		client: false,
		host: false,
		desktop_unit_mode: "none",
		desktop_files_json: "[]",
		desktop_main_typecheck: false,
		desktop_renderer_typecheck: false,
		desktop_companion_db: false,
		mobile_unit: false,
		mobile_typecheck: false,
		packages_unit: false,
		packages_workspaces: "",
		pi_manager_integration: false,
		verify_guards: false,
		guard_workspaces: "",
		runner_full: false,
		verify_deep_history: false,
		built_in_skills: false,
		db_validate: false,
		device_link_smoke: false,
		git_integration: false,
		windows_git_checks: false,
		database_maybe: false,
		windows_runner_checks: false,
	};
}

function isStaticOnlyPath(file) {
	return (
		file.startsWith("apps/docs/") ||
		/^docs\/.+\.md$/.test(file) ||
		/^(?:README|CONTRIBUTING|CHANGELOG)(?:\.[^/]+)?\.md$/.test(file) ||
		/^(?:AGENTS|CONTRIBUTORS|REVIEW|SECURITY)\.md$/.test(file) ||
		(file !== ".github/workflows/ci.yml" &&
			/^\.github\/workflows\/[^/]+\.ya?ml$/.test(file))
	);
}

function isFullCiTriggerPath(file) {
	if (FULL_CI_ROOT_FILES.has(file)) return true;
	if (/^vitest\.config\.[cm]?[jt]s$/.test(file)) return true;
	if (/^apps\/[^/]+-bin\//.test(file)) return true;
	return FULL_CI_PREFIXES.some((prefix) => file.startsWith(prefix));
}

function isPackageUnitTestOnly(file, workspace, deletedOrRenamedSet) {
	if (deletedOrRenamedSet.has(file)) return false;
	if (!isTestFile(file)) return false;
	const unitTier = workspace?.tiers?.unit;
	if (!unitTier || unitTier.status !== "required") return false;
	const prefix = `${normalizeRelPath(workspace.cwd)}/`;
	if (!file.startsWith(prefix)) return false;
	const rel = file.slice(prefix.length);
	if (unitTier.include?.length && !matchesAny(rel, unitTier.include)) return false;
	if (unitTier.exclude?.length && matchesAny(rel, unitTier.exclude)) return false;
	return true;
}

function isHostOnlyTestPath(file, deletedOrRenamedSet) {
	if (deletedOrRenamedSet.has(file)) return false;
	return (
		file.startsWith("apps/host/") &&
		(/\.(?:test|spec)\.[cm]?[jt]sx?$/.test(file) ||
			/\.e2e\.[cm]?[jt]sx?$/.test(file) ||
			/\.integration\.[cm]?[jt]sx?$/.test(file))
	);
}

let cachedWorkspaceGraph = null;
function loadDefaultWorkspaceGraph(root = ROOT) {
	if (root === ROOT && cachedWorkspaceGraph) return cachedWorkspaceGraph;
	const workspaces = manifest.workspaces;
	const packageJsonByCwd = readWorkspacePackages(root, workspaces);
	const graph = {
		workspaces,
		packageJsonByCwd,
		dependentMap: buildDependentMap(workspaces, packageJsonByCwd),
	};
	if (root === ROOT) cachedWorkspaceGraph = graph;
	return graph;
}

export function classifyCiChanges(files, options = {}) {
	const normalizedFiles = (files ?? []).map(normalizeRelPath);
	const runtimeFiles = normalizedFiles.filter((file) => !isStaticOnlyPath(file));
	if (runtimeFiles.length === 0) return docsOnlyCiChanges();

	// Control characters or newlines in paths cannot be safely encoded or reasoned about.
	if (runtimeFiles.some((file) => /[\r\n\0]/.test(file))) {
		return fullCiChanges();
	}

	const root = options.root ?? ROOT;
	const graph =
		options.workspaces && options.packageJsonByCwd
			? {
					workspaces: options.workspaces,
					packageJsonByCwd: options.packageJsonByCwd,
					dependentMap: buildDependentMap(
						options.workspaces,
						options.packageJsonByCwd,
					),
				}
			: loadDefaultWorkspaceGraph(root);

	const { workspaces, packageJsonByCwd, dependentMap } = graph;
	// Fail safe to full CI if workspace package manifests are missing (e.g. incomplete sparse checkout).
	if (
		!packageJsonByCwd["apps/desktop"] ||
		!packageJsonByCwd["apps/mobile"] ||
		!packageJsonByCwd["apps/host"]
	) {
		return fullCiChanges();
	}

	const desktopWorkspace = getDesktopWorkspace(workspaces);
	const workspaceCwds = workspaces.map((workspace) =>
		normalizeRelPath(workspace.cwd),
	);
	const workspaceByCwd = new Map(
		workspaces.map((workspace) => [normalizeRelPath(workspace.cwd), workspace]),
	);
	const allPackageUnitCwds = workspaces
		.filter(
			(workspace) =>
				normalizeRelPath(workspace.cwd) !== "apps/desktop" &&
				normalizeRelPath(workspace.cwd) !== "apps/mobile" &&
				workspace.tiers?.unit?.status === "required",
		)
		.map((workspace) => normalizeRelPath(workspace.cwd))
		.sort();
	const allGuardCwds = workspaces
		.filter((workspace) => workspace.tiers?.guard?.status === "required")
		.map((workspace) => normalizeRelPath(workspace.cwd))
		.sort();

	const deletedOrRenamedSet = new Set(
		(options.deletedOrRenamedFiles ?? []).map(normalizeRelPath),
	);

	let desktopFull = false;
	const desktopChangedFiles = [];
	let desktopNonUnitTestTouched = false;
	let desktopMainTypecheck = false;
	let desktopRendererTypecheck = false;
	let desktopCompanionDb = false;

	let mobileUnit = false;
	let mobileTypecheck = false;
	let host = false;

	const packageWorkspacesNeeded = new Set();
	const guardWorkspacesNeeded = new Set();
	let piManagerIntegration = false;
	let builtInSkills = false;
	let dbValidate = false;
	let databaseMaybe = false;
	let deviceLinkSmoke = false;
	let gitIntegration = false;
	let windowsGitChecks = false;
	let runnerFull = false;

	const requireDesktopFull = ({ includeDatabaseMaybe = false } = {}) => {
		desktopFull = true;
		desktopMainTypecheck = true;
		desktopRendererTypecheck = true;
		desktopCompanionDb = true;
		guardWorkspacesNeeded.add("apps/desktop");
		gitIntegration = true;
		windowsGitChecks = true;
		if (includeDatabaseMaybe) databaseMaybe = true;
	};

	const requireMobileFull = () => {
		mobileUnit = true;
		mobileTypecheck = true;
		guardWorkspacesNeeded.add("apps/mobile");
	};

	for (const file of runtimeFiles) {
		if (isFullCiTriggerPath(file)) {
			return fullCiChanges();
		}
		if (matchesAny(file, CROSS_APP_BUSINESS_TO_RUNNER_PATTERNS)) {
			runnerFull = true;
		}

		// 1. Mobile changes
		if (file.startsWith("apps/mobile/")) {
			requireMobileFull();
			if (
				file.startsWith("apps/mobile/src/device-link/") ||
				file === "apps/mobile/scripts/device-link-reconnect-smoke.mjs" ||
				file === "apps/mobile/package.json"
			) {
				deviceLinkSmoke = true;
			}
			if (matchesAny(file, CROSS_APP_MOBILE_TO_DESKTOP_PATTERNS)) {
				requireDesktopFull();
			}
			if (matchesAny(file, CROSS_APP_MOBILE_TO_HOST_PATTERNS)) {
				host = true;
			}
			continue;
		}

		// 2. Desktop changes
		if (file.startsWith("apps/desktop/")) {
			desktopChangedFiles.push(file);
			const isPureUnitTest =
				!deletedOrRenamedSet.has(file) &&
				isDesktopUnitTestPath(file, desktopWorkspace);

			if (isPureUnitTest) {
				if (file.startsWith("apps/desktop/src/renderer/")) {
					desktopRendererTypecheck = true;
				} else if (
					file.startsWith("apps/desktop/src/main/") ||
					file.startsWith("apps/desktop/src/preload/") ||
					file.startsWith("apps/desktop/src/shared/")
				) {
					desktopMainTypecheck = true;
				}
				continue;
			}

			desktopNonUnitTestTouched = true;
			desktopMainTypecheck = true;
			desktopRendererTypecheck = true;
			desktopCompanionDb = true;
			guardWorkspacesNeeded.add("apps/desktop");
			databaseMaybe = true;

			if (
				file.startsWith("apps/desktop/resources/system-skills/") ||
				file === "apps/desktop/src/main/maker-host/built-in-skills.ts"
			) {
				builtInSkills = true;
			}
			if (
				file.startsWith("apps/desktop/drizzle/") ||
				file === "apps/desktop/drizzle.config.ts" ||
				file.startsWith("apps/desktop/src/main/localDb/") ||
				file === "apps/desktop/scripts/validate-migrations.mjs" ||
				file === "apps/desktop/scripts/lib/migration-freeze.mjs" ||
				file === "apps/desktop/package.json"
			) {
				dbValidate = true;
			}
			if (
				file.startsWith("apps/desktop/src/main/device-link/") ||
				file.startsWith("apps/desktop/src/main/mcp-apps/") ||
				file === "apps/desktop/package.json"
			) {
				deviceLinkSmoke = true;
			}

			const isRendererSubtree =
				file.startsWith("apps/desktop/src/renderer/") ||
				file.startsWith("apps/desktop/src/capture-renderer/");
			if (!isRendererSubtree) {
				gitIntegration = true;
				windowsGitChecks = true;
				host = true;
			} else if (matchesAny(file, CROSS_APP_DESKTOP_RENDERER_TO_HOST_PATTERNS)) {
				host = true;
			}

			if (matchesAny(file, CROSS_APP_DESKTOP_TO_MOBILE_PATTERNS)) {
				requireMobileFull();
			}
			for (const rule of CROSS_APP_DESKTOP_TO_PACKAGE_RULES) {
				if (
					workspaceByCwd.has(rule.workspace) &&
					matchesAny(file, rule.patterns)
				) {
					packageWorkspacesNeeded.add(rule.workspace);
				}
			}

			if (deletedOrRenamedSet.has(file) || !isSafeDesktopScopedSourceFile(file)) {
				desktopFull = true;
			}
			continue;
		}

		// 3. Host changes
		if (file.startsWith("apps/host/")) {
			host = true;
			if (!isHostOnlyTestPath(file, deletedOrRenamedSet)) {
				// Desktop parity and source-contract suites read/import apps/host/src/** and apps/host/scripts/** directly.
				if (
					file.startsWith("apps/host/src/") ||
					file.startsWith("apps/host/scripts/") ||
					file === "apps/host/package.json"
				) {
					requireDesktopFull();
				}
				if (matchesAny(file, CROSS_APP_HOST_TO_MOBILE_PATTERNS)) {
					requireMobileFull();
				}
			} else if (file.startsWith("apps/host/scripts/")) {
				// hostDesktopSourceContracts.guard.test.ts traces all apps/host/scripts/*.e2e.mjs entrypoints.
				guardWorkspacesNeeded.add("apps/desktop");
			}
			continue;
		}

		// 4. Shared packages and other registered workspaces (e.g. apps/cindy-headless)
		const ownerCwd = workspaceForFile(file, workspaceCwds);
		if (!ownerCwd) {
			// Unknown top-level path or unregistered workspace: run full CI.
			return fullCiChanges();
		}
		const ownerWorkspace = workspaceByCwd.get(ownerCwd);
		if (ownerWorkspace?.tiers?.unit?.status === "required") {
			packageWorkspacesNeeded.add(ownerCwd);
		}
		if (isPackageUnitTestOnly(file, ownerWorkspace, deletedOrRenamedSet)) {
			// Pure unit-test edit inside a package cannot break other workspaces.
			continue;
		}
		if (ownerCwd === "apps/remote-daemon") {
			// Desktop main and Host import apps/remote-daemon/src/** directly without declaring
			// @cindy/remote-daemon in their package.json manifests.
			requireDesktopFull();
			host = true;
		}
		if (ownerCwd === "packages/maker-pi-manager") {
			piManagerIntegration = true;
		}
		if (ownerCwd === "packages/maker-core") {
			guardWorkspacesNeeded.add("packages/maker-core");
		}

		// Public source / manifest / fixture / deletion inside a package: propagate via
		// transitive workspace dependents.
		const dependents = collectTransitiveDependents([ownerCwd], dependentMap);
		if (
			DEVICE_LINK_SMOKE_PACKAGES.has(ownerCwd) ||
			[...dependents].some((dep) => DEVICE_LINK_SMOKE_PACKAGES.has(dep))
		) {
			deviceLinkSmoke = true;
		}
		if (ownerCwd === "packages/design-tokens") {
			guardWorkspacesNeeded.add("apps/desktop");
			guardWorkspacesNeeded.add("apps/mobile");
		}
		for (const dep of dependents) {
			if (dep === "apps/desktop") {
				requireDesktopFull();
				// Host directly loads apps/desktop/src/main/** (and its workspace dependencies)
				// without declaring @cindy/desktop in apps/host/package.json.
				host = true;
			} else if (dep === "apps/mobile") {
				requireMobileFull();
			} else if (dep === "apps/host") {
				host = true;
			} else {
				const depWorkspace = workspaceByCwd.get(dep);
				if (depWorkspace?.tiers?.unit?.status === "required") {
					packageWorkspacesNeeded.add(dep);
				}
				if (dep === "packages/maker-pi-manager") {
					piManagerIntegration = true;
				}
				if (dep === "packages/maker-core") {
					guardWorkspacesNeeded.add("packages/maker-core");
				}
			}
		}
	}

	const uniqueDesktopFiles = [...new Set(desktopChangedFiles)].sort();
	let desktopUnitMode = "none";
	let desktopFilesJson = "[]";
	if (desktopFull) {
		desktopUnitMode = "full";
	} else if (uniqueDesktopFiles.length > 0) {
		if (
			!desktopNonUnitTestTouched &&
			uniqueDesktopFiles.length <= MAX_TARGETED_DESKTOP_CHANGED_FILES
		) {
			desktopUnitMode = "targeted";
			desktopFilesJson = JSON.stringify(uniqueDesktopFiles);
		} else if (uniqueDesktopFiles.length <= MAX_SCOPED_DESKTOP_CHANGED_FILES) {
			desktopUnitMode = "scoped";
			desktopFilesJson = JSON.stringify(uniqueDesktopFiles);
		} else {
			desktopUnitMode = "full";
		}
	}

	// Companion DB runs inside linux-unit-shards shard 1; ensure mode is never none/targeted if required.
	if (desktopCompanionDb && (desktopUnitMode === "none" || desktopUnitMode === "targeted")) {
		desktopUnitMode = "full";
		desktopFilesJson = "[]";
	}

	const sortedPackages = [...packageWorkspacesNeeded].sort();
	const packagesUnit = sortedPackages.length > 0;
	const packagesWorkspaces =
		!packagesUnit || sortedPackages.length >= allPackageUnitCwds.length
			? ""
			: sortedPackages.join(",");

	const sortedGuards = [...guardWorkspacesNeeded].sort();
	const verifyGuards = sortedGuards.length > 0;
	const guardWorkspaces =
		!verifyGuards || sortedGuards.length >= allGuardCwds.length
			? ""
			: sortedGuards.join(",");

	const verifyDeepHistory = builtInSkills || dbValidate;
	const windowsRunnerChecks =
		runnerFull || desktopCompanionDb || windowsGitChecks || databaseMaybe;

	const client =
		desktopUnitMode !== "none" ||
		desktopMainTypecheck ||
		desktopRendererTypecheck ||
		desktopCompanionDb ||
		mobileUnit ||
		mobileTypecheck ||
		packagesUnit ||
		piManagerIntegration ||
		verifyGuards ||
		runnerFull ||
		builtInSkills ||
		dbValidate ||
		deviceLinkSmoke ||
		gitIntegration ||
		windowsGitChecks ||
		databaseMaybe ||
		windowsRunnerChecks;

	return {
		client,
		host,
		desktop_unit_mode: desktopUnitMode,
		desktop_files_json: desktopFilesJson,
		desktop_main_typecheck: desktopMainTypecheck,
		desktop_renderer_typecheck: desktopRendererTypecheck,
		desktop_companion_db: desktopCompanionDb,
		mobile_unit: mobileUnit,
		mobile_typecheck: mobileTypecheck,
		packages_unit: packagesUnit,
		packages_workspaces: packagesWorkspaces,
		pi_manager_integration: piManagerIntegration,
		verify_guards: verifyGuards,
		guard_workspaces: guardWorkspaces,
		runner_full: runnerFull,
		verify_deep_history: verifyDeepHistory,
		built_in_skills: builtInSkills,
		db_validate: dbValidate,
		device_link_smoke: deviceLinkSmoke,
		git_integration: gitIntegration,
		windows_git_checks: windowsGitChecks,
		database_maybe: databaseMaybe,
		windows_runner_checks: windowsRunnerChecks,
	};
}

async function fetchChangedFilesFromGitHubApi({
	eventName,
	event = {},
	head,
	repository,
	token,
	apiUrl = "https://api.github.com",
	fetchImpl = globalThis.fetch,
}) {
	const base =
		eventName === "pull_request"
			? event.pull_request?.base?.sha
			: eventName === "merge_group"
				? event.merge_group?.base_sha
				: undefined;
	if (
		!repository ||
		!token ||
		!SHA40.test(base ?? "") ||
		!SHA40.test(head ?? "")
	) {
		return null;
	}

	// Use the candidate SHA from this run. A PR's file list can change while
	// the job is queued or paginating, especially when re-running an older head.
	const url = `${apiUrl.replace(/\/$/, "")}/repos/${repository}/compare/${base}...${head}`;
	const response = await fetchImpl(url, {
		headers: {
			Accept: "application/vnd.github+json",
			Authorization: `Bearer ${token}`,
			"X-GitHub-Api-Version": "2022-11-28",
		},
	});
	if (!response.ok) return null;

	const data = await response.json();
	const files = data?.files;
	if (
		data?.status !== "ahead" ||
		!Array.isArray(files) ||
		files.length >= COMPARE_API_FILE_CAP
	) {
		return null;
	}

	const paths = new Set();
	const deletedOrRenamed = new Set();
	for (const file of files) {
		if (typeof file?.filename !== "string" || !file.filename) return null;
		paths.add(file.filename);
		if (file.status === "removed") {
			deletedOrRenamed.add(file.filename);
		}
		if (file.status === "renamed") {
			if (!file.previous_filename) return null;
			deletedOrRenamed.add(file.filename);
			deletedOrRenamed.add(file.previous_filename);
		}
		if (typeof file.previous_filename === "string" && file.previous_filename) {
			paths.add(file.previous_filename);
			deletedOrRenamed.add(file.previous_filename);
		}
	}
	return {
		files: [...paths],
		deletedOrRenamedFiles: [...deletedOrRenamed],
	};
}

export async function detectCiChanges(options) {
	const { eventName } = options;
	const full = fullCiChanges();
	// Concurrency can replace a pending main push with a newer one. Validate
	// the entire resulting tip even when its last change is documentation.
	if (eventName !== "pull_request" && eventName !== "merge_group") {
		return { changes: full, reason: `${eventName}: run full CI` };
	}
	try {
		const compared = await fetchChangedFilesFromGitHubApi(options);
		if (compared) {
			return {
				changes: classifyCiChanges(compared.files, {
					root: options.root,
					workspaces: options.workspaces,
					packageJsonByCwd: options.packageJsonByCwd,
					deletedOrRenamedFiles: compared.deletedOrRenamedFiles,
				}),
				reason: `GitHub compare: ${compared.files.length} unique paths`,
			};
		}
	} catch {
		// Transport and response errors also require full CI.
	}
	return {
		changes: full,
		reason: "GitHub comparison unavailable or incomplete; run full CI",
	};
}

if (
	process.argv[1] &&
	path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)
) {
	const event = process.env.GITHUB_EVENT_PATH
		? JSON.parse(fs.readFileSync(process.env.GITHUB_EVENT_PATH, "utf8"))
		: {};
	const result = await detectCiChanges({
		eventName: process.env.GITHUB_EVENT_NAME,
		event,
		head: process.env.GITHUB_SHA,
		repository: process.env.GITHUB_REPOSITORY,
		token: process.env.GITHUB_TOKEN,
		apiUrl: process.env.GITHUB_API_URL || "https://api.github.com",
	});
	console.log(`CI changes (${result.reason}):`, JSON.stringify(result.changes));
	if (process.env.GITHUB_OUTPUT) {
		const lines = Object.entries(result.changes)
			.map(([key, value]) => `${key}=${value}\n`)
			.join("");
		fs.appendFileSync(process.env.GITHUB_OUTPUT, lines);
	}
}
