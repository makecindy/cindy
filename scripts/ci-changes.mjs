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
const MAX_TARGETED_HOST_CHANGED_FILES = 25;

export const CROSS_APP_MOBILE_TO_DESKTOP_PATTERNS = Object.freeze([
	"apps/mobile/src/plugins/**",
	"apps/mobile/src/device-link/**",
	"apps/mobile/src/session/coldStartProjection.ts",
	"apps/mobile/src/session/mobileColdStartCache.ts",
	"apps/mobile/src/session/backgroundCacheFlushRegistry.ts",
	"apps/mobile/src/session/sessionRightStatus.ts",
	"apps/mobile/src/session/utf8ByteLength.ts",
	"apps/mobile/src/auth/authOwnerGeneration.ts",
	"apps/mobile/src/i18n/locales/**",
	"apps/mobile/src/settings/appIconPreviews.generated.ts",
	"apps/mobile/src/utils/gzipBase64*",
	"apps/mobile/app/sessions/[sessionId].tsx",
	"apps/mobile/plugins/usage-widgets/**",
	"apps/mobile/assets/app-icons/**",
	"apps/mobile/assets/icon.png",
	"apps/mobile/assets/bot-presets/cindy.webp",
]);

export const CROSS_APP_DESKTOP_TO_MOBILE_PATTERNS = Object.freeze([
	"apps/desktop/src/renderer/components/settings/usage/**",
	"apps/desktop/src/renderer/assets/recap*",
	"apps/desktop/src/renderer/assets/recap3d/**",
	"apps/desktop/src/renderer/assets/RecapCat.tsx",
	"apps/desktop/src/shared/usageModelLabel.ts",
	"apps/desktop/src/main/usage/usageDeviceRows.ts",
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
	"apps/desktop/src/shared/managedAttachmentRef.ts",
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
	"apps/desktop/src/main/remote-desktop/__tests__/windowsViewerHost.ts",
]);

export const CROSS_APP_MOBILE_TO_HOST_PATTERNS = Object.freeze([
	"apps/mobile/tsconfig.json",
	"apps/mobile/src/device-link/historyViewCapability.ts",
	"apps/mobile/src/device-link/piSubagentControl.ts",
	"apps/mobile/src/device-link/remoteRetry.ts",
	"apps/mobile/src/session/cancelledCreationDraft.ts",
	"apps/mobile/src/session/durableOutbox.ts",
	"apps/mobile/src/session/durableOutboxDelivery.ts",
	"apps/mobile/src/session/orcaEnableOptions.ts",
	"apps/mobile/src/session/lateVoiceRefinement.ts",
	"apps/mobile/src/session/outboxHistoryConfirmation.ts",
	"apps/mobile/src/session/newSessionWorktree.ts",
	"apps/mobile/src/session/sessionStarting.ts",
	"apps/mobile/src/__tests__/releasedMobileWorktreeCreateParser.ts",
	"apps/mobile/src/session/sessionLinks.ts",
	"apps/mobile/src/session/botGroupMentions.ts",
	"apps/mobile/src/session/markdownImageSource.ts",
	"apps/mobile/src/session/messageMarkdown.ts",
	"apps/mobile/src/session/markdownRegexSearch.ts",
	"apps/mobile/src/session/chatPathCandidate.ts",
	"apps/mobile/src/session/attachmentIntrinsicSizeCache.ts",
	"apps/mobile/src/auth/authOwnerGeneration.ts",
	"apps/mobile/src/chat/chatServerClient.ts",
	"apps/mobile/src/chat/chatServerMediaCache.ts",
	"apps/mobile/src/i18n/locale.ts",
]);

export const CROSS_APP_DESKTOP_RENDERER_TO_HOST_PATTERNS = Object.freeze([
	"apps/desktop/src/renderer/contexts/dataOwnerGeneration.ts",
	"apps/desktop/src/renderer/vite-env.d.ts",
	"apps/desktop/src/renderer/lib/ccAgent.types.ts",
	"apps/desktop/src/renderer/lib/memorySettingsStore.ts",
	"apps/desktop/src/renderer/lib/userPreferences.types.ts",
	"apps/desktop/src/renderer/features/cc-agent/lib/modelWindowConfirmation.ts",
	"apps/desktop/src/renderer/features/cc-agent/__tests__/releasedRemoteWorktreeCreateParser.ts",
	"apps/desktop/src/renderer/features/plugin/lib/ghostPluginViewModel.ts",
	"apps/desktop/src/renderer/features/plugin/lib/pluginMarketPresentation.ts",
	"apps/desktop/src/renderer/state/workerCreationPrefs.ts",
	"apps/desktop/src/renderer/vendor/tapdb/**",
	"apps/desktop/src/renderer/i18n/locales/**",
	"apps/desktop/src/renderer/i18n/crossLocaleStrings.generated.json",
	"apps/desktop/src/renderer/assets/login/wordmark.png",
	"apps/desktop/src/renderer/assets/splash/**",
	"apps/desktop/src/renderer/assets/wallpapers/**",
]);

export const CROSS_APP_HOST_TO_MOBILE_PATTERNS = Object.freeze([
	"apps/host/src/test-support/**",
]);

const CROSS_APP_DESKTOP_SCRIPTS_TO_HOST_PATTERNS = Object.freeze([
	"apps/desktop/scripts/mcp-apps-mock.*",
	"apps/desktop/scripts/mcp-apps-raw-fixture.*",
	"apps/desktop/scripts/ci/**",
	"apps/desktop/scripts/native-abi-host-probe.mts",
	"apps/desktop/scripts/release-regions.json",
]);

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

export const CROSS_APP_BUSINESS_TO_RUNNER_PATTERNS = Object.freeze([
	"apps/desktop/scripts/**",
	"apps/desktop/package.json",
	"apps/desktop/src/main/bootstrap-electron.ts",
	"apps/desktop/src/main/nativeAbiSmokeTrace.ts",
	"apps/desktop/src/main/packagedNativeAbiSmoke.ts",
	"apps/desktop/src/main/localDb/nativeAbiProbe.ts",
	"apps/desktop/src/shared/pluginPageManual.mjs",
	"apps/mobile/eas.json",
	"apps/host/scripts/host-package-inputs.ts",
	"apps/host/scripts/host-package-launch.ts",
	"apps/host/scripts/host-regression-durations.tsv",
	"apps/host/scripts/host-shard-plan.ts",
	"apps/host/scripts/host-shard-steps.ts",
	"apps/host/scripts/host-windows-startup-mutex-tests.txt",
	"apps/host/scripts/regression-durations.ts",
	"apps/host/scripts/test-regressions.ts",
	"apps/host/src/loaders/test-file-timing.mjs",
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

export const HOST_SHARD_COUNTS = Object.freeze({
	"ubuntu-latest": 8,
	"windows-latest": 16,
	"macos-latest": 12,
});

export const HOST_MACOS_PATTERNS = Object.freeze([
	"apps/host/app.cindy.host.plist",
	"apps/host/native/**",
	"apps/host/package.json",
	"apps/desktop/native/posix-*/**",
	"packages/remote-credentials-native/**",
	"patches/**",
	"tools/**",
]);

export const HOST_MACOS_TAKEOVER_FILES = new Set([
	"apps/desktop/src/main/concurrentInstanceScan.ts",
	"apps/desktop/src/main/host-cutover-launch.ts",
	"apps/desktop/src/main/localDb/schemaMigrationBootIdentity.ts",
	"apps/desktop/src/main/processIdentity.ts",
	"apps/desktop/src/main/profileHandoverLauncher.ts",
	"apps/host/src/agent/handover-admission.ts",
	"apps/host/src/agent/managedSkillLinksCore.ts",
	"apps/host/src/agent/platform-startup-barrier.ts",
	"apps/host/src/agent/production-cutover.ts",
	"apps/host/src/agent/profile-coexistence.ts",
	"apps/host/src/agent/profile-scan-pool.ts",
	"apps/host/src/agent/profile-scan-worker.ts",
	"apps/host/src/agent/profileLinksCore.ts",
	"apps/host/src/agent/reboot-witness.ts",
	"apps/host/src/agent/retirement-coordinator.ts",
	"apps/host/src/agent/userFilesCore.ts",
	"apps/host/src/assembly/windows-shutdown.ts",
	"apps/host/src/finish-host-shutdown.ts",
	"apps/remote-daemon/src/credentials/recovery.ts",
	"apps/remote-daemon/src/service/macStandby.ts",
	"apps/remote-daemon/src/service/platformService.ts",
	"apps/host/src/agent/cutover-g3-client-writes.test.ts",
	"apps/host/src/agent/cutover-recovery-state.test.ts",
	"apps/host/src/agent/cutover-user-files.test.ts",
	"apps/host/src/agent/handover-admission.test.ts",
	"apps/host/src/agent/production-cutover-programs.test.ts",
	"apps/host/src/agent/production-cutover-wiring.test.ts",
	"apps/host/src/agent/restart-disk-number.test.ts",
	"apps/host/src/agent/restart-without-exit-record.test.ts",
	"apps/host/src/agent/shared-skills-shutdown-process.test.ts",
	"apps/host/src/agent/wave4/mediaCleanupParticipantsCore.test.ts",
]);

const HOST_MACOS_NAME_RE = /(?:darwin|macos|launchd|launchagent|launch-agent|keychain)|\.(?:swift|mm?|plist)$/i;

const CI_SELECTION_FILES = new Set([
	"scripts/ci-changes.mjs",
	"scripts/__tests__/test-workspaces.test.mjs",
	"scripts/__tests__/dev-docs-contract.test.mjs",
	"scripts/__tests__/hardcoded-color-audit.test.mjs",
	"scripts/__tests__/host-regressions.test.mjs",
	"scripts/__tests__/test-file-content-guards.test.mjs",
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
	"packages/agent-net",
	"packages/device-link",
	"packages/device-link-protocol",
	"packages/device-link-relay",
	"packages/device-link-sharing",
	"packages/maker-shared",
]);

const TRANSFER_BASELINE_PACKAGES = new Set([
	"packages/device-link",
	"packages/device-link-protocol",
	"packages/device-link-relay",
	"packages/device-link-sharing",
	"packages/maker-shared",
]);

const LONG_SESSION_MEMORY_RENDERER_PREFIXES = [
	"apps/desktop/src/renderer/lib/",
	"apps/desktop/src/renderer/features/cc-agent/",
	"apps/desktop/src/renderer/components/chat/",
];

const RENDERER_BUNDLE_CONFIG_FILES = new Set([
	"apps/desktop/vite.renderer.config.ts",
	"apps/desktop/tailwind.config.ts",
	"apps/desktop/postcss.config.js",
	"apps/desktop/postcss.config.cjs",
	"apps/desktop/postcss.config.mjs",
	"apps/desktop/zod-locale-side-effects.ts",
	"apps/desktop/main-ascii.ts",
	"apps/desktop/package.json",
]);

export function hostMatrix({ macos }) {
	const include = Object.entries(HOST_SHARD_COUNTS)
		.filter(([os]) => macos || os !== "macos-latest")
		.flatMap(([os, count]) =>
			Array.from({ length: count }, (_, index) => ({ os, shard: index + 1, count })),
		);
	return JSON.stringify({ include });
}

export function hostTargetedMatrix({ macos }) {
	const os = macos
		? ["ubuntu-latest", "windows-latest", "macos-latest"]
		: ["ubuntu-latest", "windows-latest"];
	return JSON.stringify({ os });
}

function isDesktopOnlyScript(file) {
	return file.startsWith("apps/desktop/scripts/") && !matchesAny(file, CROSS_APP_DESKTOP_SCRIPTS_TO_HOST_PATTERNS);
}

export function needsMacosHost(file) {
	if (isDesktopOnlyScript(file)) return false;
	return (
		FULL_CI_ROOT_FILES.has(file) ||
		HOST_MACOS_TAKEOVER_FILES.has(file) ||
		/^apps\/[^/]+-bin\//.test(file) ||
		matchesAny(file, HOST_MACOS_PATTERNS) ||
		(/^(?:apps\/(?:host|desktop)|packages)\//.test(file) && HOST_MACOS_NAME_RE.test(file))
	);
}

export function fullCiChanges() {
	return {
		client: true,
		host: true,
		host_mode: "full",
		host_files_json: "[]",
		host_matrix: hostMatrix({ macos: true }),
		host_targeted_matrix: hostTargetedMatrix({ macos: true }),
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
		perf_renderer_bundle: true,
		perf_long_session_memory: true,
		perf_transfer_baseline: true,
	};
}

export function docsOnlyCiChanges() {
	return {
		client: false,
		host: false,
		host_mode: "none",
		host_files_json: "[]",
		host_matrix: hostMatrix({ macos: false }),
		host_targeted_matrix: hostTargetedMatrix({ macos: false }),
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
		perf_renderer_bundle: false,
		perf_long_session_memory: false,
		perf_transfer_baseline: false,
	};
}

function isChannelInventory(file) {
	return file === "docs/host/channel-coverage.md" || file === "docs/host/channel-debt-baseline.json" || file.startsWith("docs/host/debt-shards/");
}

function isStaticOnlyPath(file) {
	if (isChannelInventory(file)) return false;
	return (
		file.startsWith("apps/docs/") ||
		/^docs\/.+\.md$/.test(file) ||
		/^\.github\/(?:[^/]+\/)*README(?:\.[^/]+)?\.md$/.test(file) ||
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

function isHostRegressionTestPath(file, deletedOrRenamedSet) {
	if (deletedOrRenamedSet.has(file)) return false;
	return (
		file.startsWith("apps/host/src/") &&
		!file.startsWith("apps/host/src/test-support/") &&
		/\.test\.(?:mjs|ts)$/.test(file)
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
	let hostFull = false;
	const hostTargetedFiles = [];
	let fullClient = false;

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
	let perfRendererBundle = false;
	let perfLongSessionMemory = false;
	let perfTransferBaseline = false;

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

	const requireHostFull = () => {
		host = true;
		hostFull = true;
	};

	const macosHostNeeded = runtimeFiles.some(needsMacosHost);
	const affectedHostMatrix = hostMatrix({ macos: macosHostNeeded });
	const affectedHostTargetedMatrix = hostTargetedMatrix({ macos: macosHostNeeded });

	for (const file of runtimeFiles) {
		if (CI_SELECTION_FILES.has(file)) {
			if (deletedOrRenamedSet.has(file)) return fullCiChanges();
			runnerFull = true;
			for (const cwd of allGuardCwds) guardWorkspacesNeeded.add(cwd);
			continue;
		}
		if (isChannelInventory(file)) { requireHostFull(); continue; }
		if (file.startsWith("apps/harmony/") || file.startsWith("scripts/__tests__/")) {
			fullClient = true;
			continue;
		}
		if (isFullCiTriggerPath(file)) {
			return {
				...fullCiChanges(),
				host_matrix: affectedHostMatrix,
				host_targeted_matrix: affectedHostTargetedMatrix,
			};
		}
		if (matchesAny(file, CROSS_APP_BUSINESS_TO_RUNNER_PATTERNS)) {
			runnerFull = true;
		}

		if (file.startsWith("apps/mobile/")) {
			requireMobileFull();
			if (
				file.startsWith("apps/mobile/src/device-link/") ||
				file === "apps/mobile/scripts/device-link-reconnect-smoke.mjs" ||
				file === "apps/mobile/package.json"
			) {
				deviceLinkSmoke = true;
			}
			if (file.startsWith("apps/mobile/src/device-link/") && !isTestFile(file)) {
				perfTransferBaseline = true;
			}
			if (matchesAny(file, CROSS_APP_MOBILE_TO_DESKTOP_PATTERNS)) {
				requireDesktopFull();
			}
			if (matchesAny(file, CROSS_APP_MOBILE_TO_HOST_PATTERNS)) {
				requireHostFull();
			}
			continue;
		}

		if (file.startsWith("apps/desktop/")) {
			desktopChangedFiles.push(file);
			const isPureUnitTest =
				!deletedOrRenamedSet.has(file) &&
				isDesktopUnitTestPath(file, desktopWorkspace);

			if (isPureUnitTest) {
				if (file === "apps/desktop/src/renderer/__tests__/localHistoryViewUserEcho.test.ts") {
					perfLongSessionMemory = true;
				}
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
				file.startsWith("apps/desktop/src/renderer/") ||
				file.startsWith("apps/desktop/src/shared/") ||
				RENDERER_BUNDLE_CONFIG_FILES.has(file)
			) {
				perfRendererBundle = true;
			}
			if (
				LONG_SESSION_MEMORY_RENDERER_PREFIXES.some((prefix) => file.startsWith(prefix)) ||
				file === "apps/desktop/scripts/benchmark-long-session.mjs" ||
				file === "apps/desktop/package.json"
			) {
				perfLongSessionMemory = true;
			}
			if (
				file.startsWith("apps/desktop/src/main/device-link/") ||
				file.startsWith("apps/desktop/src/main/localDb/") ||
				file === "apps/desktop/src/shared/toolResultPersistCap.ts" ||
				file.startsWith("apps/desktop/src/test/transfer-baseline/") ||
				file === "apps/desktop/vitest.transfer-baseline.config.ts" ||
				file === "apps/desktop/package.json"
			) {
				perfTransferBaseline = true;
			}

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
				if (!isDesktopOnlyScript(file)) requireHostFull();
			} else if (matchesAny(file, CROSS_APP_DESKTOP_RENDERER_TO_HOST_PATTERNS)) {
				requireHostFull();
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

		if (file.startsWith("apps/host/")) {
			host = true;
			if (isHostRegressionTestPath(file, deletedOrRenamedSet)) {
				hostTargetedFiles.push(file);
				if (file === "apps/host/src/plugins/plugin-storage-lock.test.ts") {
					guardWorkspacesNeeded.add("apps/desktop");
				}
				continue;
			}
			hostFull = true;
			if (!isHostOnlyTestPath(file, deletedOrRenamedSet)) {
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
			} else if (
				file.startsWith("apps/host/scripts/") ||
				file === "apps/host/src/plugins/plugin-storage-lock.test.ts"
			) {
				guardWorkspacesNeeded.add("apps/desktop");
			}
			continue;
		}

		const ownerCwd = workspaceForFile(file, workspaceCwds);
		if (!ownerCwd) {
			return fullCiChanges();
		}
		const ownerWorkspace = workspaceByCwd.get(ownerCwd);
		if (ownerWorkspace?.tiers?.unit?.status === "required") {
			packageWorkspacesNeeded.add(ownerCwd);
		}
		if (isPackageUnitTestOnly(file, ownerWorkspace, deletedOrRenamedSet)) {
			continue;
		}
		if (ownerCwd === "apps/remote-daemon") {
			requireDesktopFull();
			requireHostFull();
		}
		if (ownerCwd === "packages/maker-pi-manager") {
			piManagerIntegration = true;
		}
		if (ownerCwd === "packages/maker-core") {
			guardWorkspacesNeeded.add("packages/maker-core");
		}

		const dependents = collectTransitiveDependents([ownerCwd], dependentMap);
		if (
			DEVICE_LINK_SMOKE_PACKAGES.has(ownerCwd) ||
			[...dependents].some((dep) => DEVICE_LINK_SMOKE_PACKAGES.has(dep))
		) {
			deviceLinkSmoke = true;
		}
		if (
			TRANSFER_BASELINE_PACKAGES.has(ownerCwd) ||
			[...dependents].some((dep) => TRANSFER_BASELINE_PACKAGES.has(dep))
		) {
			perfTransferBaseline = true;
		}
		if (ownerCwd === "packages/maker-shared" || dependents.has("packages/maker-shared")) {
			perfLongSessionMemory = true;
		}
		if (dependents.has("apps/desktop")) {
			perfRendererBundle = true;
		}
		if (ownerCwd === "packages/design-tokens") {
			guardWorkspacesNeeded.add("apps/desktop");
			guardWorkspacesNeeded.add("apps/mobile");
		}
		for (const dep of dependents) {
			if (dep === "apps/desktop") {
				requireDesktopFull({ includeDatabaseMaybe: true });
				requireHostFull();
			} else if (dep === "apps/mobile") {
				requireMobileFull();
			} else if (dep === "apps/host") {
				requireHostFull();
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

	const uniqueHostTargetedFiles = [...new Set(hostTargetedFiles)].sort();
	let hostMode = "none";
	let hostFilesJson = "[]";
	if (host) {
		if (
			!hostFull &&
			uniqueHostTargetedFiles.length > 0 &&
			uniqueHostTargetedFiles.length <= MAX_TARGETED_HOST_CHANGED_FILES
		) {
			hostMode = "targeted";
			hostFilesJson = JSON.stringify(uniqueHostTargetedFiles);
		} else {
			hostMode = "full";
		}
	}

	if (fullClient) {
		return {
			...fullCiChanges(),
			host,
			host_mode: hostMode,
			host_files_json: hostFilesJson,
			host_matrix: affectedHostMatrix,
			host_targeted_matrix: affectedHostTargetedMatrix,
		};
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
		windowsRunnerChecks ||
		perfRendererBundle ||
		perfLongSessionMemory ||
		perfTransferBaseline;

	return {
		client,
		host,
		host_mode: hostMode,
		host_files_json: hostFilesJson,
		host_matrix: affectedHostMatrix,
		host_targeted_matrix: affectedHostTargetedMatrix,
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
		perf_renderer_bundle: perfRendererBundle,
		perf_long_session_memory: perfLongSessionMemory,
		perf_transfer_baseline: perfTransferBaseline,
	};
}

async function fetchGitHubJson({ path: apiPath, repository, token, apiUrl, fetchImpl }) {
	const url = `${apiUrl.replace(/\/$/, "")}/repos/${repository}/${apiPath}`;
	const response = await fetchImpl(url, {
		headers: {
			Accept: "application/vnd.github+json",
			Authorization: `Bearer ${token}`,
			"X-GitHub-Api-Version": "2022-11-28",
		},
	});
	return response.ok ? response.json() : null;
}

async function resolvePullRequestBase({ pullRequest, head, ...request }) {
	const eventBase = pullRequest?.base?.sha;
	const eventHead = pullRequest?.head?.sha;
	if (!SHA40.test(eventBase ?? "") || !SHA40.test(eventHead ?? "")) return eventBase;
	try {
		const commit = await fetchGitHubJson({ ...request, path: `git/commits/${head}` });
		const parents = commit?.parents?.map((parent) => parent?.sha) ?? [];
		if (parents.length === 2 && SHA40.test(parents[0] ?? "") && parents[1] === eventHead) {
			return parents[0];
		}
	} catch {
	}
	return eventBase;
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
	if (!repository || !token || !SHA40.test(head ?? "")) return null;
	const request = { repository, token, apiUrl, fetchImpl };
	const base =
		eventName === "pull_request"
			? await resolvePullRequestBase({ ...request, pullRequest: event.pull_request, head })
			: event.merge_group?.base_sha;
	if (!SHA40.test(base ?? "")) return null;

	const data = await fetchGitHubJson({ ...request, path: `compare/${base}...${head}` });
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
