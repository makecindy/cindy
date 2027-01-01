import assert from "node:assert/strict";
import fs from "node:fs";
import net from "node:net";
import os from "node:os";
import path from "node:path";
import { execFileSync, spawn } from "node:child_process";
import { EventEmitter } from "node:events";
import test from "node:test";
import { createRequire } from "node:module";
import { fileURLToPath } from "node:url";
import manifest, {
  desktopUnitWorkerCount,
  desktopUnitPool,
  unitTestShardArgs,
} from "../test-workspaces.config.mjs";
import { nodeWebstorageEnabled } from "../shared/node-webstorage.mjs";
import {
	acquireTestGateLock,
	classifyTestGateLockProbeError,
	decideTestGateLock,
	isTestGateLockEnvEnabled,
	resolveTestGateCommonDir,
	shouldUseTestGateLock,
	TEST_GATE_LOCK_ENV,
	TEST_GATE_LOCK_TIMEOUT_EXIT_CODE,
	testGateLockIdentity,
} from "../test-gate-lock.mjs";
import {
	applyVitestWorkerCapArgs,
	buildPnpmArgs,
	checkIncludeCoverage,
	checkTestFiles,
	classifyFailure,
	createBoundedOutputBuffer,
	createChildTestEnv,
	createOutputForwarder,
	createWorkspaceRunReporter,
	DEFAULT_CI_VITEST_UNIT_RETRY,
	defaultWorkspaceConcurrency,
	discoverTestFiles,
	expandWorkspacePatterns,
	extractFlakyRetriedLines,
	filterRunsByWorkspace,
	findDependencyInstallIssues,
	selectionNeedsElectron,
	stripAgentEnvPollutants,
	isIgnoredFile,
	mapWithConcurrency,
	normalizeRelPath,
	parseWorkspacePatterns,
	parseCliOptions,
	parseWorkspaceConcurrency,
	parseWorkspaceSelectorValue,
	planRuns,
	printSummary,
	readAllFiles,
	resolveOutputStream,
	resolveTestInvocation,
	resolveVitestRetryCount,
	runCommand,
	runPlannedTests,
	runWithExclusiveBarriers,
	selectFilesForTier,
	validateManifest,
	validateManifestCoverage,
	VITEST_RETRY_ENV,
	vitestRetryArgs,
} from "../test-workspaces.mjs";
import VitestFlakyReporter, {
	collectFlakyRetriedLines,
	formatFlakyRetriedLine,
} from "../shared/vitest-flaky-reporter.mjs";
import {
	resolvePnpmInvocation,
	usablePnpmExecPath,
} from "../shared/pnpm-invocation.mjs";
import {
	assertMigrationReplayRan,
	databaseEntrypoints,
	databaseTestRuns,
	detectDatabaseChanges,
	needsDatabaseTests,
	requireDatabasePlatform,
} from "../ci-database-tests.mjs";

import { detectHostChanges, needsHostTests } from "../ci-host-tests.mjs";
import {
	classifyCiChanges,
	detectCiChanges,
	docsOnlyCiChanges,
	fullCiChanges,
	HOST_MACOS_TAKEOVER_FILES,
	HOST_SHARD_COUNTS,
	hostMatrix,
	hostTargetedMatrix,
} from "../ci-changes.mjs";

test("Host CI selects shared runtime and infrastructure but skips unrelated changes", () => {
	for (const file of [
		"apps/host/src/main.ts", "apps/web/shim.js",
		"apps/desktop/src/main/localDb/schema.ts", "apps/desktop/src/renderer/main.tsx",
		"apps/desktop/drizzle/0145.sql", "apps/desktop/native/sqlite-vec/vec0.dll",
		"apps/codex-package-bin/package.json", "packages/maker-core/src/index.ts",
		"packages/auth-client/src/index.ts", "scripts/ci-host-tests.mjs",
		"scripts/shared/pnpm-invocation.mjs", "patches/tsx.patch",
		"pnpm-lock.yaml", "package.json", "pnpm-workspace.yaml", ".npmrc", ".github/workflows/ci.yml",
	]) assert.equal(needsHostTests([file]), true, file);
	assert.equal(needsHostTests(["README.md", "docs/host/basic-web.md", "apps/mobile/app/index.tsx", ".github/ISSUE_TEMPLATE/bug.yml"]), false);
	assert.equal(needsHostTests([]), false);
});

test("GitHub READMEs do not expand the CI scope of other changes", () => {
	const readme = ".github/codeql/README.md";
	assert.deepEqual(classifyCiChanges([readme, ".github/workflows/codeql.yml"]), docsOnlyCiChanges());
	for (const file of ["apps/host/src/main.ts", "apps/host/native/CindyBoot.swift", ".github/workflows/ci.yml"]) {
		assert.deepEqual(classifyCiChanges([readme, file]), classifyCiChanges([file]), file);
	}
});

test("CI classifies docs, mobile, desktop, packages, cross-app references, and root infra accurately", () => {
	for (const file of [
		"CONTRIBUTING.md", "CONTRIBUTING.en.md", "docs/dev-rules/repo-map.md",
		"apps/docs/package.json", "apps/docs/src/content/docs/en/start/install.md",
		".github/workflows/dependency-download-check.yml",
		".github/assets/star-history/README.md",
	]) assert.deepEqual(classifyCiChanges([file]), docsOnlyCiChanges(), file);

	for (const file of ["docs/host/channel-coverage.md", "docs/host/channel-debt-baseline.json", "docs/host/debt-shards/im/event/key.json"]) {
		assert.equal(classifyCiChanges([file]).host, true, file);
	}

	const mobileUi = classifyCiChanges(["apps/mobile/app/settings.tsx"]);
	assert.equal(mobileUi.client, true);
	assert.equal(mobileUi.mobile_unit, true);
	assert.equal(mobileUi.mobile_typecheck, true);
	assert.equal(mobileUi.verify_guards, true);
	assert.equal(mobileUi.guard_workspaces, "apps/mobile");
	assert.equal(mobileUi.desktop_unit_mode, "none");
	assert.equal(mobileUi.desktop_main_typecheck, false);
	assert.equal(mobileUi.desktop_renderer_typecheck, false);
	assert.equal(mobileUi.packages_unit, false);
	assert.equal(mobileUi.host, false);
	assert.equal(mobileUi.windows_runner_checks, false);
	assert.equal(mobileUi.verify_deep_history, false);
	assert.equal(mobileUi.runner_full, false);

	for (const file of [
		"apps/mobile/src/plugins/pluginOauthCrypto.ts",
		"apps/mobile/src/session/sessionRightStatus.ts",
	]) {
		const mobileCross = classifyCiChanges([file]);
		assert.equal(mobileCross.client, true, file);
		assert.equal(mobileCross.mobile_unit, true, file);
		assert.equal(mobileCross.desktop_unit_mode, "full", file);
		assert.equal(mobileCross.desktop_main_typecheck, true, file);
		assert.equal(mobileCross.desktop_renderer_typecheck, true, file);
		assert.equal(mobileCross.host, false, file);
	}

	const agentNetSession = classifyCiChanges(["packages/agent-net/src/session/sessionLinks.ts"]);
	assert.equal(agentNetSession.device_link_smoke, true);

	const mobileDeviceLink = classifyCiChanges(["apps/mobile/src/device-link/rehydrate.ts"]);
	assert.equal(mobileDeviceLink.desktop_unit_mode, "full");
	assert.equal(mobileDeviceLink.device_link_smoke, true);

	for (const file of [
		"apps/mobile/src/session/durableOutbox.ts",
		"apps/mobile/src/session/durableOutboxDelivery.ts",
	]) {
		const mobileToHost = classifyCiChanges([file]);
		assert.equal(mobileToHost.mobile_unit, true, file);
		assert.equal(mobileToHost.host, true, file);
	}

	const desktopMainTest = classifyCiChanges(["apps/desktop/src/main/__tests__/agentToolPath.test.ts"]);
	assert.equal(desktopMainTest.desktop_unit_mode, "targeted");
	assert.equal(desktopMainTest.desktop_files_json, JSON.stringify(["apps/desktop/src/main/__tests__/agentToolPath.test.ts"]));
	assert.equal(desktopMainTest.desktop_main_typecheck, true);
	assert.equal(desktopMainTest.desktop_renderer_typecheck, false);
	assert.equal(desktopMainTest.mobile_unit, false);
	assert.equal(desktopMainTest.packages_unit, false);
	assert.equal(desktopMainTest.host, false);
	assert.equal(desktopMainTest.verify_guards, false);
	assert.equal(desktopMainTest.windows_runner_checks, false);

	const desktopRenderer = classifyCiChanges(["apps/desktop/src/renderer/lib/imageRef.ts"]);
	assert.equal(desktopRenderer.desktop_unit_mode, "scoped");
	assert.equal(desktopRenderer.desktop_main_typecheck, true);
	assert.equal(desktopRenderer.desktop_renderer_typecheck, true);
	assert.equal(desktopRenderer.guard_workspaces, "apps/desktop");
	assert.equal(desktopRenderer.mobile_unit, false);
	assert.equal(desktopRenderer.packages_unit, false);
	assert.equal(desktopRenderer.host, false);
	assert.equal(desktopRenderer.git_integration, false);
	assert.equal(desktopRenderer.verify_deep_history, false);
	assert.equal(desktopRenderer.runner_full, false);
	assert.equal(desktopRenderer.perf_renderer_bundle, true);
	assert.equal(desktopRenderer.perf_long_session_memory, true);
	assert.equal(desktopRenderer.perf_transfer_baseline, false);
	for (const file of [
		"apps/desktop/src/shared/ghost.ts",
		"apps/desktop/src/shared/forwardedRequest.ts",
		"apps/desktop/src/shared/locale.ts",
	]) {
		assert.equal(classifyCiChanges([file]).perf_renderer_bundle, true, file);
	}

	const desktopMainTestPerf = classifyCiChanges(["apps/desktop/src/main/__tests__/agentToolPath.test.ts"]);
	assert.equal(desktopMainTestPerf.perf_renderer_bundle, false);
	assert.equal(desktopMainTestPerf.perf_long_session_memory, false);
	assert.equal(desktopMainTestPerf.perf_transfer_baseline, false);

	const longSessionTest = classifyCiChanges(["apps/desktop/src/renderer/__tests__/localHistoryViewUserEcho.test.ts"]);
	assert.equal(longSessionTest.perf_long_session_memory, true);
	assert.equal(longSessionTest.perf_renderer_bundle, false);
	assert.equal(longSessionTest.perf_transfer_baseline, false);

	const desktopToMobile = classifyCiChanges(["apps/desktop/src/renderer/components/sidebar/VendorIcon.tsx"]);
	assert.equal(desktopToMobile.desktop_unit_mode, "scoped");
	assert.equal(desktopToMobile.mobile_unit, true);
	assert.equal(desktopToMobile.mobile_typecheck, true);
	assert.equal(desktopToMobile.host, false);

	const desktopDeviceLink = classifyCiChanges(["apps/desktop/src/main/device-link/mobileToolProjection.ts"]);
	assert.equal(desktopDeviceLink.desktop_unit_mode, "scoped");
	assert.equal(desktopDeviceLink.mobile_unit, true);
	assert.equal(desktopDeviceLink.host, true);
	assert.equal(desktopDeviceLink.device_link_smoke, true);
	assert.equal(desktopDeviceLink.git_integration, true);
	assert.equal(desktopDeviceLink.perf_transfer_baseline, true);
	assert.equal(desktopDeviceLink.perf_renderer_bundle, false);

	const sharedTransferPayload = classifyCiChanges(["apps/desktop/src/shared/toolResultPersistCap.ts"]);
	assert.equal(sharedTransferPayload.perf_transfer_baseline, true);

	for (const file of [
		"apps/desktop/src/main/localDb/mapper.ts",
		"apps/desktop/src/main/localDb/latestMessageText.ts",
		"apps/desktop/src/main/localDb/sessionQueries.ts",
	]) {
		assert.equal(classifyCiChanges([file]).perf_transfer_baseline, true, file);
	}

	const rendererToHost = classifyCiChanges(["apps/desktop/src/renderer/lib/userPreferences.types.ts"]);
	assert.equal(rendererToHost.desktop_unit_mode, "scoped");
	assert.equal(rendererToHost.host, true);
	assert.equal(rendererToHost.mobile_unit, false);

	for (const file of [
		"apps/desktop/src/main/remote-desktop/controller.ts",
		"apps/desktop/src/shared/remoteDesktopDiagnostics.ts",
		"apps/desktop/src/main/logger.ts",
	]) {
		const desktopToRemoteDaemon = classifyCiChanges([file]);
		assert.equal(desktopToRemoteDaemon.packages_unit, true, file);
		assert.ok(desktopToRemoteDaemon.packages_workspaces.split(",").includes("apps/remote-daemon"), file);
	}

	const forgeFixture = classifyCiChanges([
		"apps/desktop/resources/system-skills/cindy-plugin-creator/references/examples/forge-simulation/ghost.json",
	]);
	assert.equal(forgeFixture.packages_unit, true);
	assert.ok(forgeFixture.packages_workspaces.split(",").includes("packages/cindy-tools"));

	const desktopLocale = classifyCiChanges(["apps/desktop/src/renderer/i18n/locales/en/common.json"]);
	assert.equal(desktopLocale.packages_unit, true);
	assert.ok(desktopLocale.packages_workspaces.split(",").includes("packages/lizi-im"));
	assert.equal(desktopLocale.mobile_unit, true);
	assert.equal(desktopLocale.host, true);

	const desktopThemeColors = classifyCiChanges(["apps/desktop/src/renderer/themes/colors.ts"]);
	assert.equal(desktopThemeColors.packages_unit, true);
	assert.ok(desktopThemeColors.packages_workspaces.split(",").includes("packages/design-tokens"));

	for (const file of [
		"packages/lizi-mcps/src/browser/result-cache.ts",
		"apps/host/scripts/host-package-inputs.ts",
		"apps/desktop/scripts/dev-remote-env.mjs",
		"apps/desktop/scripts/lib/migration-freeze.mjs",
		"apps/desktop/scripts/typecheck-shard.mjs",
	]) {
		const runnerImpact = classifyCiChanges([file]);
		assert.equal(runnerImpact.runner_full, true, file);
		assert.equal(runnerImpact.windows_runner_checks, true, file);
	}

	const skillsChange = classifyCiChanges(["apps/desktop/resources/system-skills/_versions/100.md"]);
	assert.equal(skillsChange.built_in_skills, true);
	assert.equal(skillsChange.verify_deep_history, true);
	assert.equal(skillsChange.desktop_unit_mode, "full");

	const migrationChange = classifyCiChanges(["apps/desktop/drizzle/0150_new.sql"]);
	assert.equal(migrationChange.db_validate, true);
	assert.equal(migrationChange.verify_deep_history, true);
	assert.equal(migrationChange.database_maybe, true);
	assert.equal(migrationChange.desktop_unit_mode, "full");

	const pkgUnitTest = classifyCiChanges(["packages/cindy-tools/src/__tests__/ghostCall.test.ts"]);
	assert.equal(pkgUnitTest.client, true);
	assert.equal(pkgUnitTest.packages_unit, true);
	assert.equal(pkgUnitTest.packages_workspaces, "packages/cindy-tools");
	assert.equal(pkgUnitTest.desktop_unit_mode, "none");
	assert.equal(pkgUnitTest.mobile_unit, false);
	assert.equal(pkgUnitTest.host, false);
	assert.equal(pkgUnitTest.verify_guards, false);
	assert.equal(pkgUnitTest.pi_manager_integration, false);
	assert.equal(pkgUnitTest.windows_runner_checks, false);

	const desktopOnlyPkg = classifyCiChanges(["packages/maker-cc-manager/src/index.ts"]);
	assert.equal(desktopOnlyPkg.packages_unit, true);
	assert.equal(desktopOnlyPkg.packages_workspaces, "packages/maker-cc-manager");
	assert.equal(desktopOnlyPkg.desktop_unit_mode, "full");
	assert.equal(desktopOnlyPkg.mobile_unit, false);
	assert.equal(desktopOnlyPkg.host, true);

	for (const file of [
		"packages/lizi-im/src/telegram/api.ts",
		"packages/slack-hook-protocol/src/index.ts",
	]) {
		const pkgForHost = classifyCiChanges([file]);
		assert.equal(pkgForHost.desktop_unit_mode, "full", file);
		assert.equal(pkgForHost.host, true, file);
		assert.equal(pkgForHost.mobile_unit, false, file);
	}

	const remoteDaemonSrc = classifyCiChanges(["apps/remote-daemon/src/bridgeClient.ts"]);
	assert.equal(remoteDaemonSrc.packages_unit, true);
	assert.equal(remoteDaemonSrc.packages_workspaces, "apps/remote-daemon");
	assert.equal(remoteDaemonSrc.desktop_unit_mode, "full");
	assert.equal(remoteDaemonSrc.desktop_main_typecheck, true);
	assert.equal(remoteDaemonSrc.desktop_renderer_typecheck, true);
	assert.equal(remoteDaemonSrc.host, true);
	assert.equal(remoteDaemonSrc.mobile_unit, false);

	const remoteDaemonTest = classifyCiChanges(["apps/remote-daemon/src/__tests__/upgradeController.test.ts"]);
	assert.equal(remoteDaemonTest.packages_unit, true);
	assert.equal(remoteDaemonTest.packages_workspaces, "apps/remote-daemon");
	assert.equal(remoteDaemonTest.desktop_unit_mode, "none");
	assert.equal(remoteDaemonTest.host, false);
	assert.equal(remoteDaemonTest.mobile_unit, false);

	const hostBuild = classifyCiChanges(["apps/host/scripts/build.mjs"]);
	assert.equal(hostBuild.host, true);
	assert.equal(hostBuild.desktop_unit_mode, "full");

	for (const file of [
		"apps/host/scripts/host-package-background.ts",
		"apps/host/scripts/host-package-ci.ts",
		"apps/host/scripts/host-package-inputs.ts",
		"apps/host/scripts/host-package-launch.ts",
	]) assert.equal(classifyCiChanges([file]).host, true, file);

	const hostE2eScript = classifyCiChanges(["apps/host/scripts/scheduler-runtime.e2e.mjs"]);
	assert.equal(hostE2eScript.host, true);
	assert.equal(hostE2eScript.desktop_unit_mode, "none");
	assert.equal(hostE2eScript.verify_guards, true);
	assert.equal(hostE2eScript.guard_workspaces, "apps/desktop");

	const sharedPkg = classifyCiChanges(["packages/model-providers/src/index.ts"]);
	assert.equal(sharedPkg.desktop_unit_mode, "full");
	assert.equal(sharedPkg.mobile_unit, true);
	assert.equal(sharedPkg.host, true);
	assert.equal(sharedPkg.packages_unit, true);
	assert.ok(sharedPkg.packages_workspaces.includes("packages/model-providers"));

	const piMulti = classifyCiChanges([
		"packages/maker-pi-manager/src/index.ts",
		"packages/maker-pi-manager/src/__tests__/smoke.test.ts",
	]);
	assert.equal(piMulti.pi_manager_integration, true);
	assert.equal(piMulti.desktop_unit_mode, "full");

	for (const file of [
		".github/workflows/ci.yml", "pnpm-lock.yaml", "patches/a.patch", "tools/pi/latest.json",
		"apps/codex-package-bin/package.json", "unknown-top-level-dir/file.ts",
	]) assert.deepEqual(classifyCiChanges([file]), fullCiChanges(), file);
	assert.deepEqual(classifyCiChanges(["scripts/test-workspaces.mjs"]), {
		...fullCiChanges(),
		host_matrix: hostMatrix({ macos: false }),
		host_targeted_matrix: hostTargetedMatrix({ macos: false }),
	});

	assert.deepEqual(
		classifyCiChanges(["apps/mobile/app/settings.tsx"], { workspaces: manifest.workspaces, packageJsonByCwd: {} }),
		fullCiChanges(),
	);
});

test("Pure Host regression test changes select targeted Host mode and fall back to full on unsafe edits", () => {
	const single = classifyCiChanges(["apps/host/src/agent/m10/gitReviewWriteSource.test.ts"]);
	assert.equal(single.host, true);
	assert.equal(single.host_mode, "targeted");
	assert.equal(single.host_files_json, JSON.stringify(["apps/host/src/agent/m10/gitReviewWriteSource.test.ts"]));
	assert.deepEqual(JSON.parse(single.host_targeted_matrix).os, ["ubuntu-latest", "windows-latest"]);
	assert.equal(single.desktop_unit_mode, "none");

	const macTest = classifyCiChanges(["apps/host/src/darwin-local-filesystem.test.ts"]);
	assert.equal(macTest.host_mode, "targeted");
	assert.deepEqual(JSON.parse(macTest.host_targeted_matrix).os, ["ubuntu-latest", "windows-latest", "macos-latest"]);

	const storageLock = classifyCiChanges(["apps/host/src/plugins/plugin-storage-lock.test.ts"]);
	assert.equal(storageLock.host_mode, "targeted");
	assert.equal(storageLock.verify_guards, true);
	assert.equal(storageLock.guard_workspaces, "apps/desktop");

	const deletedTest = classifyCiChanges(["apps/host/src/agent/m10/gitReviewWriteSource.test.ts"], {
		deletedOrRenamedFiles: ["apps/host/src/agent/m10/gitReviewWriteSource.test.ts"],
	});
	assert.equal(deletedTest.host_mode, "full");
	assert.equal(deletedTest.host_files_json, "[]");

	const mixed = classifyCiChanges([
		"apps/host/src/agent/m10/gitReviewWriteSource.test.ts",
		"apps/host/src/agent/m10/gitReviewWriteSource.ts",
	]);
	assert.equal(mixed.host_mode, "full");
	assert.equal(mixed.host_files_json, "[]");

	const testSupport = classifyCiChanges(["apps/host/src/test-support/helper.test.ts"]);
	assert.equal(testSupport.host_mode, "full");

	const hostE2e = classifyCiChanges(["apps/host/scripts/scheduler-runtime.e2e.mjs"]);
	assert.equal(hostE2e.host_mode, "full");

	const manyTests = Array.from({ length: 26 }, (_, i) => `apps/host/src/agent/t${i}.test.ts`);
	assert.equal(classifyCiChanges(manyTests).host_mode, "full");
});

test("Host skips independent client tooling but keeps shared inputs in mixed PRs", () => {
	const fixture = "apps/desktop/scripts/fixtures/agent-message/ui-page.mjs";
	const ui = classifyCiChanges([fixture, "apps/desktop/scripts/ui-page/registry.mjs", "apps/desktop/src/renderer/lib/imageRef.ts"]);
	assert.equal(ui.host, false);
	assert.equal(ui.desktop_unit_mode, "full");
	assert.equal(ui.runner_full, true);
	assert.equal(ui.windows_runner_checks, true);

	for (const file of ["apps/harmony/entry/src/main/ets/pages/Index.ets", "scripts/__tests__/check-dco.test.mjs"]) {
		assert.deepEqual(classifyCiChanges([file]), {
			...fullCiChanges(),
			host: false,
			host_mode: "none",
			host_files_json: "[]",
			host_matrix: hostMatrix({ macos: false }),
			host_targeted_matrix: hostTargetedMatrix({ macos: false }),
		});
	}
	const shared = [
		"apps/desktop/scripts/mcp-apps-mock.mjs", "apps/desktop/scripts/mcp-apps-raw-fixture.mjs",
		"apps/host/src/main.ts", "packages/maker-shared/src/index.ts", "docs/host/channel-coverage.md",
	];
	for (const file of shared) {
		assert.equal(classifyCiChanges([file, fixture, "scripts/__tests__/check-dco.test.mjs"]).host, true, file);
	}
	assert.deepEqual(classifyCiChanges([fixture, "pnpm-lock.yaml"]), fullCiChanges());
	assert.deepEqual(classifyCiChanges([fixture, "unknown/new.ts"]), fullCiChanges());
});

test("Pull requests run macOS Host shards only for macOS-specific or dependency changes", () => {
	const usesMacos = (...files) => {
		const changes = classifyCiChanges(files);
		assert.equal(changes.host, true, files.join());
		return JSON.parse(changes.host_matrix).include.some((leg) => leg.os === "macos-latest");
	};
	for (const file of [
		"apps/host/native/CindyBoot.swift", "apps/host/app.cindy.host.plist",
		"apps/host/src/macos-system-proxy.ts", "apps/host/src/darwin-local-filesystem.ts",
		"apps/desktop/native/sqlite-vec/darwin-arm64/vec0.dylib",
		"apps/desktop/native/posix-process-group/src/lib.rs",
	]) {
		assert.equal(usesMacos(file), true, file);
		assert.equal(usesMacos("apps/host/src/main.ts", file), true, file);
	}
	for (const file of [
		"apps/host/src/main.ts", "apps/desktop/src/main/index.ts", "packages/maker-core/src/index.ts",
		"apps/desktop/native/windows-process-job/src/lib.rs", "scripts/host-channel-coverage.mjs",
	]) assert.equal(usesMacos(file), false, file);
	assert.equal(usesMacos("apps/host/src/main.ts", "apps/desktop/scripts/benchmark-macos-live-capture.mjs"), false);
	assert.equal(JSON.parse(fullCiChanges().host_matrix).include.some((leg) => leg.os === "macos-latest"), true);
});

test("Changes to takeover, profile checks, Host shutdown and the remote desktop service run macOS Host tests", () => {
	const usesMacos = (...files) => {
		const changes = classifyCiChanges(files);
		assert.equal(changes.host_mode, "full", files.join());
		return JSON.parse(changes.host_matrix).include.filter((leg) => leg.os === "macos-latest").length;
	};
	for (const file of [
		"apps/host/src/agent/retirement-coordinator.ts", "apps/host/src/agent/production-cutover.ts",
		"apps/host/src/agent/profile-coexistence.ts", "apps/host/src/finish-host-shutdown.ts",
		"apps/desktop/src/main/host-cutover-launch.ts", "apps/desktop/src/main/profileHandoverLauncher.ts",
		"apps/remote-daemon/src/service/macStandby.ts", "apps/host/src/agent/restart-without-exit-record.test.ts",
	]) assert.ok(HOST_MACOS_TAKEOVER_FILES.has(file), file);
	for (const file of HOST_MACOS_TAKEOVER_FILES) {
		assert.ok(fs.existsSync(path.join(ROOT, file)), file);
		assert.equal(usesMacos("apps/host/src/main.ts", file), HOST_SHARD_COUNTS["macos-latest"], file);
		if (!file.endsWith(".test.ts")) {
			assert.equal(usesMacos(file), HOST_SHARD_COUNTS["macos-latest"], file);
			continue;
		}
		const alone = classifyCiChanges([file]);
		assert.equal(alone.host_mode, "targeted", file);
		assert.deepEqual(JSON.parse(alone.host_targeted_matrix).os, ["ubuntu-latest", "windows-latest", "macos-latest"], file);
	}
	const unrelated = [
		"apps/host/src/agent/linux-production-cutover.ts", "apps/host/src/agent/windows-production-cutover.ts",
		"apps/host/src/agent/hostStopCore.ts", "apps/desktop/src/main/host-ipc-proxy.ts",
		"apps/desktop/src/main/hostWindowRoleCore.ts", "apps/remote-daemon/src/service/windowsStandby.ts",
	];
	for (const file of unrelated) assert.equal(usesMacos(file), 0, file);
	assert.equal(usesMacos(...unrelated), 0);
	assert.deepEqual(
		JSON.parse(classifyCiChanges(["apps/host/src/agent/production-cutover-linux.test.ts"]).host_targeted_matrix).os,
		["ubuntu-latest", "windows-latest"],
	);
});

test("CI selection changes keep runner tests and guards without scheduling unrelated app suites", () => {
	const selector = "scripts/ci-changes.mjs";
	const tests = [
		"scripts/__tests__/test-workspaces.test.mjs",
		"scripts/__tests__/dev-docs-contract.test.mjs",
		"scripts/__tests__/hardcoded-color-audit.test.mjs",
		"scripts/__tests__/host-regressions.test.mjs",
		"scripts/__tests__/test-file-content-guards.test.mjs",
	];
	const runner = readRootScripts()["test:runner"].split(/\s+/);
	for (const file of tests) assert.ok(runner.includes(file), file);
	const expected = {
		...docsOnlyCiChanges(), client: true, runner_full: true, windows_runner_checks: true, verify_guards: true,
	};
	for (const files of [[selector], [selector, ...tests], [".github/workflows/cancel-closed-pr-ci.yml", tests[2]], ...tests.map(file => [file])]) {
		assert.deepEqual(classifyCiChanges(files), expected, files.join());
	}
	for (const file of ["apps/mobile/app/settings.tsx", "apps/host/native/CindyBoot.swift", "apps/desktop/src/main/index.ts", "packages/maker-core/src/index.ts"]) {
		const mixed = { ...classifyCiChanges([file]), client: true, runner_full: true, windows_runner_checks: true, verify_guards: true, guard_workspaces: "" };
		assert.deepEqual(classifyCiChanges([selector, file]), mixed, file);
		assert.deepEqual(classifyCiChanges([file, tests[0]]), mixed, file);
	}
	for (const file of [".github/workflows/ci.yml", "pnpm-lock.yaml", "unknown/ci.mjs"]) {
		assert.deepEqual(classifyCiChanges([selector, file]), fullCiChanges(), file);
	}
	assert.deepEqual(classifyCiChanges([selector], { deletedOrRenamedFiles: [selector] }), fullCiChanges());
});

test("CI ignores main commits merged after the PR event base and keeps the event base when the merge commit is unusable", async () => {
	const [eventBase, mergedMain, prHead, head] = ["a", "b", "c", "d"].map((char) => char.repeat(40));
	const detect = async (commitResponse) => {
		const urls = [];
		const { changes } = await detectCiChanges({
			eventName: "pull_request",
			event: { pull_request: { base: { sha: eventBase }, head: { sha: prHead } } },
			head,
			repository: "makecindy/cindy",
			token: "tok",
			fetchImpl: async (url) => {
				urls.push(url.replace("https://api.github.com/repos/makecindy/cindy/", ""));
				if (url.includes("/git/commits/")) return commitResponse();
				const files = [{ status: "modified", filename: "apps/mobile/app/settings.tsx" }];
				if (url.includes(eventBase)) files.push({ status: "modified", filename: "pnpm-lock.yaml" });
				return { ok: true, json: async () => ({ status: "ahead", files }) };
			},
		});
		return { changes, urls };
	};
	const commit = (...parents) => () => ({ ok: true, json: async () => ({ parents: parents.map((sha) => ({ sha })) }) });

	const merged = await detect(commit(mergedMain, prHead));
	assert.deepEqual(merged.urls, [`git/commits/${head}`, `compare/${mergedMain}...${head}`]);
	assert.equal(merged.changes.host, false);
	assert.equal(merged.changes.desktop_unit_mode, "none");
	assert.equal(merged.changes.mobile_unit, true);

	for (const unusable of [
		commit(mergedMain),
		commit(mergedMain, "e".repeat(40)),
		() => ({ ok: false, status: 404 }),
		() => { throw new Error("network"); },
	]) {
		const fallback = await detect(unusable);
		assert.equal(fallback.urls.at(-1), `compare/${eventBase}...${head}`);
		assert.deepEqual(fallback.changes, fullCiChanges());
	}
});

test("CI compares the event's checked-out candidate, including rename/delete fallbacks, and falls back to full CI", async () => {
	const base = "a".repeat(40), head = "b".repeat(40);
	const pr = {
		eventName: "pull_request",
		event: { pull_request: { number: 13710, base: { sha: base } } },
		head,
		repository: "makecindy/cindy",
		token: "tok",
	};
	const renamed = await detectCiChanges({
		...pr,
		fetchImpl: async (url) => {
			assert.equal(url, `https://api.github.com/repos/makecindy/cindy/compare/${base}...${head}`);
			return {
				ok: true,
				json: async () => ({
					status: "ahead",
					files: [{ status: "renamed", filename: "docs/moved.md", previous_filename: "apps/mobile/src/old.ts" }],
				}),
			};
		},
	});
	assert.equal(renamed.changes.client, true);
	assert.equal(renamed.changes.mobile_unit, true);
	assert.equal(renamed.changes.desktop_unit_mode, "none");
	assert.equal(renamed.changes.host, false);

	const deletedDesktopTest = await detectCiChanges({
		...pr,
		fetchImpl: async () => ({
			ok: true,
			json: async () => ({
				status: "ahead",
				files: [{ status: "removed", filename: "apps/desktop/src/main/__tests__/agentToolPath.test.ts" }],
			}),
		}),
	});
	assert.equal(deletedDesktopTest.changes.desktop_unit_mode, "full");

	for (const data of [
		{ status: "ahead", files: Array.from({ length: 300 }, (_, i) => ({ filename: `docs/${i}.md` })) },
		{ status: "diverged", files: [{ filename: "CONTRIBUTING.md" }] },
		{ status: "ahead", files: [{ status: "renamed", filename: "docs/moved.md" }] },
	]) {
		const compared = await detectCiChanges({ ...pr, fetchImpl: async () => ({ ok: true, json: async () => data }) });
		assert.deepEqual(compared.changes, fullCiChanges());
	}
	const unavailable = await detectCiChanges({ ...pr, fetchImpl: async () => ({ ok: false, status: 500 }) });
	assert.deepEqual(unavailable.changes, fullCiChanges());

	for (const eventName of ["push", "workflow_dispatch"]) {
		let fetched = false;
		const full = await detectCiChanges({
			...pr,
			eventName,
			fetchImpl: async () => { fetched = true; },
		});
		assert.deepEqual(full.changes, fullCiChanges());
		assert.equal(fetched, false);
	}
});

test("Host CI compares PR, merge queue and push ranges without losing deleted paths", () => {
	const base = "a".repeat(40), head = "b".repeat(40);
	for (const [eventName, event] of [
		["pull_request", { pull_request: { base: { sha: base } } }],
		["merge_group", { merge_group: { base_sha: base } }],
		["push", { before: base }],
	]) {
		const result = detectHostChanges({ eventName, event, head, git(command, args) {
			assert.equal(command, "git");
			assert.deepEqual(args, ["diff", "--name-only", "--no-renames", "-z", base, head, "--"]);
			return "apps/host/removed.mjs\0docs/moved file\nname.mjs\0";
		} });
		assert.equal(result.required, true);
		assert.deepEqual(result.files, ["apps/host/removed.mjs", "docs/moved file\nname.mjs"]);
		assert.equal(detectHostChanges({ eventName, event, head, git: () => "apps/mobile/app/index.tsx\0" }).required, false);
	}
});

test("Host CI runs manual or unknown ranges and never treats Git errors as unrelated", () => {
	for (const [eventName, event] of [["workflow_dispatch", {}], ["pull_request", {}], ["push", { before: "0".repeat(40) }]]) {
		assert.equal(detectHostChanges({ eventName, event, git() { assert.fail("absent base"); } }).required, true);
	}
	assert.throws(() => detectHostChanges({ eventName: "push", event: { before: "bad" }, head: "b".repeat(40) }), /complete event base\/head/);
	assert.throws(() => detectHostChanges({ eventName: "push", event: { before: "a".repeat(40) }, head: "b".repeat(40), git() { throw new Error("missing commit"); } }), /missing commit/);
});

const ROOT = path.resolve(fileURLToPath(new URL("../..", import.meta.url)));

test("database CI distinguishes database/runtime inputs from unrelated PRs", () => {
	for (const file of [
		"apps/desktop/drizzle/0145_example.sql",
		"apps/desktop/drizzle/scripts/0145_example.ts",
		"apps/desktop/drizzle/meta/_journal.json",
		"apps/desktop/src/main/localDb/schema.ts",
		"apps/desktop/src/main/localDb/ipc/conversationSearch.ts",
		"apps/desktop/src/main/localDb/__tests__/fixtures/v39.sql",
		"apps/desktop/src/main/__tests__/schemaDriftRepair.test.ts",
		"apps/desktop/src/main/scheduler-host/store.ts",
		"apps/desktop/native/sqlite-vec/win32-x64/vec0.dll",
		"apps/desktop/package.json", "pnpm-lock.yaml", ".github/workflows/ci.yml",
		"scripts/ci-database-tests.mjs", "scripts/test-workspaces.config.mjs",
		"scripts/vitest-database-ci.config.mjs",
	]) assert.equal(needsDatabaseTests([file]), true, file);
	assert.equal(needsDatabaseTests([
		"README.md", "docs/dev-rules/database-and-migrations.md",
		"apps/mobile/app/index.tsx", "apps/desktop/src/renderer/main.tsx",
		"packages/maker-core/src/agents/codex/translator.ts",
		"apps/desktop/src/main/localDbOther/example.ts",
	]), false);
});

test("database CI gates sources outside localDb that DB-tier tests import directly", () => {
	const files = readAllFiles(path.join(ROOT, "apps/desktop")).map(file => `apps/desktop/${file}`);
	const entrypoints = databaseEntrypoints(files, ROOT);
	const changed = "apps/desktop/src/main/git-context/prRefsStore.ts";
	assert.equal(needsDatabaseTests([changed]), false);
	assert.equal(needsDatabaseTests([changed], entrypoints), true);
	assert.equal(needsDatabaseTests(["apps/desktop/src/renderer/main.tsx"], entrypoints), false);
	const runs = databaseTestRuns(ROOT, files, os.tmpdir(), [changed]);
	assert.deepEqual(runs.map(run => run.tier), ["migration", "db", "db-related"]);
	assert.ok(runs[2].pnpmArgs.includes("src/main/git-context/prRefsStore.ts"));
	const desktop = manifest.workspaces.find(workspace => workspace.cwd === "apps/desktop");
	const discordTest = "apps/desktop/src/main/localDb/__tests__/discordContext.test.ts";
	const discordSource = "apps/desktop/src/main/im/discord/context.ts";
	assert.equal(selectFilesForTier(desktop, desktop.tiers.unit, files).includes(discordTest), false);
	assert.equal(selectFilesForTier(desktop, desktop.tiers.db, files).includes(discordTest), true);
	assert.equal(needsDatabaseTests([discordTest], entrypoints), true);
	assert.equal(needsDatabaseTests([discordSource], entrypoints), true);
	const discordRuns = databaseTestRuns(ROOT, files, os.tmpdir(), [discordSource]);
	assert.ok(discordRuns[2].selected.includes(discordTest));
	assert.ok(discordRuns[2].pnpmArgs.includes("src/main/im/discord/context.ts"));
});

test("database CI gates desktop files and shared packages imported directly by localDb sources", () => {
	const files = readAllFiles(path.join(ROOT, "apps/desktop")).map(file => `apps/desktop/${file}`);
	const entrypoints = databaseEntrypoints(files, ROOT);
	const fullDbFiles = databaseTestRuns(ROOT, files, os.tmpdir())[1].selected;

	const sharedPkgSource = "packages/maker-shared/src/agentCapabilities.ts";
	assert.equal(classifyCiChanges([sharedPkgSource]).database_maybe, true);
	assert.equal(needsDatabaseTests([sharedPkgSource], entrypoints), true);
	const sharedPkgRuns = databaseTestRuns(ROOT, files, os.tmpdir(), [sharedPkgSource]);
	assert.deepEqual(sharedPkgRuns.map(run => run.tier), ["migration", "db"]);
	assert.deepEqual(sharedPkgRuns[1].selected, fullDbFiles);

	const aliasedPkgSource = "packages/lizi-mcps/src/index.ts";
	assert.equal(classifyCiChanges([aliasedPkgSource]).database_maybe, true);
	assert.equal(needsDatabaseTests([aliasedPkgSource], entrypoints), true);

	const sharedPkgTest = "packages/maker-shared/src/__tests__/agentCapabilities.test.ts";
	assert.equal(classifyCiChanges([sharedPkgTest]).database_maybe, false);

	const unrelatedPkgSource = "packages/frontmatter/src/index.ts";
	assert.equal(classifyCiChanges([unrelatedPkgSource]).database_maybe, true);
	assert.equal(needsDatabaseTests([unrelatedPkgSource], entrypoints), false);
	assert.equal(needsDatabaseTests(["packages/maker-shared-other/src/index.ts"], entrypoints), false);

	const localDbDep = "apps/desktop/src/shared/botProjectMode.ts";
	assert.equal(classifyCiChanges([localDbDep]).database_maybe, true);
	assert.equal(needsDatabaseTests([localDbDep], entrypoints), true);
	const localDbDepRuns = databaseTestRuns(ROOT, files, os.tmpdir(), [localDbDep]);
	assert.deepEqual(localDbDepRuns.map(run => run.tier), ["migration", "db", "db-related"]);
	assert.ok(localDbDepRuns[2].pnpmArgs.includes("src/shared/botProjectMode.ts"));

	const localDbSource = "apps/desktop/src/main/localDb/conversationSearch.ts";
	assert.equal(classifyCiChanges([localDbSource]).database_maybe, true);
	assert.equal(needsDatabaseTests([localDbSource], entrypoints), true);

	const rendererEntry = "apps/desktop/src/renderer/main.tsx";
	assert.equal(needsDatabaseTests([rendererEntry], entrypoints), false);
});

test("database CI compares each event base to the checked-out head and preserves removed paths", () => {
	const base = "a".repeat(40);
	const head = "b".repeat(40);
	for (const [eventName, event] of [
		["pull_request", { pull_request: { base: { sha: base } } }],
		["merge_group", { merge_group: { base_sha: base } }],
		["push", { before: base }],
	]) {
		const result = detectDatabaseChanges({ eventName, event, head, git(command, args) {
			assert.equal(command, "git");
			assert.deepEqual(args, ["diff", "--name-only", "--no-renames", "-z", base, head, "--"]);
			return "apps/desktop/src/main/localDb/removed.ts\0docs/moved file\nname.ts\0";
		} });
		assert.equal(result.required, true);
		assert.deepEqual(result.files, ["apps/desktop/src/main/localDb/removed.ts", "docs/moved file\nname.ts"]);
	}
	assert.equal(detectDatabaseChanges({ eventName: "push", event: { before: base }, head, git: () => "README.md\0" }).required, false);
});

test("database CI runs conservatively without a base and fails on unusable Git evidence", () => {
	for (const [eventName, event] of [["workflow_dispatch", {}], ["pull_request", {}], ["push", { before: "0".repeat(40) }]]) {
		assert.equal(detectDatabaseChanges({ eventName, event, git() { assert.fail("must not compare an absent base"); } }).required, true);
	}
	assert.throws(() => detectDatabaseChanges({ eventName: "push", event: { before: "bad" }, head: "b".repeat(40) }), /complete event base\/head/);
	assert.throws(() => detectDatabaseChanges({ eventName: "push", event: { before: "a".repeat(40) }, head: "b".repeat(40), git() { throw new Error("missing commit"); } }), /missing commit/);
});

test("database CI detects a real rename out of the DB tree and writes the Actions output", () => {
	const root = fs.mkdtempSync(path.join(os.tmpdir(), "cindy-db-ci-git-"));
	try {
		const git = (...args) => execFileSync("git", args, { cwd: root, encoding: "utf8" }).trim();
		git("init", "--quiet");
		const oldFile = path.join(root, "apps/desktop/src/main/localDb/example.ts");
		fs.mkdirSync(path.dirname(oldFile), { recursive: true });
		fs.writeFileSync(oldFile, "export const fixture = true;\n");
		git("add", ".");
		const commit = () => git("-c", "user.name=CI Fixture", "-c", "user.email=ci-fixture@example.invalid", "-c", "commit.gpgsign=false", "commit", "--quiet", "--no-verify", "-m", "fixture");
		commit();
		const base = git("rev-parse", "HEAD");
		fs.renameSync(oldFile, path.join(root, "renamed.ts"));
		git("add", "--all");
		commit();
		const result = detectDatabaseChanges({ root, eventName: "push", event: { before: base }, head: git("rev-parse", "HEAD") });
		assert.equal(result.required, true);
		assert.ok(result.files.includes("apps/desktop/src/main/localDb/example.ts"));
		assert.ok(result.files.includes("renamed.ts"));
		const eventFile = path.join(root, "event.json");
		const outputFile = path.join(root, "output.txt");
		fs.writeFileSync(eventFile, "{}");
		execFileSync(process.execPath, [path.join(ROOT, "scripts/ci-database-tests.mjs"), "detect"], {
			env: { ...process.env, GITHUB_EVENT_NAME: "workflow_dispatch", GITHUB_EVENT_PATH: eventFile, GITHUB_OUTPUT: outputFile },
		});
		assert.equal(fs.readFileSync(outputFile, "utf8"), "required=true\n");
	} finally {
		fs.rmSync(root, { recursive: true, force: true });
	}
});

test("database CI selects core DB for infrastructure, related DB for sources, and full DB for unknown or removed inputs", () => {
	const files = readAllFiles(path.join(ROOT, "apps/desktop")).map(file => `apps/desktop/${file}`);
	const runs = databaseTestRuns(ROOT, files, os.tmpdir());
	assert.deepEqual(runs.map(run => run.tier), ["migration", "db"]);
	const desktop = manifest.workspaces.find(workspace => workspace.name === "desktop");
	for (const run of runs) {
		assert.deepEqual(run.selected, selectFilesForTier(desktop, desktop.tiers[run.tier], files));
		assert.ok(run.pnpmArgs.includes("--maxWorkers=2"));
		assert.ok(run.pnpmArgs.includes("--reporter=json"));
		assert.equal(run.pnpmArgs.includes("--passWithNoTests"), false);
		assert.equal(run.selected.some(file => file.endsWith("drizzle-proxy-perf.test.ts")), false);
		assert.equal(run.pnpmArgs[2], "exec");
		assert.equal(run.pnpmArgs[3], "vitest");
	}
	assert.ok(runs[0].selected.some(file => file.endsWith("/migrationReplay.test.ts")));
	const migrationFiles = runs[0].selected;
	const fullDbFiles = runs[1].selected;
	for (const changed of [[".github/workflows/ci.yml"], ["pnpm-lock.yaml"], ["apps/desktop/drizzle/0145_example.sql"]]) {
		const core = databaseTestRuns(ROOT, files, os.tmpdir(), changed);
		assert.deepEqual(core.map(run => run.tier), ["migration", "db"]);
		assert.deepEqual(core[0].selected, migrationFiles);
		assert.ok(core[1].selected.length < fullDbFiles.length);
		assert.ok(core[1].selected.every(file => fullDbFiles.includes(file)));
		assert.ok(core[1].selected.includes("apps/desktop/src/main/localDb/__tests__/migrationCompatibility.test.ts"));
		assert.ok(core[1].selected.includes("apps/desktop/src/main/__tests__/betterSqliteFactory.test.ts"));
		assert.equal(core[1].selected.some(file => file.endsWith("/migrationReplay.test.ts")), false);
	}
	for (const changed of [
		"apps/desktop/src/main/localDb/sessionQueries.ts",
		"apps/desktop/src/main/localDb/__tests__/sessionListPagination.test.ts",
	]) {
		const related = databaseTestRuns(ROOT, files, os.tmpdir(), [changed]);
		assert.deepEqual(related.map(run => run.tier), ["migration", "db", "db-related"]);
		assert.deepEqual(related[0].selected, migrationFiles);
		assert.deepEqual(related[2].selected, fullDbFiles);
		const args = related[2].pnpmArgs;
		assert.equal(args[4], "related");
		assert.ok(args.includes(changed.slice("apps/desktop/".length)));
		assert.equal(args[args.indexOf("--config") + 1], path.join(ROOT, "scripts/vitest-database-ci.config.mjs"));
		assert.ok(args.includes("--exclude"));
		assert.ok(args.includes("src/main/localDb/__tests__/drizzle-proxy-perf.test.ts"));
	}
	for (const changed of [
		"apps/desktop/src/main/localDb/removed-source.ts",
		"apps/desktop/src/main/localDb/__tests__/fixtures/schema-v39-orca-workflow.sql",
		"apps/desktop/src/main/localDb/__tests__/fixtures/schemaLeaseChild.ts",
	]) {
		const full = databaseTestRuns(ROOT, files, os.tmpdir(), [changed]);
		assert.deepEqual(full.map(run => run.tier), ["migration", "db"]);
		assert.deepEqual(full[0].selected, migrationFiles);
		assert.deepEqual(full[1].selected, fullDbFiles);
	}
	assert.throws(() => databaseTestRuns(ROOT, [], os.tmpdir()), /matched no tests/);
});

test("database CI requires a supported platform and actual replay evidence, not other passing migrations", () => {
	for (const platform of ["darwin", "win32"]) assert.doesNotThrow(() => requireDatabasePlatform(platform));
	assert.throws(() => requireDatabasePlatform("linux"), /skips on linux/);
	const replay = {
		name: path.join(ROOT, "apps/desktop/src/main/localDb/__tests__/migrationReplay.test.ts"),
		status: "passed", assertionResults: [{ status: "passed" }],
	};
	assert.doesNotThrow(() => assertMigrationReplayRan({ success: true, testResults: [replay] }));
	for (const report of [
		{}, { success: true, testResults: [] },
		{ success: true, testResults: [{ ...replay, name: "otherMigration.test.ts" }] },
		{ success: false, testResults: [replay] },
		{ success: true, testResults: [{ ...replay, assertionResults: [] }] },
		...['pending', 'skipped', 'todo', 'failed'].map(status => ({ success: true, testResults: [{ ...replay, assertionResults: [{ status: "passed" }, { status }] }] })),
	]) assert.throws(() => assertMigrationReplayRan(report), /Migration replay/);
});

function readRootScripts() {
	return JSON.parse(fs.readFileSync(path.join(ROOT, "package.json"), "utf8"))
		.scripts;
}

function readWorkspacePackageJson(cwd) {
	return JSON.parse(fs.readFileSync(path.join(ROOT, cwd, "package.json"), "utf8"));
}

async function waitFor(predicate, message = "condition was not reached") {
	for (let attempt = 0; attempt < 100; attempt += 1) {
		if (predicate()) return;
		await new Promise((resolve) => setImmediate(resolve));
	}
	throw new Error(message);
}

test("parseWorkspacePatterns reads pnpm-workspace.yaml package globs", () => {
	assert.deepEqual(
		parseWorkspacePatterns('packages:\n  - "apps/*"\n  - "packages/*"\n'),
		["apps/*", "packages/*"],
	);
	assert.deepEqual(
		parseWorkspacePatterns('minimumReleaseAgeExclude:\n  - linux\npackages:\n  - "apps/*"\n  - "packages/*"\nnodeLinker: hoisted\nsupportedArchitectures:\n  os:\n    - win32\n  cpu:\n    - x64\n'),
		["apps/*", "packages/*"],
	);
});

test("root unit and all scripts run runner self-tests before workspace sweep", () => {
	const scripts = readRootScripts();
	assert.equal(scripts["test:workspaces"], "node scripts/test-workspaces.mjs");
	assert.match(
		scripts["test:unit"],
		/^pnpm test:runner && node scripts\/test-workspaces\.mjs --tier unit$/,
	);
	assert.equal(
		scripts["test:unit:related"],
		"node scripts/test-workspaces.mjs --tier unit --related",
	);
	assert.match(
		scripts["test:all"],
		/^pnpm test:runner && node scripts\/test-workspaces\.mjs --all$/,
	);
});

test("root db and guard delegate to the workspace runner", () => {
	const scripts = readRootScripts();
	for (const tier of ["integration", "e2e"]) {
		assert.equal(
			scripts[`test:${tier}`],
			`pnpm test:runner && node scripts/test-workspaces.mjs --tier ${tier}`,
		);
	}
	assert.equal(
		scripts["test:git-integration"],
		"pnpm test:runner && node scripts/test-workspaces.mjs --tier git-integration && node --test scripts/__tests__/dev-migration-policy.git-integration.test.ts",
	);
	assert.equal(
		scripts["test:db"],
		"pnpm test:runner && node scripts/test-workspaces.mjs --tier db",
	);
	assert.equal(scripts["test:guard"], "node scripts/test-workspaces.mjs --tier guard");
});

test("client CI owns the complete Desktop Git integration tier", () => {
	const workflow = fs.readFileSync(
		path.join(ROOT, ".github", "workflows", "ci.yml"),
		"utf8",
	).replace(/\r\n/g, "\n");
	const job = workflow.match(/\n  git-integration:\n([\s\S]*)$/);
	assert.ok(job, "client CI must define an independent git-integration job");
	assert.match(job[1], /^    needs: changes$/m);
	assert.match(job[1], /^    if: needs\.changes\.outputs\.git_integration == 'true'$/m);
	assert.match(job[1], /node scripts\/test-workspaces\.mjs --tier git-integration/);
	assert.match(job[1], /node --test scripts\/__tests__\/dev-migration-policy\.git-integration\.test\.ts/);
	assert.doesNotMatch(job[1], /pnpm test:(?:git-integration|runner)/);
	const windowsChecks = workflow.match(/\n  windows-runner-checks:\n([\s\S]*?)(?=\n  [\w-]+:)/);
	assert.ok(windowsChecks);
	assert.match(
		windowsChecks[1],
		/^\s{6}- name: Run Desktop to Host Git snapshot chain\n\s{8}if: needs\.changes\.outputs\.windows_git_checks == 'true'\n\s{8}run: pnpm --dir apps\/desktop exec vitest run --project git-integration src\/main\/maker-host\/__tests__\/hostGitSnapshotChain\.git-integration\.test\.ts --maxWorkers=1$/m,
	);
});

test("client CI no longer builds model-access protocol for consumers", () => {
	const workflow = fs.readFileSync(
		path.join(ROOT, ".github", "workflows", "ci.yml"),
		"utf8",
	).replace(/\r\n/g, "\n");
	assert.doesNotMatch(workflow, /pnpm --filter @cindy\/model-access-protocol build/);
});

test("help groups copyable desktop, binary, and Mobile workflows", async () => {
	const { printHelp } = await import("../help.mjs");
	const lines = [];
	printHelp((line = "") => lines.push(line));
	const output = lines.join("\n");
	const rootScripts = Object.keys(readRootScripts());
	const documentedWorkflowScripts = rootScripts.filter((name) =>
		/^(mobile:xcode|mobile:sim:|mobile:build:(ios|android))/.test(name) ||
		/^(install:(agent-binaries|claude|codex|ripgrep|pi)|update:(vendors|claude|codex|ripgrep|pi))$/.test(name) ||
		/^release:(claude-code|codex|ripgrep)(:arm64|:x64|:win)?$/.test(name),
	);
	assert.deepEqual(
		documentedWorkflowScripts.filter((name) => !output.includes(`pnpm ${name}`)),
		[],
		"pnpm h must include every user-facing Mobile and binary workflow",
	);

	for (const command of [
		"pnpm dev:desktop:remote",
		"pnpm dev:desktop:remote --region=cn",
		"pnpm install:agent-binaries",
		"pnpm mobile:build:ios -- --region cn --execute",
		"pnpm mobile:build:android -- --region cn --execute",
	]) {
		assert.match(output, new RegExp(command.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")));
	}
	assert.ok(lines.some((line) => line.trim() === "pnpm benchmark:desktop-workers -- --workers=1,2,4,8"));
	assert.match(output, /pnpm test:guard/);
});

test("orca workflow unit tier uses its own declared test runner", () => {
	const orcaPackage = readWorkspacePackageJson("packages/orca-workflow");
	const orcaWorkspace = manifest.workspaces.find(
		(workspace) => workspace.cwd === "packages/orca-workflow",
	);
	assert.equal(orcaPackage.scripts.test, "vitest run");
	assert.equal(orcaPackage.devDependencies.vitest, "^3.2.4");
	assert.deepEqual(orcaWorkspace.tiers.unit.command, {
		type: "packageBin",
		bin: "vitest",
		args: ["run", "--pool=threads", "--maxWorkers=1", ...unitTestShardArgs()],
	});
});

test("unit workspace concurrency reserves the full worker budget for heavy workspaces", () => {
	const desktop = manifest.workspaces.find(
		(workspace) => workspace.cwd === "apps/desktop",
	);
	const mobile = manifest.workspaces.find(
		(workspace) => workspace.cwd === "apps/mobile",
	);
	const makerCore = manifest.workspaces.find(
		(workspace) => workspace.cwd === "packages/maker-core",
	);
	assert.equal(desktop.tiers.unit.execution, "exclusive");
	assert.deepEqual(desktop.tiers.unit.command.args, [
		"run",
		`--pool=${desktopUnitPool()}`,
		`--maxWorkers=${desktopUnitWorkerCount()}`,
		...unitTestShardArgs(),
	]);
	assert.equal(desktopUnitWorkerCount(1, {}), 1);
	assert.equal(desktopUnitWorkerCount(4, {}), 4);
	assert.equal(desktopUnitWorkerCount(32, {}), 8);
	assert.equal(desktopUnitWorkerCount(Number.NaN, {}), 1);
	assert.equal(
		desktopUnitWorkerCount(16, { CINDY_VITEST_MAX_WORKERS: "3" }),
		3,
	);
	assert.equal(
		desktopUnitWorkerCount(16, { CI: "true", CINDY_VITEST_MAX_WORKERS: "3" }),
		8,
	);
	assert.equal(mobile.tiers.unit.execution, "exclusive");
	assert.deepEqual(mobile.tiers.unit.command.args, [
		"run",
		"--pool=threads",
		"--maxWorkers=4",
		...unitTestShardArgs(),
	]);
	assert.equal(makerCore.tiers.unit.execution, "exclusive");
	assert.deepEqual(makerCore.tiers.unit.exclude, [
		"**/*.integration.test.ts",
		"**/*.e2e.test.ts",
		"**/*.git-integration.test.ts",
		"src/agents/shared/auto-review-remote-wiring.test.ts",
		"src/agents/pi/__tests__/pi-extra-dirs-prompt.test.ts",
	]);
	assert.deepEqual(makerCore.tiers.unit.command, {
		type: "packageBin",
		bin: "vitest",
		args: [
			"run",
			"--pool=forks",
			`--maxWorkers=${desktopUnitWorkerCount()}`,
			...unitTestShardArgs(),
		],
	});
});

test("real agent integration tests are explicit tiers outside unit", () => {
	const makerCore = manifest.workspaces.find(
		(workspace) => workspace.cwd === "packages/maker-core",
	);
	const piManager = manifest.workspaces.find(
		(workspace) => workspace.cwd === "packages/maker-pi-manager",
	);
	const desktop = manifest.workspaces.find(
		(workspace) => workspace.cwd === "apps/desktop",
	);
	assert.equal(makerCore.tiers.integration.status, "manual");
	assert.equal(makerCore.tiers.integration.execution, "exclusive");
	assert.equal(makerCore.tiers.integration.coverage, "allowlist");
	assert.deepEqual(makerCore.tiers.integration.include, [
		"src/agents/codex/*.integration.test.ts",
		"src/agents/claude-code/__tests__/*.integration.test.ts",
		"src/agents/pi/__tests__/*.integration.test.ts",
	]);
	assert.deepEqual(piManager.tiers.unit.exclude, [
		"src/__tests__/pi-manager.integration.test.ts",
	]);
	assert.deepEqual(piManager.tiers.integration.include, [
		"src/__tests__/pi-manager.integration.test.ts",
	]);
	assert.deepEqual(desktop.tiers.e2e.include, [
		"src/main/maker-host/__tests__/*.e2e.test.ts",
		"src/main/maker-host/__tests__/codexTerraProxy.integration.test.ts",
		"src/main/remote-agent/__tests__/*.e2e.test.ts",
	]);
	const terraProxyTest = "apps/desktop/src/main/maker-host/__tests__/codexTerraProxy.integration.test.ts";
	assert.deepEqual(selectFilesForTier(desktop, desktop.tiers.e2e, [terraProxyTest]), [terraProxyTest]);
	assert.deepEqual(selectFilesForTier(desktop, desktop.tiers.unit, [terraProxyTest]), []);
});

test("desktop e2e tier runs every desktop e2e test file", () => {
	const desktop = manifest.workspaces.find(
		(workspace) => workspace.cwd === "apps/desktop",
	);
	const files = readAllFiles(path.join(ROOT, "apps/desktop")).map(file => `apps/desktop/${file}`);
	const e2eFiles = files.filter((file) => /\.e2e\.test\.tsx?$/.test(file));
	assert.ok(e2eFiles.length > 0);
	assert.deepEqual(
		selectFilesForTier(desktop, desktop.tiers.e2e, files).filter((file) => !file.endsWith("/codexTerraProxy.integration.test.ts")).sort(),
		e2eFiles.sort(),
	);
	assert.deepEqual(selectFilesForTier(desktop, desktop.tiers.unit, e2eFiles), []);
});

test("Pi RPC lifecycle stays in unit while binary resource discovery stays in integration", () => {
	const makerCore = manifest.workspaces.find(
		(workspace) => workspace.cwd === "packages/maker-core",
	);
	const testDir = "packages/maker-core/src/agents/pi/__tests__";
	const files = fs.readdirSync(path.join(ROOT, testDir))
		.filter((file) => file.startsWith("pi-rpc-"))
		.map((file) => `${testDir}/${file}`);
	assert.deepEqual(selectFilesForTier(makerCore, makerCore.tiers.unit, files), [
		`${testDir}/pi-rpc-harness.test.ts`,
	]);
	assert.deepEqual(selectFilesForTier(makerCore, makerCore.tiers.integration, files), [
		`${testDir}/pi-rpc-resource-discovery.integration.test.ts`,
	]);
});

test("unit tier pins an explicit vitest pool, forks only by documented exception", () => {
	const forksByException = [
		...(desktopUnitPool() === "forks" ? ["apps/desktop"] : []),
		"packages/maker-core",
	];
	const unpinned = [];
	const onForks = [];
	for (const workspace of manifest.workspaces) {
		const tier = workspace.tiers?.unit;
		if (!tier || (tier.status !== "required" && tier.status !== "manual"))
			continue;
		if (tier.command?.type !== "packageBin" || tier.command.bin !== "vitest")
			continue;
		const args = tier.command.args ?? [];
		if (args.includes("--pool=forks")) onForks.push(workspace.cwd);
		else if (!args.includes("--pool=threads")) unpinned.push(workspace.cwd);
	}
	assert.deepEqual(unpinned, []);
	assert.deepEqual(onForks.sort(), [...forksByException].sort());
});

test("nodeWebstorageEnabled detects the globals that force the webstorage flag", () => {
	assert.equal(nodeWebstorageEnabled({}), false);
	assert.equal(nodeWebstorageEnabled({ localStorage: undefined }), false);
	assert.equal(nodeWebstorageEnabled({ localStorage: {} }), true);
	assert.equal(
		nodeWebstorageEnabled({ localStorage: Object.create(null) }),
		true,
	);
});

test("desktop unit uses forks on Node 24+ to avoid native finalizer crashes", () => {
	assert.equal(desktopUnitPool("darwin", "24.18.0", false), "forks");
	assert.equal(desktopUnitPool("darwin", "22.23.0", false), "threads");
	assert.equal(desktopUnitPool("win32", "22.23.0", false), "forks");
	assert.equal(desktopUnitPool("darwin", "25.0.0", true), "forks");
});

test("normalizeRelPath makes path matching independent of host path separators", () => {
	assert.equal(
		normalizeRelPath("apps\\desktop\\src\\main\\foo.test.ts"),
		"apps/desktop/src/main/foo.test.ts",
	);
});

test("validateManifestCoverage fails when a pnpm workspace is missing", () => {
	assert.throws(
		() =>
			validateManifestCoverage(
				["apps/desktop", "apps/server"],
				[{ cwd: "apps/desktop" }],
			),
		/Manifest is missing pnpm workspace: apps\/server/,
	);
});

test("discoverTestFiles ignores generated and nested non-workspace directories", () => {
	const files = [
		"packages/orca-workflow/src/__tests__/orca-bridge-mcp.test.ts",
		"packages/orca-workflow/node_modules/@cindy/maker-core/src/session.test.ts",
		"apps/server/release/src/__tests__/ignored.test.ts",
		"apps/desktop/cindy-updater/src/__tests__/ignored.test.ts",
		"apps/server/src/__tests__/services/oss.spec.ts",
		"packages/generated/src/__tests__/ignored.test.ts",
		"apps/desktop/src/renderer/__tests__/automationGeneratedSessions.test.ts",
	];
	assert.deepEqual(discoverTestFiles(files), [
		"packages/orca-workflow/src/__tests__/orca-bridge-mcp.test.ts",
		"apps/server/src/__tests__/services/oss.spec.ts",
		"apps/desktop/src/renderer/__tests__/automationGeneratedSessions.test.ts",
	]);
});

test("isIgnoredFile ignores the git-ignored tmp/ product directory", () => {
	assert.equal(isIgnoredFile("tmp/blocked"), true);
	assert.equal(isIgnoredFile("tmp/nested/deep/file.ts"), true);
	assert.equal(isIgnoredFile("packages/orca-workflow/tmp/x.test.ts"), true);
	assert.equal(isIgnoredFile("packages/tmp-adapter/src/index.ts"), false);
});

test("readAllFiles tolerates an unreadable directory instead of crashing the gate", () => {
	if (process.platform === "win32") return;
	const root = fs.mkdtempSync(path.join(os.tmpdir(), "read-all-files-"));
	try {
		fs.mkdirSync(path.join(root, "src"), { recursive: true });
		fs.writeFileSync(path.join(root, "src", "a.test.ts"), "// ok\n");
		const locked = path.join(root, "tmp", "locked");
		fs.mkdirSync(locked, { recursive: true });
		fs.writeFileSync(path.join(locked, "secret.txt"), "x");
		fs.chmodSync(path.join(root, "tmp", "locked"), 0o000);
		try {
			const files = readAllFiles(root);
			assert.deepEqual(files.map(normalizeRelPath).sort(), ["src/a.test.ts"]);
		} finally {
			fs.chmodSync(path.join(root, "tmp", "locked"), 0o700);
		}
	} finally {
		fs.rmSync(root, { recursive: true, force: true });
	}
});

test("checkTestFiles fails runnable tiers with no selected tests", () => {
	const workspace = { cwd: "packages/orca-workflow", status: "required" };
	const tier = { status: "required", include: ["src/__tests__/**/*.test.ts"] };
	assert.throws(
		() => checkTestFiles(workspace, "unit", tier, []),
		/No tests selected for runnable tier packages\/orca-workflow unit/,
	);
});

test("checkTestFiles skips notApplicable workspace with reason", () => {
	const workspace = {
		cwd: "apps/heartbeat-server",
		status: "notApplicable",
		reason: "No tests yet",
		tiers: {},
	};
	assert.deepEqual(checkTestFiles(workspace, "unit", undefined, []), {
		status: "skipped",
		reason: "No tests yet",
	});
});

test("checkIncludeCoverage catches spec files missed by include patterns", () => {
	const workspace = { cwd: "apps/server", status: "required" };
	const tier = { status: "required", include: ["src/__tests__/**/*.test.ts"] };
	assert.throws(
		() =>
			checkIncludeCoverage(workspace, "unit", tier, [
				"apps/server/src/__tests__/services/oss.spec.ts",
			]),
		/not covered by manifest include\/exclude/,
	);
});

test("checkIncludeCoverage allows explicit allowlist tiers", () => {
	const workspace = { cwd: "apps/desktop", status: "required" };
	const tier = {
		status: "required",
		coverage: "allowlist",
		include: ["src/main/__tests__/directSessionSendGuard.test.ts"],
	};
	assert.doesNotThrow(() =>
		checkIncludeCoverage(workspace, "guard", tier, [
			"apps/desktop/src/main/__tests__/directSessionSendGuard.test.ts",
			"apps/desktop/src/main/__tests__/lifecycle.test.ts",
		]),
	);
});

test("checkIncludeCoverage catches allowlist include patterns that match no tests", () => {
	const workspace = { cwd: "apps/desktop", status: "required" };
	const tier = {
		status: "required",
		coverage: "allowlist",
		include: [
			"src/main/__tests__/directSessionSendGuard.test.ts",
			"src/main/__tests__/makerSendToSessionOrdering.test.ts",
		],
	};
	assert.throws(
		() =>
			checkIncludeCoverage(workspace, "guard", tier, [
				"apps/desktop/src/main/__tests__/directSessionSendGuard.test.ts",
			]),
		/apps\/desktop guard allowlist include matched no tests: src\/main\/__tests__\/makerSendToSessionOrdering\.test\.ts/,
	);
});

test("include patterns match direct and nested test files", () => {
	const workspace = { cwd: "apps/server", status: "required" };
	const tier = {
		status: "required",
		include: ["src/__tests__/**/*.{test,spec}.ts"],
	};
	assert.doesNotThrow(() =>
		checkIncludeCoverage(workspace, "unit", tier, [
			"apps/server/src/__tests__/sessions.test.ts",
			"apps/server/src/__tests__/services/oss.spec.ts",
		]),
	);
});

test("single-level include pattern matches orca workflow test file", () => {
	const workspace = { cwd: "packages/orca-workflow", status: "required" };
	const tier = { status: "required", include: ["src/__tests__/**/*.test.ts"] };
	assert.doesNotThrow(() =>
		checkIncludeCoverage(workspace, "unit", tier, [
			"packages/orca-workflow/src/__tests__/orca-bridge-mcp.test.ts",
		]),
	);
});

test("desktop unit excludes integration, migration, direct db-tier, and source-contract guard tests while keeping normal unit tests", () => {
	const workspace = { cwd: "apps/desktop", status: "required" };
	const tier = {
		status: "required",
		exclude: [
			"**/*.git-integration.test.ts",
			"**/*.integration.test.ts",
			"**/*.e2e.test.ts",
			"src/main/localDb/**",
			"src/main/__tests__/*Migration.test.ts",
			"src/main/__tests__/schemaDriftRepair.test.ts",
			"src/main/__tests__/betterSqliteFactory.test.ts",
			"src/main/__tests__/*LocalSessions.test.ts",
			"src/main/__tests__/codexHistoryPromptInit.test.ts",
			"src/main/__tests__/orcaStaleIndexCleanup.test.ts",
			"src/main/scheduler-host/__tests__/*.db.test.ts",
			"src/main/__tests__/directSessionSendGuard.test.ts",
			"src/main/__tests__/makerSendToSessionOrdering.test.ts",
			"src/main/__tests__/authCaptchaIpcSecurity.test.ts",
			"**/*.bench.ts",
		],
	};
	assert.deepEqual(
		selectFilesForTier(workspace, tier, [
			"apps/desktop/src/main/git-review/__tests__/stageOps.git-integration.test.ts",
			"apps/desktop/src/main/localDb/ipc/messages.test.ts",
			"apps/desktop/src/main/__tests__/sessionWorkspaceKindMigration.test.ts",
			"apps/desktop/src/main/__tests__/codexProjectlessMigration.test.ts",
			"apps/desktop/src/main/__tests__/schemaDriftRepair.test.ts",
			"apps/desktop/src/main/__tests__/betterSqliteFactory.test.ts",
			"apps/desktop/src/main/__tests__/codexLocalSessions.test.ts",
			"apps/desktop/src/main/__tests__/claudeLocalSessions.test.ts",
			"apps/desktop/src/main/__tests__/codexHistoryPromptInit.test.ts",
			"apps/desktop/src/main/__tests__/orcaStaleIndexCleanup.test.ts",
			"apps/desktop/src/main/scheduler-host/__tests__/storage.db.test.ts",
			"apps/desktop/src/main/scheduler-host/__tests__/storage.test.ts",
			"apps/desktop/src/main/__tests__/directSessionSendGuard.test.ts",
			"apps/desktop/src/main/__tests__/makerSendToSessionOrdering.test.ts",
			"apps/desktop/src/main/__tests__/authCaptchaIpcSecurity.test.ts",
			"apps/desktop/src/main/__tests__/lifecycle.test.ts",
		]),
		[
			"apps/desktop/src/main/scheduler-host/__tests__/storage.test.ts",
			"apps/desktop/src/main/__tests__/lifecycle.test.ts",
		],
	);
});

test("desktop real-Git coverage is an explicit coordinated tier outside default unit", () => {
	const desktopPackage = readWorkspacePackageJson("apps/desktop");
	const desktop = manifest.workspaces.find(
		(workspace) => workspace.cwd === "apps/desktop",
	);
	const tier = desktop.tiers["git-integration"];

	assert.equal(tier.status, "manual");
	assert.equal(tier.execution, "exclusive");
	assert.equal(tier.coverage, "allowlist");
	assert.deepEqual(tier.include, ["src/main/**/*.git-integration.test.ts"]);
	assert.deepEqual(tier.command, {
		type: "packageBin",
		bin: "vitest",
		args: ["run", `--maxWorkers=${desktopUnitWorkerCount()}`],
	});
	assert.match(
		desktopPackage.scripts["test:git-integration"],
		/test-workspaces\.mjs --tier git-integration/,
	);

	const files = [
		"apps/desktop/src/main/git-review/__tests__/stageOps.git-integration.test.ts",
		"apps/desktop/src/main/__tests__/gitSnapshotService.git-integration.test.ts",
		"apps/desktop/src/main/maker-ipc/__tests__/botGroupWorkDir.git-integration.test.ts",
		"apps/desktop/src/main/git-review/__tests__/gitReviewSmoke.test.ts",
	];
	assert.deepEqual(selectFilesForTier(desktop, desktop.tiers.unit, files), [
		"apps/desktop/src/main/git-review/__tests__/gitReviewSmoke.test.ts",
	]);
	assert.deepEqual(selectFilesForTier(desktop, tier, files), files.slice(0, 3));
	const chainDir = "apps/desktop/src/main/maker-host/__tests__";
	const chainFiles = fs.readdirSync(path.join(ROOT, chainDir))
		.filter((file) => file.startsWith("hostGitSnapshotChain.") && file.endsWith(".test.ts"))
		.map((file) => `${chainDir}/${file}`);
	assert.equal(chainFiles.length, 1);
	assert.deepEqual(selectFilesForTier(desktop, desktop.tiers.unit, chainFiles), []);
	assert.deepEqual(selectFilesForTier(desktop, tier, chainFiles), chainFiles);
});

test("Desktop collects its Git smoke once in a drained worker pool and preserves shards", async () => {
	const { createVitest } = await import("vitest/node");
	const ctx = await createVitest("test", {
		root: path.join(ROOT, "apps/desktop"), watch: false,
	}, { server: { watch: null } });
	try {
		const specs = await ctx.globTestSpecifications([
			"src/main/git-review/__tests__/gitReviewSmoke.test.ts",
			"src/main/maker-ipc/__tests__/botGroupWorkDir.test.ts",
			"src/main/maker-ipc/__tests__/botGroupWorkDir.git-integration.test.ts",
		]);
		assert.equal(specs.length, 3);
		const smoke = specs.find((spec) => spec.moduleId.endsWith("/gitReviewSmoke.test.ts"));
		const unit = specs.find((spec) => spec.moduleId.endsWith("/botGroupWorkDir.test.ts"));
		assert.equal(smoke.project.config.poolOptions.forks.singleFork, true);
		assert.equal(smoke.project.config.poolOptions.threads.singleThread, true);
		assert.equal(smoke.project.config.pool, unit.project.config.pool);
		assert.equal(smoke.project.config.sequence.groupOrder, unit.project.config.sequence.groupOrder);
		assert.equal(unit.project.name, "standard");
		assert.equal(specs.find((spec) => spec.moduleId.endsWith("/botGroupWorkDir.git-integration.test.ts")).project.name, "git-integration");
		const sequencer = new ctx.config.sequence.sequencer(ctx);
		const shards = [];
		for (let index = 1; index <= 8; index++) {
			ctx.config.shard = { index, count: 8 };
			shards.push(...await sequencer.shard(specs));
		}
		assert.deepEqual(shards.map((spec) => spec.moduleId).sort(), specs.map((spec) => spec.moduleId).sort());
	} finally {
		await ctx.close();
	}
});

test("maker-core real-Git worktree matrix is an explicit tier outside default unit", () => {
	const makerCore = manifest.workspaces.find(
		(workspace) => workspace.cwd === "packages/maker-core",
	);
	const tier = makerCore.tiers["git-integration"];

	assert.equal(tier.status, "manual");
	assert.equal(tier.coverage, "allowlist");
	assert.deepEqual(tier.include, ["src/**/*.git-integration.test.ts"]);
	assert.deepEqual(tier.command, {
		type: "packageBin",
		bin: "vitest",
		args: ["run", "--maxWorkers=1"],
	});
	assert.ok(makerCore.tiers.unit.exclude.includes("**/*.git-integration.test.ts"));

	const files = [
		"packages/maker-core/src/memory/scope-resolver.git-integration.test.ts",
		"packages/maker-core/src/memory/scope-resolver.test.ts",
	];
	assert.deepEqual(selectFilesForTier(makerCore, makerCore.tiers.unit, files), [
		"packages/maker-core/src/memory/scope-resolver.test.ts",
	]);
	assert.deepEqual(selectFilesForTier(makerCore, tier, files), files.slice(0, 1));
});

test("desktop guard selects source-contract tests only", () => {
	const workspace = manifest.workspaces.find(
		(candidate) => candidate.cwd === "apps/desktop",
	);
	const tier = workspace.tiers.guard;
	assert.equal(tier.status, "required");
	assert.equal(tier.coverage, "allowlist");
	for (const file of tier.include) {
		assert.ok(
			fs.existsSync(path.join(ROOT, workspace.cwd, file)),
			`guard allowlist entry does not exist: ${file}`,
		);
		assert.ok(
			workspace.tiers.unit.exclude.includes(file),
			`guard file must be excluded from desktop unit: ${file}`,
		);
	}
	assert.deepEqual(
		selectFilesForTier(workspace, tier, [
			"apps/desktop/src/main/plugin-oauth/__tests__/runtimePrompt.test.ts",
			"apps/desktop/src/main/__tests__/directSessionSendGuard.test.ts",
			"apps/desktop/src/main/__tests__/makerSendToSessionOrdering.test.ts",
			"apps/desktop/src/main/__tests__/authCaptchaIpcSecurity.test.ts",
			"apps/desktop/src/main/cindy-brain/__tests__/ghostIpcSenderTrust.test.ts",
			"apps/desktop/src/main/__tests__/lifecycle.test.ts",
			"apps/desktop/src/main/localDb/ipc/messages.test.ts",
		]),
		[
			"apps/desktop/src/main/plugin-oauth/__tests__/runtimePrompt.test.ts",
			"apps/desktop/src/main/__tests__/directSessionSendGuard.test.ts",
			"apps/desktop/src/main/__tests__/makerSendToSessionOrdering.test.ts",
			"apps/desktop/src/main/__tests__/authCaptchaIpcSecurity.test.ts",
			"apps/desktop/src/main/cindy-brain/__tests__/ghostIpcSenderTrust.test.ts",
		],
	);
});

test("manifest reasons use current local-test terminology", () => {
	const manifestText = JSON.stringify(manifest);
	assert.doesNotMatch(manifestText, /Phase 1/);
	assert.doesNotMatch(manifestText, /uses Electron and DB worker setup/);

});

test("desktop DB tiers are explicit manual tiers outside test:all", () => {
	const desktopPackage = readWorkspacePackageJson("apps/desktop");
	const desktop = manifest.workspaces.find(
		(workspace) => workspace.cwd === "apps/desktop",
	);
	assert.equal(desktop.tiers.db.status, "manual");
	assert.equal(desktop.tiers.db.coverage, "allowlist");
	assert.deepEqual(desktop.tiers.db.command, {
		type: "packageBin",
		bin: "vitest",
		args: ["run"],
	});
	assert.match(
		desktop.tiers.db.include.join("\n"),
		/src\/main\/scheduler-host\/__tests__\/\*\.db\.test\.ts/,
	);
	assert.match(desktopPackage.scripts["test:db"], /test-workspaces\.mjs --tier db/);
	assert.doesNotMatch(desktopPackage.scripts["test:db"], /test:db-proxy-perf/);
	assert.equal(desktop.tiers.migration.status, "manual");
	assert.deepEqual(desktop.tiers.migration.command, {
		type: "packageBin",
		bin: "vitest",
		args: ["run"],
	});
	assert.equal(desktop.tiers["db-perf"].status, "manual");
	assert.deepEqual(desktop.tiers["db-perf"].command, {
		type: "packageScript",
		script: "test:db-proxy-perf",
	});
});

test("validateManifest rejects invalid status and missing reason", () => {
	assert.throws(
		() => validateManifest([{ cwd: "x", status: "invalid", tiers: {} }]),
		/has invalid status/,
	);
	assert.throws(
		() =>
			validateManifest([
				{
					cwd: "x",
					status: "required",
					tiers: { unit: { status: "invalid" } },
				},
			]),
		/unit has invalid status/,
	);
	assert.throws(
		() => validateManifest([{ cwd: "x", status: "notApplicable", tiers: {} }]),
		/requires reason/,
	);
	assert.throws(
		() =>
			validateManifest([
				{
					cwd: "x",
					status: "required",
					tiers: { unit: { status: "required" } },
				},
			]),
		/requires command/,
	);
	assert.throws(
		() =>
			validateManifest([
				{
					cwd: "x",
					status: "required",
					tiers: {
						unit: {
							status: "required",
							command: { type: "packageScript", script: "test" },
							execution: "parallel-ish",
						},
					},
				},
			]),
		/invalid execution mode/,
	);
	assert.throws(
		() =>
			validateManifest([
				{
					cwd: "x",
					status: "required",
					tiers: {
						unit: {
							status: "required",
							coverage: "invalid",
							command: { type: "packageScript", script: "test" },
						},
					},
				},
			]),
		/unit has invalid coverage mode/,
	);
	assert.throws(
		() =>
			validateManifest([
				{
					cwd: "x",
					status: "required",
					tiers: {
						guard: {
							status: "required",
							coverage: "allowlist",
							command: { type: "packageScript", script: "test" },
						},
					},
				},
			]),
		/guard allowlist coverage requires include patterns/,
	);
	assert.throws(
		() =>
			validateManifest([
				{
					cwd: "x",
					status: "required",
					tiers: {
						db: {
							status: "manual",
							reason: "Runs explicitly",
						},
					},
				},
			]),
		/x db requires command/,
	);
});

test("validateManifest rejects runnable tiers on non-required workspaces", () => {
	assert.throws(
		() =>
			validateManifest([
				{
					cwd: "packages/x",
					status: "notApplicable",
					reason: "No tests yet",
					tiers: {
						unit: {
							status: "required",
							command: { type: "packageScript", script: "test" },
						},
					},
				},
			]),
		/packages\/x unit cannot be runnable when workspace status is notApplicable/,
	);
});

test("planRuns rejects desktop unit if it directly uses package test script", () => {
	const workspaces = [
		{
			cwd: "apps/desktop",
			status: "required",
			tiers: {
				unit: {
					status: "required",
					command: { type: "packageScript", script: "test" },
				},
			},
		},
	];
	assert.throws(
		() => planRuns(workspaces, { tier: "unit" }),
		/desktop unit cannot use package test script/,
	);
});

test("planRuns skips deferred tiers and includes required tiers", () => {
	const workspaces = [
		{
			cwd: "apps/desktop",
			status: "required",
			tiers: {
				unit: {
					status: "required",
					command: { type: "packageBin", bin: "vitest", args: ["run"] },
				},
				db: { status: "deferred", reason: "later", existingScript: "test:db" },
			},
		},
	];
	assert.equal(planRuns(workspaces, { tier: "unit" }).length, 1);
	assert.equal(planRuns(workspaces, { tier: "db" }).length, 0);
});

test("planRuns includes manual tiers only for explicit tier runs", () => {
	const workspaces = [
		{
			cwd: "apps/desktop",
			status: "required",
			tiers: {
				unit: {
					status: "required",
					command: { type: "packageBin", bin: "vitest", args: ["run"] },
				},
				db: {
					status: "manual",
					reason: "Runs explicitly",
					command: { type: "packageScript", script: "test:db" },
				},
			},
		},
	];
	assert.equal(planRuns(workspaces, { tier: "db" }).length, 1);
	assert.equal(planRuns(workspaces, { tier: "db", explicit: false }).length, 0);
});

test("planRuns keeps required guard tiers from competing with the typed-send scan", async () => {
	const runs = planRuns(manifest.workspaces, { tier: "guard" });
	assert.deepEqual(
		runs.map((run) => [run.workspace.cwd, run.tier]),
		[
			["apps/desktop", "guard"],
			["apps/mobile", "guard"],
			["packages/maker-core", "guard"],
		],
	);
	let active = 0;
	await runWithExclusiveBarriers(runs, 2, async (run) => {
		assert.equal(active, 0, "Desktop's runtime guard must have the workspace budget");
		active += 1;
		await Promise.resolve();
		active -= 1;
		if (run.workspace.cwd === "apps/desktop") {
			assert.ok(run.tierConfig.command.args.includes("--maxWorkers=1"),
				"other Desktop guards must not compete with the TypeScript Program");
		}
	});
});

test("filterRunsByWorkspace selects by manifest name or cwd and supports exclude", () => {
	const runs = planRuns(manifest.workspaces, { tier: "unit" });
	assert.deepEqual(
		filterRunsByWorkspace(runs, { workspaces: ["desktop"] }).map(
			(run) => run.workspace.cwd,
		),
		["apps/desktop"],
	);
	assert.deepEqual(
		filterRunsByWorkspace(runs, {
			workspaces: ["apps/desktop", "mobile"],
			excludeWorkspaces: ["desktop"],
		}).map((run) => run.workspace.cwd),
		["apps/mobile"],
	);
});

test("expandWorkspacePatterns supports nested roots and excludes standalone packages", () => {
	const root = fs.mkdtempSync(path.join(os.tmpdir(), "workspace-patterns-"));
	try {
		const pkg = path.join(root, "vendor", "protocols", "protocol-a");
		fs.mkdirSync(pkg, { recursive: true });
		fs.writeFileSync(path.join(pkg, "package.json"), '{"name":"protocol-a"}\n');
		assert.deepEqual(expandWorkspacePatterns(root, ["vendor/protocols/*"]), [
			"vendor/protocols/protocol-a",
		]);
		const docs = path.join(root, "apps", "docs");
		fs.mkdirSync(docs, { recursive: true });
		fs.writeFileSync(path.join(docs, "package.json"), '{"name":"docs"}\n');
		const patterns = parseWorkspacePatterns(
			"packages:\n  - apps/*\n  - '!apps/docs'\n  - vendor/protocols/*\n",
		);
		assert.deepEqual(expandWorkspacePatterns(root, patterns), [
			"vendor/protocols/protocol-a",
		]);
	} finally {
		fs.rmSync(root, { recursive: true, force: true });
	}
});

test("parseCliOptions rejects --tier without a value", () => {
	assert.throws(
		() => parseCliOptions(["--tier"]),
		/--tier requires a value/,
	);
	assert.deepEqual(parseCliOptions([]), {
		all: false,
		tier: "unit",
		workspaces: [],
		excludeWorkspaces: [],
		workspaceConcurrency: undefined,
		lock: false,
		noLock: false,
		related: false,
	});
});

test("parseCliOptions supports workspace include and exclude selectors", () => {
	assert.deepEqual(
		parseCliOptions([
			"--tier",
			"unit",
			"--workspace",
			"desktop,apps/server",
			"--workspace",
			"@cindy/maker-core",
			"--exclude-workspace",
			"packages/orca-workflow",
		]),
		{
			all: false,
			tier: "unit",
			workspaces: ["desktop", "apps/server", "@cindy/maker-core"],
			excludeWorkspaces: ["packages/orca-workflow"],
			workspaceConcurrency: undefined,
			lock: false,
			noLock: false,
			related: false,
		},
	);
	assert.deepEqual(parseWorkspaceSelectorValue(" desktop, apps/server "), [
		"desktop",
		"apps/server",
	]);
	assert.throws(
		() => parseCliOptions(["--workspace", ","]),
		/--workspace requires a value/,
	);
});

test("workspace concurrency defaults to a bounded CPU count and accepts both CLI forms", () => {
	assert.equal(defaultWorkspaceConcurrency(1), 1);
	assert.equal(defaultWorkspaceConcurrency(2), 2);
	assert.equal(defaultWorkspaceConcurrency(32), 4);
	assert.equal(defaultWorkspaceConcurrency(Number.NaN), 1);
	assert.equal(parseWorkspaceConcurrency("8"), 8);
	assert.equal(
		parseCliOptions(["--workspace-concurrency", "3"]).workspaceConcurrency,
		3,
	);
	assert.equal(
		parseCliOptions(["--", "--workspace-concurrency=2"]).workspaceConcurrency,
		2,
	);
	for (const value of ["0", "-1", "1.5", "nope", "999999999999999999999"]) {
		assert.throws(
			() => parseWorkspaceConcurrency(value),
			/requires a positive integer/,
		);
	}
	assert.throws(
		() => parseCliOptions(["--workspace-concurrency"]),
		/requires a positive integer/,
	);
	assert.equal(parseCliOptions(["--lock"]).lock, true);
	assert.equal(parseCliOptions(["--no-lock"]).noLock, true);
	assert.throws(() => parseCliOptions(["--lock", "--no-lock"]), /cannot be combined/);
	assert.equal(parseCliOptions(["--related"]).related, true);
	assert.throws(
		() => parseCliOptions(["--related", "--all"]),
		/--related cannot be combined with --all/,
	);
});

test("unit CI shard arguments cover valid halves and reject malformed input", () => {
	assert.deepEqual(unitTestShardArgs(""), []);
	assert.deepEqual(unitTestShardArgs(" 1/2 "), ["--shard=1/2"]);
	assert.deepEqual(unitTestShardArgs("2/2"), ["--shard=2/2"]);
	for (const value of ["1", "0/2", "3/2", "1/0", "a/b"]) {
		assert.throws(() => unitTestShardArgs(value), /XDT_UNIT_TEST_SHARD/);
	}
});

test("cross-worktree locking is opt-in via --lock or CINDY_TEST_GATE_LOCK, with CI and --no-lock taking precedence", () => {
	assert.equal(TEST_GATE_LOCK_ENV, "CINDY_TEST_GATE_LOCK");
	for (const disabledValue of [undefined, "", "   ", "0", "false", "FALSE", "False", " false "]) {
		const env = disabledValue === undefined ? {} : { [TEST_GATE_LOCK_ENV]: disabledValue };
		assert.equal(isTestGateLockEnvEnabled(env), false, `disabledValue=${String(disabledValue)}`);
		assert.equal(shouldUseTestGateLock({ tier: "unit", env }), false);
		assert.equal(shouldUseTestGateLock({ all: true, env }), false);
		assert.equal(shouldUseTestGateLock({ tier: "unit", lock: true, env }), true);
	}
	for (const enabledValue of ["1", " 1 ", "true", "TRUE", "yes"]) {
		const env = { [TEST_GATE_LOCK_ENV]: enabledValue };
		assert.equal(isTestGateLockEnvEnabled(env), true, `enabledValue=${enabledValue}`);
		for (const tier of ["unit", "db", "git-integration", "integration", "e2e"]) {
			assert.equal(shouldUseTestGateLock({ tier, env }), true);
		}
		assert.equal(shouldUseTestGateLock({ all: true, env }), true);
		assert.equal(shouldUseTestGateLock({ tier: "guard", env }), false);
	}
	for (const tier of ["unit", "db", "git-integration", "integration", "e2e"]) {
		assert.equal(shouldUseTestGateLock({ tier, env: {} }), false);
		assert.equal(shouldUseTestGateLock({ tier, lock: true, env: {} }), true);
	}
	assert.equal(shouldUseTestGateLock({ all: true, env: {} }), false);
	assert.equal(shouldUseTestGateLock({ all: true, lock: true, env: {} }), true);
	assert.equal(shouldUseTestGateLock({ tier: "guard", lock: true, env: {} }), false);
	assert.equal(shouldUseTestGateLock({ lock: true, noLock: true, env: {} }), false);
	assert.equal(
		shouldUseTestGateLock({ noLock: true, env: { [TEST_GATE_LOCK_ENV]: "1" } }),
		false,
	);
	for (const env of [
		{ CI: "1" },
		{ CI: "true" },
		{ GITHUB_ACTIONS: "true" },
		{ CI: "1", [TEST_GATE_LOCK_ENV]: "1" },
		{ CI: "true", [TEST_GATE_LOCK_ENV]: "1" },
		{ GITHUB_ACTIONS: "true", [TEST_GATE_LOCK_ENV]: "1" },
	]) {
		assert.equal(shouldUseTestGateLock({ lock: true, env }), false);
		assert.equal(shouldUseTestGateLock({ env }), false);
	}
	assert.equal(shouldUseTestGateLock({ lock: true, env: { CI: "false" } }), true);
	assert.equal(
		shouldUseTestGateLock({ env: { CI: "false", [TEST_GATE_LOCK_ENV]: "1" } }),
		true,
	);
});

test("test gate lock identity is stable per clone and normalizes Windows case", () => {
	assert.equal(
		testGateLockIdentity("C:\\Repo\\.git", "win32"),
		testGateLockIdentity("c:\\repo\\.git", "win32"),
	);
	assert.notEqual(
		testGateLockIdentity("/repo-a/.git", "linux"),
		testGateLockIdentity("/repo-b/.git", "linux"),
	);
});

test("test gate common-dir resolver joins worktrees from one clone without joining separate roots", async () => {
	const root = fs.mkdtempSync(path.join(os.tmpdir(), "test-gate-common-dir-"));
	try {
		const commonDir = path.join(root, "common.git");
		const firstGitDir = path.join(commonDir, "worktrees", "first");
		const secondGitDir = path.join(commonDir, "worktrees", "second");
		const firstWorktree = path.join(root, "first");
		const secondWorktree = path.join(root, "second");
		const separateRoot = path.join(root, "separate");
		for (const directory of [
			firstGitDir,
			secondGitDir,
			firstWorktree,
			secondWorktree,
			separateRoot,
		]) {
			fs.mkdirSync(directory, { recursive: true });
		}
		fs.writeFileSync(path.join(firstWorktree, ".git"), `gitdir: ${firstGitDir}\n`);
		fs.writeFileSync(
			path.join(secondWorktree, ".git"),
			`gitdir: ${secondGitDir}\n`,
		);
		for (const gitDir of [firstGitDir, secondGitDir]) {
			fs.writeFileSync(path.join(gitDir, "commondir"), "../..\n");
		}

		const firstResolved = await resolveTestGateCommonDir(firstWorktree);
		const secondResolved = await resolveTestGateCommonDir(secondWorktree);
		const separateResolved = await resolveTestGateCommonDir(separateRoot);
		assert.equal(firstResolved, secondResolved);
		assert.notEqual(firstResolved, separateResolved);
	} finally {
		fs.rmSync(root, { recursive: true, force: true });
	}
});

test("test gate lock decision prefers an existing owner over an earlier free port", () => {
	const owner = { pid: 42, tier: "unit", cwd: "/repo/worktree-a" };
	assert.deepEqual(
		decideTestGateLock([
			{ port: 50_000, result: "available" },
			{ port: 50_001, result: "owner", owner },
		]),
		{ type: "wait", owner },
	);
	assert.deepEqual(
		decideTestGateLock([
			{ port: 50_000, result: "collision" },
			{ port: 50_001, result: "available" },
		]),
		{ type: "acquire", port: 50_001 },
	);
	assert.deepEqual(
		decideTestGateLock([{ port: 50_000, result: "collision" }]),
		{ type: "unavailable" },
	);
	assert.equal(classifyTestGateLockProbeError("ECONNREFUSED"), "available");
	assert.equal(classifyTestGateLockProbeError("ETIMEDOUT"), "collision");
});

test("test gate lock rejects invalid port counts before deriving candidates", async () => {
	for (const lockPortCount of [0, -1, 1.5, Number.NaN]) {
		await assert.rejects(
			() =>
				acquireTestGateLock({
					repoRoot: "unused",
					owner: { pid: 99, tier: "unit", cwd: "unused" },
					lockPortCount,
				}),
			/lockPortCount must be a positive integer/,
		);
	}
});

test("test gate lock reports the holder, waits, and acquires after release", async () => {
	const root = fs.mkdtempSync(path.join(os.tmpdir(), "test-gate-lock-"));
	let probeRound = 0;
	let now = 0;
	let listenedPort;
	const output = [];
	try {
		const lock = await acquireTestGateLock({
			repoRoot: root,
			owner: { pid: 99, tier: "db", cwd: root },
			timeoutMs: 1_000,
			retryDelayMs: 100,
			now: () => now,
			sleep: async (durationMs) => {
				now += durationMs;
			},
			probeCandidatesImpl: async (ports) => {
				probeRound += 1;
				if (probeRound === 1) {
					return [
						{ port: ports[0], result: "available" },
						{
							port: ports[1],
							result: "owner",
							owner: {
								pid: 42,
								tier: "unit",
								cwd: "/repo/worktree-a",
							},
						},
					];
				}
				return [{ port: ports[0], result: "available" }];
			},
			listenImpl: async (port) => {
				listenedPort = port;
				return { port, release: async () => {} };
			},
			output: (message) => output.push(message),
		});
		assert.equal(probeRound, 2);
		assert.equal(lock.port, listenedPort);
		assert.match(output.join("\n"), /pid 42, tier unit, cwd \/repo\/worktree-a/);
		await lock.release();
	} finally {
		fs.rmSync(root, { recursive: true, force: true });
	}
});

const REAL_LOCK_WAIT_WINDOW_MS = 30_000;
const REAL_LOCK_ACQUIRE_TIMEOUT_MS = 60_000;
const REAL_LOCK_TEST_PORT_START = 10_000;
const REAL_LOCK_TEST_PORT_COUNT = 30_000;
const REAL_LOCK_TEST_PORT_STRIDE = 997;

function raceWithDeadline(candidates, deadlineMs, deadlineValue) {
	let timer;
	const deadline = new Promise((resolve) => {
		timer = setTimeout(() => resolve(deadlineValue), deadlineMs);
	});
	return Promise.race([...candidates, deadline]).finally(() => {
		clearTimeout(timer);
	});
}

test("two real test gate lock holders serialize after a probe resets its connection", async () => {
	const root = fs.mkdtempSync(path.join(os.tmpdir(), "test-gate-real-lock-"));
	let firstLock;
	let secondLockPromise;
	let reportWaiting;
	const waiting = new Promise((resolve) => {
		reportWaiting = resolve;
	});
	try {
		firstLock = await acquireTestGateLock({
			repoRoot: root,
			owner: { pid: 41, tier: "unit", cwd: path.join(root, "first") },
			lockPortStart: REAL_LOCK_TEST_PORT_START,
			lockPortCount: REAL_LOCK_TEST_PORT_COUNT,
			lockPortStride: REAL_LOCK_TEST_PORT_STRIDE,
			output: () => {},
		});
		await new Promise((resolve, reject) => {
			const probe = net.createConnection({ host: "127.0.0.1", port: firstLock.port });
			probe.once("error", reject);
			probe.once("connect", () => probe.resetAndDestroy());
			probe.once("close", resolve);
		});
		secondLockPromise = acquireTestGateLock({
			repoRoot: root,
			owner: { pid: 42, tier: "db", cwd: path.join(root, "second") },
			lockPortStart: REAL_LOCK_TEST_PORT_START,
			lockPortCount: REAL_LOCK_TEST_PORT_COUNT,
			lockPortStride: REAL_LOCK_TEST_PORT_STRIDE,
			timeoutMs: REAL_LOCK_ACQUIRE_TIMEOUT_MS,
			retryDelayMs: 10,
			output: reportWaiting,
		});
		secondLockPromise.catch(() => {});

		const outcome = await raceWithDeadline(
			[waiting.then(() => "waiting"), secondLockPromise.then(() => "acquired")],
			REAL_LOCK_WAIT_WINDOW_MS,
			"timed-out",
		);
		assert.equal(outcome, "waiting");

		await firstLock.release();
		firstLock = undefined;
		const secondLock = await secondLockPromise;
		assert.ok(secondLock.port >= REAL_LOCK_TEST_PORT_START);
		assert.ok(
			secondLock.port < REAL_LOCK_TEST_PORT_START + REAL_LOCK_TEST_PORT_COUNT,
		);
	} finally {
		await firstLock?.release();
		await secondLockPromise?.then(
			(lock) => lock.release(),
			() => {},
		);
		fs.rmSync(root, { recursive: true, force: true });
	}
});

test("test gate lock skips ports denied at bind time", async () => {
	const root = fs.mkdtempSync(path.join(os.tmpdir(), "test-gate-bind-denied-"));
	const attemptedPorts = [];
	try {
		const lock = await acquireTestGateLock({
			repoRoot: root,
			owner: { pid: 99, tier: "unit", cwd: root },
			probeCandidatesImpl: async (ports) =>
				ports.map((port) => ({ port, result: "available" })),
			listenImpl: async (port) => {
				attemptedPorts.push(port);
				if (attemptedPorts.length === 1) {
					throw Object.assign(new Error("bind denied"), { code: "EACCES" });
				}
				return { port, release: async () => {} };
			},
			output: () => {},
		});

		assert.equal(attemptedPorts.length, 2);
		assert.notEqual(attemptedPorts[0], attemptedPorts[1]);
		assert.equal(lock.port, attemptedPorts[1]);
		await lock.release();
	} finally {
		fs.rmSync(root, { recursive: true, force: true });
	}
});

test("test gate lock timeout uses a distinct temporary-failure exit code", async () => {
	const root = fs.mkdtempSync(path.join(os.tmpdir(), "test-gate-timeout-"));
	let now = 0;
	try {
		await assert.rejects(
			() =>
				acquireTestGateLock({
					repoRoot: root,
					owner: { pid: 99, tier: "unit", cwd: root },
					timeoutMs: 100,
					retryDelayMs: 100,
					now: () => now,
					sleep: async (durationMs) => {
						now += durationMs;
					},
					probeCandidatesImpl: async (ports) => [
						{
							port: ports[0],
							result: "owner",
							owner: {
								pid: 42,
								tier: "unit",
								cwd: "/repo/worktree-a",
							},
						},
					],
					output: () => {},
				}),
			(error) => {
				assert.equal(error.exitCode, TEST_GATE_LOCK_TIMEOUT_EXIT_CODE);
				assert.match(error.message, /tests did not run/);
				return true;
			},
		);
	} finally {
		fs.rmSync(root, { recursive: true, force: true });
	}
});

test("resolvePnpmInvocation uses current pnpm through node when npm_execpath points at a JS entry on any platform", () => {
	assert.deepEqual(
		resolvePnpmInvocation(["--dir", "apps/server", "run", "test"], {
			execPath: "C:/node/node.exe",
			npmExecPath: "C:/pnpm/pnpm.cjs",
			platform: "win32",
		}),
		{
			command: "C:/node/node.exe",
			args: ["C:/pnpm/pnpm.cjs", "--dir", "apps/server", "run", "test"],
			shell: false,
		},
	);
	assert.deepEqual(
		resolvePnpmInvocation(["--dir", "/repo/apps/server", "run", "test"], {
			execPath: "/usr/local/bin/node",
			npmExecPath: "/usr/local/lib/node_modules/pnpm/bin/pnpm.cjs",
			platform: "darwin",
		}),
		{
			command: "/usr/local/bin/node",
			args: [
				"/usr/local/lib/node_modules/pnpm/bin/pnpm.cjs",
				"--dir",
				"/repo/apps/server",
				"run",
				"test",
			],
			shell: false,
		},
	);
});

test("resolvePnpmInvocation runs a native pnpm binary directly instead of feeding it to node", () => {
	assert.deepEqual(
		resolvePnpmInvocation(["--dir", "/repo/apps/server", "run", "test"], {
			execPath: "/usr/local/bin/node",
			npmExecPath:
				"/Users/dev/Library/pnpm/.tools/@pnpm+macos-arm64/10.33.2/node_modules/@pnpm/macos-arm64/pnpm",
			platform: "darwin",
		}),
		{
			command:
				"/Users/dev/Library/pnpm/.tools/@pnpm+macos-arm64/10.33.2/node_modules/@pnpm/macos-arm64/pnpm",
			args: ["--dir", "/repo/apps/server", "run", "test"],
			shell: false,
		},
	);
	assert.deepEqual(
		resolvePnpmInvocation(["--version"], {
			execPath: "/usr/bin/node",
			npmExecPath: "/home/dev/.local/share/pnpm/pnpm",
			platform: "linux",
		}),
		{
			command: "/home/dev/.local/share/pnpm/pnpm",
			args: ["--version"],
			shell: false,
		},
	);
	assert.deepEqual(
		resolvePnpmInvocation(["--version"], {
			execPath: "C:/node/node.exe",
			npmExecPath: "C:/Users/dev/AppData/Local/pnpm/pnpm.exe",
			platform: "win32",
		}),
		{
			command: "C:/Users/dev/AppData/Local/pnpm/pnpm.exe",
			args: ["--version"],
			shell: false,
		},
	);
});

test("resolvePnpmInvocation invokes Windows command wrappers through cmd.exe", () => {
	for (const npmExecPath of [
		"C:/Program Files/nodejs/pnpm.cmd",
		"C:/Program Files/nodejs/pnpm.bat",
	]) {
		assert.deepEqual(
			resolvePnpmInvocation(["--version"], {
				execPath: "C:/node/node.exe",
				npmExecPath,
				platform: "win32",
				comSpec: "C:/Windows/System32/cmd.exe",
			}),
			{
				command: "C:/Windows/System32/cmd.exe",
				args: [
					"/d",
					"/s",
					"/v:off",
					"/c",
					'""%CINDY_PNPM_CMD_ARG_0%" "%CINDY_PNPM_CMD_ARG_1%""',
				],
				env: {
					CINDY_PNPM_CMD_ARG_0: npmExecPath,
					CINDY_PNPM_CMD_ARG_1: "--version",
				},
				shell: false,
				windowsVerbatimArguments: true,
			},
		);
	}
});

test("resolvePnpmInvocation quotes Windows command wrapper arguments", () => {
	assert.deepEqual(
		resolvePnpmInvocation(
			[
				"--dir",
				'C:/Users/First Last/repo & "tools"!/%literal%/apps/server',
				"run",
				"test",
			],
			{
				npmExecPath: "C:/Program Files/nodejs/pnpm.cmd",
				platform: "win32",
				comSpec: "C:/Windows/System32/cmd.exe",
			},
		),
		{
			command: "C:/Windows/System32/cmd.exe",
			args: [
				"/d",
				"/s",
				"/v:off",
				"/c",
				'""%CINDY_PNPM_CMD_ARG_0%" "%CINDY_PNPM_CMD_ARG_1%" "%CINDY_PNPM_CMD_ARG_2%" "%CINDY_PNPM_CMD_ARG_3%" "%CINDY_PNPM_CMD_ARG_4%""',
			],
			env: {
				CINDY_PNPM_CMD_ARG_0: "C:/Program Files/nodejs/pnpm.cmd",
				CINDY_PNPM_CMD_ARG_1: "--dir",
				CINDY_PNPM_CMD_ARG_2: 'C:/Users/First Last/repo & ""tools""!/%literal%/apps/server',
				CINDY_PNPM_CMD_ARG_3: "run",
				CINDY_PNPM_CMD_ARG_4: "test",
			},
			shell: false,
			windowsVerbatimArguments: true,
		},
	);
});

test("usablePnpmExecPath rejects paths that are not a present pnpm entry", () => {
	const present = () => true;
	assert.equal(usablePnpmExecPath(undefined, present), undefined);
	assert.equal(usablePnpmExecPath("", present), undefined);
	assert.equal(usablePnpmExecPath("/usr/local/bin/npm-cli.js", present), undefined);
	assert.equal(usablePnpmExecPath("/gone/pnpm.cjs", () => false), undefined);
	assert.equal(
		usablePnpmExecPath("/home/dev/.local/share/pnpm/pnpm", present),
		"/home/dev/.local/share/pnpm/pnpm",
	);
});

test("resolvePnpmInvocation fallback shell behavior is explicit per platform", () => {
	assert.deepEqual(
		resolvePnpmInvocation(["--version"], {
			execPath: "node",
			npmExecPath: undefined,
			platform: "win32",
			comSpec: "C:/Windows/System32/cmd.exe",
		}),
		{
			command: "C:/Windows/System32/cmd.exe",
			args: [
				"/d",
				"/s",
				"/v:off",
				"/c",
				'""%CINDY_PNPM_CMD_ARG_0%" "%CINDY_PNPM_CMD_ARG_1%""',
			],
			env: {
				CINDY_PNPM_CMD_ARG_0: "pnpm",
				CINDY_PNPM_CMD_ARG_1: "--version",
			},
			shell: false,
			windowsVerbatimArguments: true,
		},
	);
	assert.deepEqual(
		resolvePnpmInvocation(["--version"], {
			execPath: "node",
			npmExecPath: undefined,
			platform: "darwin",
		}),
		{ command: "pnpm", args: ["--version"], shell: false },
	);
	assert.deepEqual(
		resolvePnpmInvocation(["--version"], {
			execPath: "node",
			npmExecPath: undefined,
			platform: "linux",
		}),
		{ command: "pnpm", args: ["--version"], shell: false },
	);
});

test("classifyFailure distinguishes no tests and collect failures conservatively", () => {
	assert.equal(
		classifyFailure({
			stage: "test",
			exitCode: 1,
			output: "No test files found",
		}),
		"NO_TESTS_REQUIRED",
	);
	assert.equal(
		classifyFailure({
			stage: "test",
			exitCode: 1,
			output: "Failed Suites 3\nCannot find module",
		}),
		"TEST_COLLECT_FAILED",
	);
	assert.equal(
		classifyFailure({
			stage: "test",
			exitCode: 1,
			output: "FAIL expected value\nTest timed out in 5000ms",
		}),
		"TEST_ASSERTION_FAILED",
	);
});

test("classifyFailure distinguishes a Vitest timeout from a failed assertion mentioning a timeout", () => {
	const classify = (output) => classifyFailure({ stage: "test", exitCode: 1, output });
	const failed = " FAIL  src/timeout.test.ts > waits for the expected response";
	const timeout = "Error: Test timed out in 50ms.";
	assert.equal(classify([failed, timeout].join("\n")), "TEST_TIMEOUT");
	assert.equal(
		classify([failed, "\x1b[31m\x1b[1mError\x1b[22m: Test timed out in 50ms."].join("\r\n")),
		"TEST_TIMEOUT",
	);
	assert.equal(
		classify(" FAIL  src/message.test.ts > displays Test timed out in 50ms.\nError: missing message"),
		"TEST_ASSERTION_FAILED",
	);
	assert.equal(classify("AssertionError: Test timed out in 50ms."), "TEST_ASSERTION_FAILED");
	assert.equal(classify([timeout, "AssertionError: mismatch"].join("\n")), "TEST_ASSERTION_FAILED");
	assert.equal(classify([timeout, "Error: expected a result"].join("\n")), "TEST_ASSERTION_FAILED");
	assert.equal(classify([timeout, "Failed Suites 1"].join("\n")), "TEST_COLLECT_FAILED");
});

test("classifyFailure gives precedence to Vitest timeouts only when all reported errors are timeouts", () => {
	const classify = (...lines) => classifyFailure({
		stage: "test",
		exitCode: 1,
		output: [" FAIL  src/wait.test.ts > waits", "Error: Test timed out in 50ms.", ...lines].join("\n"),
	});
	const failed = " FAIL  src/result.test.ts > checks the result";
	assert.equal(classify(failed, "Error: Test timed out in 100ms."), "TEST_TIMEOUT");
	assert.equal(classify(failed, "Error: Snapshot `result 1` mismatched"), "TEST_ASSERTION_FAILED");
	assert.equal(
		classify(failed, "Error: Matcher did not succeed in time.", "Caused by: AssertionError: expected 1 to be 2"),
		"TEST_ASSERTION_FAILED",
	);
	assert.equal(classify(failed, "TypeError: invalid argument"), "TEST_ASSERTION_FAILED");
	assert.equal(classify(failed, "HistoryViewDeltaMiss: missing summary"), "TEST_ASSERTION_FAILED");
	assert.equal(classify(failed, "Unknown Error: broken"), "TEST_ASSERTION_FAILED");
	assert.equal(classify(failed), "TEST_ASSERTION_FAILED");
	assert.equal(classify("⎯⎯⎯⎯ Unhandled Rejection ⎯⎯⎯⎯", "Unknown Error: broken"), "TEST_ASSERTION_FAILED");
	assert.equal(
		classify(failed, " FAIL  src/result.test.ts > checks another result", "Error: Test timed out in 50ms."),
		"TEST_TIMEOUT",
	);
	assert.equal(classify("Caused by: AssertionError: mismatch"), "TEST_ASSERTION_FAILED");
});

test("classifyFailure keeps the original failure when truncation may hide a non-timeout error", () => {
	const output = createBoundedOutputBuffer(128);
	output.append(".".repeat(32));
	output.append("\n FAIL  src/result.test.ts > compares values\nAssertionError: mismatch\n");
	output.append(".".repeat(96));
	output.append("\n FAIL  src/wait.test.ts > waits\nError: Test timed out in 50ms.");
	const captured = output.toString();
	assert.doesNotMatch(captured, /AssertionError/);
	assert.match(captured, /FAIL .*waits\nError: Test timed out/);
	assert.equal(classifyFailure({ stage: "test", exitCode: 1, output: captured }), "TEST_ASSERTION_FAILED");
});

test("runCommand resolves spawn errors as failed command results", async () => {
	const result = await runCommand("__xdmaker_missing_command__", [], {
		shell: false,
	});
	assert.equal(result.exitCode, 1);
	assert.match(result.output, /ENOENT|not found|找不到|无法|spawn/i);
});

test("createOutputForwarder stops writing after EPIPE without treating it as a command failure", () => {
	class FakeStream extends EventEmitter {
		writes = [];
		write(chunk) {
			this.writes.push(chunk.toString());
		}
	}
	const stream = new FakeStream();
	const forwarder = createOutputForwarder(stream);
	forwarder.write(Buffer.from("before"));
	stream.emit("error", Object.assign(new Error("broken pipe"), { code: "EPIPE" }));
	assert.doesNotThrow(() => forwarder.write(Buffer.from("after")));
	assert.deepEqual(stream.writes, ["before"]);
	assert.equal(forwarder.finish(), null);
});

test("resolveOutputStream preserves explicit null while defaulting undefined", () => {
	const fallback = new EventEmitter();
	assert.equal(resolveOutputStream(undefined, fallback), fallback);
	assert.equal(resolveOutputStream(null, fallback), null);
});

test("createBoundedOutputBuffer keeps bounded head and tail diagnostics", () => {
	const output = createBoundedOutputBuffer(20);
	output.append("0123456789");
	output.append("abcdefghij");
	output.append("KLMNOPQRST");
	assert.equal(
		output.toString(),
		"01234\n... 10 output characters omitted ...\nfghijKLMNOPQRST",
	);
});

test("runCommand bounds captured output while retaining head and tail", async () => {
	const result = await runCommand(
		process.execPath,
		["-e", "process.stdout.write(`HEAD${'x'.repeat(100)}TAIL`)"],
		{
			shell: false,
			stdout: null,
			stderr: null,
			maxOutputChars: 20,
		},
	);
	assert.equal(result.exitCode, 0);
	assert.match(result.output, /^HEAD/);
	assert.match(result.output, /output characters omitted/);
	assert.match(result.output, /TAIL$/);
	assert.ok(result.output.length < 100);
});

test("runCommand completes successfully when its output consumer closes with EPIPE", async () => {
	class ClosedStream extends EventEmitter {
		write() {}
	}
	const stream = new ClosedStream();
	const pending = runCommand(
		process.execPath,
		["-e", "setTimeout(() => process.stdout.write('child-finished'), 20)"],
		{ shell: false, stdout: stream, stderr: stream },
	);
	stream.emit("error", Object.assign(new Error("broken pipe"), { code: "EPIPE" }));
	const result = await pending;
	assert.equal(result.exitCode, 0);
	assert.match(result.output, /child-finished/);
});

test("mapWithConcurrency stays within the bound, remains work-conserving, and preserves result order", async () => {
	const releases = [];
	const started = [];
	let active = 0;
	let maxActive = 0;
	const pending = mapWithConcurrency(["a", "b", "c"], 2, async (item) => {
		started.push(item);
		active += 1;
		maxActive = Math.max(maxActive, active);
		await new Promise((resolve) => releases.push(resolve));
		active -= 1;
		return item.toUpperCase();
	});

	await waitFor(() => started.length === 2);
	assert.deepEqual(started, ["a", "b"]);
	assert.equal(active, 2);
	releases.shift()();
	await waitFor(() => started.length === 3);
	assert.deepEqual(started, ["a", "b", "c"]);
	assert.equal(active, 2, "the freed slot should be reused immediately");
	for (const release of releases.splice(0)) release();

	assert.deepEqual(await pending, ["A", "B", "C"]);
	assert.equal(maxActive, 2);
});

test("runWithExclusiveBarriers never overlaps exclusive and normal work", async () => {
	const runs = [
		{ id: "a", tierConfig: {} },
		{ id: "b", tierConfig: {} },
		{ id: "desktop", tierConfig: { execution: "exclusive" } },
		{ id: "c", tierConfig: {} },
	];
	let normalActive = 0;
	let exclusiveActive = false;
	let maxNormalActive = 0;
	const started = [];
	const results = await runWithExclusiveBarriers(runs, 2, async (run) => {
		started.push(run.id);
		if (run.tierConfig.execution === "exclusive") {
			assert.equal(normalActive, 0);
			assert.equal(exclusiveActive, false);
			exclusiveActive = true;
		} else {
			assert.equal(exclusiveActive, false);
			normalActive += 1;
			maxNormalActive = Math.max(maxNormalActive, normalActive);
		}
		await new Promise((resolve) => setImmediate(resolve));
		if (run.tierConfig.execution === "exclusive") exclusiveActive = false;
		else normalActive -= 1;
		return run.id;
	});

	assert.deepEqual(started, ["a", "b", "desktop", "c"]);
	assert.deepEqual(results, ["a", "b", "desktop", "c"]);
	assert.equal(maxNormalActive, 2);
});

test("createWorkspaceRunReporter keeps passing output concise and flushes failed output as one block", () => {
	let timestamp = 1_000;
	const writes = [];
	const reporter = createWorkspaceRunReporter({
		stdout: { write: (chunk) => writes.push(String(chunk)) },
		now: () => timestamp,
	});
	const run = {
		workspace: { cwd: "packages/a" },
		tier: "unit",
	};
	reporter.onRunStart(run);
	reporter.onCommandComplete({
		run,
		stage: "test",
		commandResult: { output: "passing output", exitCode: 0 },
	});
	reporter.onCommandComplete({
		run,
		stage: "test",
		commandResult: { output: "failed output", exitCode: 1 },
	});
	timestamp = 2_250;
	reporter.onRunComplete(run, {
		exitCode: 1,
		failure: "COMMAND_FAILED",
		durationMs: 1_500,
	});
	assert.equal(
		writes.join(""),
		"START packages/a unit\n" +
			"\n[packages/a unit test]\nfailed output\n" +
			"FAIL COMMAND_FAILED packages/a unit (1.5s)\n",
	);
});

test("runPlannedTests skips test command when preflight fails", async () => {
	const calls = [];
	const manifest = {
		workspaces: [
			{
				name: "server",
				cwd: "apps/server",
				status: "required",
				tiers: {
					unit: {
						status: "required",
						preflight: [{ type: "packageScript", script: "db:generate" }],
						command: { type: "packageScript", script: "test" },
					},
				},
			},
		],
	};
	const result = await runPlannedTests({
		root: "F:/repo",
		workspaceCwds: ["apps/server"],
		allFiles: ["apps/server/src/__tests__/sessions.test.ts"],
		manifest,
		tier: "unit",
		runCommandImpl: async (command, args, options) => {
			calls.push({ command, args, cwd: options.cwd });
			return { exitCode: 1, output: "generate failed" };
		},
	});
	assert.equal(calls.length, 1);
	assert.equal(normalizeRelPath(calls[0].cwd), "F:/repo/apps/server");
	assert.equal(result[0].stage, "preflight");
	assert.equal(result[0].failure, "PREFLIGHT_FAILED");
});

test("runPlannedTests filters workspaces after full manifest coverage validation", async () => {
	const fakeManifest = {
		workspaces: [
			{
				name: "desktop",
				cwd: "apps/desktop",
				status: "required",
				tiers: {
					unit: {
						status: "required",
						command: { type: "packageBin", bin: "vitest", args: ["run"] },
					},
				},
			},
			{
				name: "server",
				cwd: "apps/server",
				status: "required",
				tiers: {
					unit: {
						status: "required",
						command: { type: "packageScript", script: "test" },
					},
				},
			},
		],
	};
	const common = {
		root: "/repo",
		manifest: fakeManifest,
		workspaceCwds: ["apps/desktop", "apps/server"],
		allFiles: [
			"apps/desktop/src/main/__tests__/lifecycle.test.ts",
			"apps/server/src/__tests__/sessions.test.ts",
		],
		runCommandImpl: async () => ({ exitCode: 0, output: "ok" }),
	};

	const desktopOnly = await runPlannedTests({
		...common,
		tier: "unit",
		workspaces: ["desktop"],
	});
	assert.deepEqual(
		desktopOnly.map((result) => result.workspace),
		["apps/desktop"],
	);

	const restOnly = await runPlannedTests({
		...common,
		tier: "unit",
		excludeWorkspaces: ["apps/desktop"],
	});
	assert.deepEqual(
		restOnly.map((result) => result.workspace),
		["apps/server"],
	);

	await assert.rejects(
		() =>
			runPlannedTests({
				...common,
				workspaceCwds: ["apps/desktop"],
				tier: "unit",
				workspaces: ["desktop"],
			}),
		/Manifest declares non-pnpm workspace: apps\/server/,
	);
	await assert.rejects(
		() =>
			runPlannedTests({
				...common,
				tier: "unit",
				workspaces: ["missing"],
			}),
		/--workspace matched no workspace: missing/,
	);
});

test("runPlannedTests continues after one workspace test fails", async () => {
	const manifest = {
		workspaces: [
			{
				name: "a",
				cwd: "packages/a",
				status: "required",
				tiers: {
					unit: {
						status: "required",
						command: { type: "packageBin", bin: "vitest", args: ["run"] },
					},
				},
			},
			{
				name: "b",
				cwd: "packages/b",
				status: "required",
				tiers: {
					unit: {
						status: "required",
						command: { type: "packageBin", bin: "vitest", args: ["run"] },
					},
				},
			},
		],
	};
	let index = 0;
	const result = await runPlannedTests({
		root: "F:/repo",
		workspaceCwds: ["packages/a", "packages/b"],
		allFiles: ["packages/a/a.test.ts", "packages/b/b.test.ts"],
		manifest,
		tier: "unit",
		runCommandImpl: async () =>
			index++ === 0
				? { exitCode: 1, output: "FAIL expected" }
				: { exitCode: 0, output: "PASS" },
	});
	assert.equal(result.length, 2);
	assert.equal(result[0].failure, "TEST_ASSERTION_FAILED");
	assert.equal(result[1].exitCode, 0);
});

test("runPlannedTests applies bounded concurrency while keeping results in manifest order", async () => {
	const workspaces = ["a", "b", "c"].map((name) => ({
		name,
		cwd: `packages/${name}`,
		status: "required",
		tiers: {
			unit: {
				status: "required",
				command: { type: "packageBin", bin: "vitest", args: ["run"] },
			},
		},
	}));
	const delays = new Map([
		["packages/a", 20],
		["packages/b", 1],
		["packages/c", 5],
	]);
	let active = 0;
	let maxActive = 0;
	const result = await runPlannedTests({
		root: "F:/repo",
		workspaceCwds: workspaces.map((workspace) => workspace.cwd),
		allFiles: workspaces.map(
			(workspace) => `${workspace.cwd}/src/example.test.ts`,
		),
		manifest: { workspaces },
		tier: "unit",
		workspaceConcurrency: 2,
		runCommandImpl: async (_command, _args, options) => {
			active += 1;
			maxActive = Math.max(maxActive, active);
			const workspace = normalizeRelPath(options.cwd).replace("F:/repo/", "");
			await new Promise((resolve) => setTimeout(resolve, delays.get(workspace)));
			active -= 1;
			return { exitCode: 0, output: workspace };
		},
	});

	assert.equal(maxActive, 2);
	assert.deepEqual(
		result.map((entry) => entry.workspace),
		["packages/a", "packages/b", "packages/c"],
	);
});

test("runPlannedTests treats an exclusive workspace as a concurrency barrier", async () => {
	const workspaces = [
		{ name: "a", cwd: "packages/a", execution: undefined },
		{ name: "desktop", cwd: "apps/desktop", execution: "exclusive" },
		{ name: "b", cwd: "packages/b", execution: undefined },
	].map(({ name, cwd, execution }) => ({
		name,
		cwd,
		status: "required",
		tiers: {
			unit: {
				status: "required",
				command: { type: "packageBin", bin: "vitest", args: ["run"] },
				...(execution ? { execution } : {}),
			},
		},
	}));
	let normalActive = 0;
	let desktopActive = false;
	await runPlannedTests({
		root: "F:/repo",
		workspaceCwds: workspaces.map((workspace) => workspace.cwd),
		allFiles: workspaces.map(
			(workspace) => `${workspace.cwd}/src/example.test.ts`,
		),
		manifest: { workspaces },
		tier: "unit",
		workspaceConcurrency: 2,
		runCommandImpl: async (_command, _args, options) => {
			const workspace = normalizeRelPath(options.cwd).replace("F:/repo/", "");
			if (workspace === "apps/desktop") {
				assert.equal(normalActive, 0);
				desktopActive = true;
			} else {
				assert.equal(desktopActive, false);
				normalActive += 1;
			}
			await new Promise((resolve) => setImmediate(resolve));
			if (workspace === "apps/desktop") desktopActive = false;
			else normalActive -= 1;
			return { exitCode: 0, output: workspace };
		},
	});
});

test("runPlannedTests passes selected include files to packageBin commands", async () => {
	const calls = [];
	const manifest = {
		workspaces: [
			{
				name: "orca",
				cwd: "packages/orca-workflow",
				status: "required",
				tiers: {
					unit: {
						status: "required",
						command: { type: "packageBin", bin: "vitest", args: ["run"] },
						include: ["src/__tests__/**/*.test.ts"],
					},
				},
			},
		],
	};
	await runPlannedTests({
		root: "F:/repo",
		workspaceCwds: ["packages/orca-workflow"],
		allFiles: ["packages/orca-workflow/src/__tests__/orca-bridge-mcp.test.ts"],
		manifest,
		tier: "unit",
		runCommandImpl: async (command, args, options) => {
			calls.push({ command, args, options });
			return { exitCode: 0, output: "PASS" };
		},
	});
	const call = calls[0];
	const cmdEnvKeys = Object.keys(call.options?.env ?? {})
		.filter((k) => k.startsWith("CINDY_PNPM_CMD_ARG_"))
		.sort();
	const pnpmArgs = cmdEnvKeys.length
		? cmdEnvKeys.map((k) => call.options.env[k])
		: call.args;
	assert.deepEqual(pnpmArgs.slice(-1), [
		"src/__tests__/orca-bridge-mcp.test.ts",
	]);
	assert.equal(pnpmArgs.includes("src/__tests__/**/*.test.ts"), false);
});

test("buildPnpmArgs rejects selected files outside the workspace", () => {
	assert.throws(
		() =>
			buildPnpmArgs(
				"F:/repo",
				{ cwd: "packages/orca-workflow" },
				{ type: "packageBin", bin: "vitest", args: ["run"] },
				{ include: ["src/__tests__/**/*.test.ts"] },
				["packages/other/src/foo.test.ts"],
			),
		/Selected test file is outside workspace packages\/orca-workflow: packages\/other\/src\/foo\.test\.ts/,
	);
});

test("Vitest and its runner share the same timer state within each workspace", () => {
	for (const cwd of ["apps/desktop", "packages/frontmatter"]) {
		const workspace = createRequire(path.join(ROOT, cwd, "package.json"));
		const vitest = createRequire(workspace.resolve("vitest/package.json"));
		const runner = createRequire(vitest.resolve("@vitest/runner/package.json"));
		assert.equal(runner.resolve("@vitest/utils"), vitest.resolve("@vitest/utils"), cwd);
	}
});

test("Windows uses the Vitest CLI declared by the selected workspace", (t) => {
	const workspace = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "cindy-vitest-cli-")));
	t.after(() => fs.rmSync(workspace, { recursive: true, force: true }));
	const vitest = path.join(workspace, "node_modules", "vitest");
	fs.mkdirSync(vitest, { recursive: true });
	fs.writeFileSync(path.join(vitest, "package.json"), JSON.stringify({
		exports: { "./package.json": "./package.json" },
		bin: { vitest: "./cli.mjs" },
	}));
	const invocation = resolveTestInvocation(["--dir", workspace, "exec", "vitest", "run"], { platform: "win32" });
	assert.deepEqual(invocation.args, [path.join(vitest, "cli.mjs"), "run"]);
});

test("Windows long Vitest arguments reach the test process without cmd truncation", async () => {
	const values = ["a space", "中文", 'a"quote', "%TEMP%", "a&b", "a^b", "long-".repeat(1800)];
	const echoArgs = ["--dir", ROOT, "exec", "vitest", "process.stdout.write(JSON.stringify(process.argv.slice(1)))", "--", ...values];
	const options = { platform: "win32", execPath: process.execPath, vitestEntry: "-e", env: { ...process.env, Path: "original-path", PATH: "duplicate-path" } };
	for (const npmExecPath of [undefined, "pnpm.cmd"]) {
		const invocation = resolveTestInvocation(echoArgs, { ...options, npmExecPath });
		assert.equal(invocation.command, process.execPath);
		assert.equal(invocation.shell, false);
		assert.equal(Object.keys(invocation.env).filter((key) => key.toLowerCase() === "path").length, 1);
		const echoed = await runCommand(invocation.command, invocation.args, { env: invocation.env, shell: false, stdout: null, stderr: null });
		assert.equal(echoed.exitCode, 0, echoed.output);
		assert.deepEqual(JSON.parse(echoed.output), values);
	}
	for (const [args, platform] of [[echoArgs, "linux"], [["--dir", ROOT, "run", "test"], "win32"], [["--dir", ROOT, "exec", "other-tool"], "win32"]]) {
		const fallbackOptions = { platform, npmExecPath: "/tools/pnpm.cjs", execPath: process.execPath };
		assert.deepEqual(resolveTestInvocation(args, fallbackOptions), resolvePnpmInvocation(args, fallbackOptions));
	}
	const file = "src/main/agent-island/__tests__/nativeContracts.test.ts";
	const workspace = {
		name: "desktop",
		cwd: "apps/desktop",
		status: "required",
		tiers: {
			guard: {
				status: "required",
				coverage: "allowlist",
				command: { type: "packageBin", bin: "vitest", args: ["run", "--pool=forks", "--maxWorkers=1"] },
				include: [file],
				exclude: Array.from({ length: 90 }, (_, i) => "src/never-selected/" + "long-path-".repeat(10) + i + ".test.ts"),
			},
		},
	};
	const files = ["apps/desktop/" + file];
	const pnpmArgs = buildPnpmArgs(ROOT, workspace, workspace.tiers.guard.command, workspace.tiers.guard, files);
	assert.ok(pnpmArgs.join(" ").length > 8191);
	const [result] = await runPlannedTests({
		root: ROOT,
		workspaceCwds: [workspace.cwd],
		manifest: { workspaces: [workspace] },
		allFiles: files,
		tier: "guard",
	});
	assert.equal(result.exitCode, 0, result.output);
	assert.match(result.output, /nativeContracts\.test\.ts/);
});

test("buildPnpmArgs switches vitest to related mode when related files are provided", () => {
	const args = buildPnpmArgs(
		"F:/repo",
		{ cwd: "apps/desktop" },
		{
			type: "packageBin",
			bin: "vitest",
			args: ["run", "--pool=threads", "--maxWorkers=1"],
		},
		{ exclude: ["**/*.bench.ts"] },
		["apps/desktop/src/main/foo.test.ts"],
		["apps/desktop/src/main/foo.ts"],
	);
	assert.equal(args[3], "vitest");
	assert.deepEqual(args.slice(4, 9), [
		"related",
		"--run",
		"--pool=threads",
		"--maxWorkers=1",
		"--passWithNoTests",
	]);
	assert.equal(args.includes("src/main/foo.ts"), true);
	assert.equal(args.includes("src/main/foo.test.ts"), false);
	assert.deepEqual(args.slice(-2), ["--exclude", "**/*.bench.ts"]);
});

test("related Vitest shards include passWithNoTests exactly once", () => {
	const root = "F:/repo";
	const workspace = { cwd: "packages/example" };
	const selectedFiles = ["packages/example/src/only.test.ts"];
	for (const shard of ["1/16", "16/16"]) {
		const args = buildPnpmArgs(
			root, workspace,
			{ type: "packageBin", bin: "vitest", args: ["run", `--shard=${shard}`] },
			{}, selectedFiles, ["packages/example/src/entry.ts"],
		);
		assert.equal(args.filter((arg) => arg === "--passWithNoTests").length, 1);
		assert.ok(args.includes(`--shard=${shard}`));
		assert.ok(args.includes("src/entry.ts"));
	}
});

test("buildPnpmArgs only loosens Vitest sharding for undersized workspaces", () => {
	const root = "F:/repo";
	const workspace = { cwd: "packages/example" };
	const oneSelectedFile = ["packages/example/src/only.test.ts"];
	const buildShard = (shard, selectedFiles = oneSelectedFile) =>
		buildPnpmArgs(
			root,
			workspace,
			{ type: "packageBin", bin: "vitest", args: ["run", `--shard=${shard}`] },
			{},
			selectedFiles,
		);

	assert.equal(buildShard("1/2").includes("--passWithNoTests"), true);
	assert.equal(buildShard("2/2").includes("--passWithNoTests"), true);
	assert.equal(
		buildShard("2/2", [
			"packages/example/src/first.test.ts",
			"packages/example/src/second.test.ts",
		]).includes("--passWithNoTests"),
		false,
	);

	const sixFiles = Array.from(
		{ length: 6 },
		(_, i) => `packages/example/src/case-${i}.test.ts`,
	);
	assert.equal(buildShard("3/4", sixFiles).includes("--passWithNoTests"), false);
	assert.equal(buildShard("4/4", sixFiles).includes("--passWithNoTests"), true);
});

test("runPlannedTests all mode runs required configured tiers and skips manual tiers", async () => {
	const manifest = {
		workspaces: [
			{
				name: "a",
				cwd: "packages/a",
				status: "required",
				tiers: {
					smoke: {
						status: "required",
						command: { type: "packageBin", bin: "vitest", args: ["run"] },
					},
					heavy: {
						status: "manual",
						reason: "Run explicitly",
						command: { type: "packageBin", bin: "vitest", args: ["run"] },
					},
				},
			},
		],
	};
	const result = await runPlannedTests({
		root: "F:/repo",
		workspaceCwds: ["packages/a"],
		allFiles: ["packages/a/a.test.ts"],
		manifest,
		all: true,
		runCommandImpl: async () => ({ exitCode: 0, output: "PASS" }),
	});
	assert.equal(result.length, 1);
	assert.equal(result[0].tier, "smoke");
});

test("runPlannedTests rejects explicit tiers with no runnable runs", async () => {
	const manifest = {
		workspaces: [
			{
				name: "desktop",
				cwd: "apps/desktop",
				status: "required",
				tiers: {
					db: {
						status: "deferred",
						reason: "Uses existing desktop script",
						existingScript: "test:db",
					},
				},
			},
		],
	};
	await assert.rejects(
		() =>
			runPlannedTests({
				root: "F:/repo",
				workspaceCwds: ["apps/desktop"],
				allFiles: [],
				manifest,
				tier: "db",
			}),
		/No runnable test runs configured for tier db/,
	);
});

test("printSummary includes complete command line and skipped workspaces", () => {
	const logs = [];
	const originalLog = console.log;
	console.log = (message) => {
		logs.push(message);
	};
	try {
		printSummary(
			[
				{
					workspace: "apps/server",
					tier: "unit",
					exitCode: 1,
					failure: "TEST_ASSERTION_FAILED",
					command: "pnpm",
					args: ["--dir", "F:/repo/apps/server", "run", "test"],
				},
			],
			{
				workspaces: [
					{
						cwd: "apps/heartbeat-server",
						status: "notApplicable",
						reason: "No tests yet",
						tiers: {},
					},
				],
			},
		);
	} finally {
		console.log = originalLog;
	}
	const output = logs.join("\n");
	assert.match(output, /FAIL TEST_ASSERTION_FAILED apps\/server unit/);
	assert.match(output, /command: pnpm --dir F:\/repo\/apps\/server run test/);
	assert.match(
		output,
		/SKIP apps\/heartbeat-server notApplicable: No tests yet/,
	);
});

test("CLI runs independently while another worktree budget is held, and waits with --lock or CINDY_TEST_GATE_LOCK", async () => {
	const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "test-lock-opt-in-")));
	let heldLock;
	try {
		for (const dir of [".git", "scripts/shared", "packages/sample", "node_modules"]) {
			fs.mkdirSync(path.join(root, dir), { recursive: true });
		}
		fs.writeFileSync(path.join(root, "node_modules/.modules.yaml"), "{}");
		for (const file of [
			"test-workspaces.mjs",
			"test-related.mjs",
			"ensure-deps.mjs",
			"shared/pnpm-invocation.mjs",
			"shared/vitest-flaky-reporter.mjs",
			"shared/vitest-local-workers.mjs",
		]) {
			fs.copyFileSync(path.join(ROOT, "scripts", file), path.join(root, "scripts", file));
		}
		const lockPorts = {
			lockPortStart: REAL_LOCK_TEST_PORT_START,
			lockPortCount: REAL_LOCK_TEST_PORT_COUNT,
			lockPortStride: REAL_LOCK_TEST_PORT_STRIDE,
		};
		const lockModule = JSON.stringify(new URL("../test-gate-lock.mjs", import.meta.url).href);
		fs.writeFileSync(path.join(root, "scripts/test-gate-lock.mjs"), `
export * from ${lockModule};
import { acquireTestGateLock as acquire } from ${lockModule};
export const acquireTestGateLock = (options) => acquire({ ...options, ...${JSON.stringify(lockPorts)} });
`);
		fs.writeFileSync(path.join(root, "pnpm-workspace.yaml"), 'packages:\n  - "packages/*"\n');
		fs.writeFileSync(path.join(root, "packages/sample/package.json"), '{"name":"sample"}');
		fs.writeFileSync(path.join(root, "packages/sample/sample.test.js"), "// test fixture\n");
		fs.writeFileSync(path.join(root, "scripts/test-workspaces.config.mjs"), `export default ${JSON.stringify({
			workspaces: [{ name: "sample", cwd: "packages/sample", status: "required", tiers: {
				unit: { status: "required", command: { type: "packageScript", script: "probe" } },
			} }],
		})};`);
		const pnpmStub = path.join(root, "pnpm-probe.mjs");
		fs.writeFileSync(
			pnpmStub,
			'import assert from "node:assert/strict"; assert.ok(process.argv.includes("probe")); assert.equal(Object.keys(process.env).some((key) => key.toUpperCase() === "CINDY_TEST_GATE_LOCK"), false); console.log("PROBE_EXECUTED");',
		);
		const acquireHeldLock = () =>
			acquireTestGateLock({ repoRoot: root, owner: { pid: process.pid, tier: "unit", cwd: root }, ...lockPorts });
		heldLock = await acquireHeldLock();
		const run = (args, { env: extraEnv, onOutput } = {}) => new Promise((resolve, reject) => {
			const env = {
				...createChildTestEnv(undefined, process.env),
				CI: "false",
				GITHUB_ACTIONS: "false",
				npm_execpath: pnpmStub,
				...extraEnv,
			};
			const child = spawn(process.execPath, [path.join(root, "scripts/test-workspaces.mjs"), ...args], {
				env,
				stdio: ["ignore", "pipe", "pipe"],
			});
			let output = "";
			let failure;
			// real-wait: watchdog for a real CLI child; the close event clears it without waiting.
			const timer = setTimeout(() => {
				failure = new Error(`CLI did not finish: ${output}`);
				child.kill();
			}, 30_000);
			for (const stream of [child.stdout, child.stderr]) stream.on("data", (chunk) => {
				output += chunk.toString();
				onOutput?.(output);
			});
			child.on("error", (error) => { clearTimeout(timer); reject(error); });
			child.on("close", (code) => {
				clearTimeout(timer);
				if (failure) reject(failure);
				else resolve({ code, output });
			});
		});
		for (const { args, env } of [
			{ args: [] },
			{ args: ["--no-lock"] },
			{ args: ["--no-lock"], env: { [TEST_GATE_LOCK_ENV]: "1" } },
			{ args: [], env: { [TEST_GATE_LOCK_ENV]: "1", CI: "true" } },
			{ args: [], env: { [TEST_GATE_LOCK_ENV]: "0" } },
		]) {
			const result = await run(args, { env });
			assert.equal(result.code, 0, result.output);
			assert.match(result.output, /PASS packages\/sample unit/);
			assert.doesNotMatch(result.output, /WAIT test gate/);
		}
		for (const { args, env } of [
			{ args: ["--lock"] },
			{ args: [], env: { [TEST_GATE_LOCK_ENV]: "1" } },
		]) {
			if (!heldLock) heldLock = await acquireHeldLock();
			let releasePromise;
			const queued = await run(args, {
				env,
				onOutput: (output) => {
					if (output.includes("WAIT test gate") && !releasePromise) {
						releasePromise = heldLock.release();
						heldLock = undefined;
					}
				},
			});
			await releasePromise;
			assert.equal(queued.code, 0, queued.output);
			assert.match(queued.output, /WAIT test gate/);
			assert.match(queued.output, /PASS packages\/sample unit/);
		}
	} finally {
		await heldLock?.release();
		fs.rmSync(root, { recursive: true, force: true });
	}
});

test("dependency preflight explains missing installs and incomplete Electron", () => {
	const root = fs.mkdtempSync(path.join(os.tmpdir(), "cindy-dep-preflight-"));
	try {
		assert.match(findDependencyInstallIssues(root, {})[0], /pnpm install/);

		fs.mkdirSync(path.join(root, "node_modules/electron"), { recursive: true });
		fs.writeFileSync(path.join(root, "node_modules/.modules.yaml"), "{}");
		assert.match(findDependencyInstallIssues(root, {})[0], /node_modules\/electron/);
		fs.writeFileSync(
			path.join(root, "node_modules/electron/package.json"),
			JSON.stringify({ name: "electron", version: "1.0.0" }),
		);
		const [electronIssue] = findDependencyInstallIssues(root, {});
		assert.match(electronIssue, /Electron/);
		assert.match(electronIssue, /--electron-binary/);
		assert.deepEqual(
			findDependencyInstallIssues(root, { ELECTRON_OVERRIDE_DIST_PATH: "/stub" }),
			[],
		);
		assert.deepEqual(findDependencyInstallIssues(root, {}, { needsElectron: false }), []);
	} finally {
		fs.rmSync(root, { recursive: true, force: true });
	}
});

test("only selections that include Desktop need the Electron binary", () => {
	const workspaces = manifest.workspaces;
	assert.equal(selectionNeedsElectron(workspaces), true);
	assert.equal(selectionNeedsElectron(workspaces, { workspaces: ["apps/desktop"] }), true);
	assert.equal(selectionNeedsElectron(workspaces, { workspaces: ["desktop", "packages/auth-client"] }), true);
	assert.equal(selectionNeedsElectron(workspaces, { workspaces: ["packages/auth-client"] }), false);
	assert.equal(selectionNeedsElectron(workspaces, { excludeWorkspaces: ["desktop"] }), false);
	assert.equal(selectionNeedsElectron([{ name: "sample", cwd: "packages/sample" }]), false);
});

test("the runner drops agent-shell variables that change test results, and nothing else", () => {
	const env = { NODE_ENV: "production", CINDY_INPUT_HANDOFF_ROUTE: "route-1", CLAUDE_CODE_IDE_SKIP_AUTO_INSTALL: "1", PATH: "/bin", CI: "true" };
	assert.deepEqual(stripAgentEnvPollutants(env), ["NODE_ENV", "CLAUDE_CODE_IDE_SKIP_AUTO_INSTALL", "CINDY_INPUT_HANDOFF_ROUTE"]);
	assert.deepEqual(env, { PATH: "/bin", CI: "true" });
	assert.deepEqual(stripAgentEnvPollutants(env), []);
});

test("createChildTestEnv strips CINDY_TEST_GATE_LOCK case-insensitively while preserving other vars and overlays", () => {
	const baseEnv = {
		PATH: "/bin",
		[TEST_GATE_LOCK_ENV]: "1",
		cindy_test_gate_lock: "1",
	};
	assert.deepEqual(createChildTestEnv({ EXTRA_FLAG: "yes" }, baseEnv), {
		PATH: "/bin",
		EXTRA_FLAG: "yes",
	});
	assert.equal(baseEnv[TEST_GATE_LOCK_ENV], "1");
});

test("resolveVitestRetryCount enables CI unit retries by default, supports XDT_VITEST_RETRY overrides, and rejects invalid values", () => {
	assert.equal(DEFAULT_CI_VITEST_UNIT_RETRY, 3);
	assert.equal(resolveVitestRetryCount({ tier: "unit", env: {} }), 0);
	assert.equal(resolveVitestRetryCount({ tier: "unit", env: { CI: "false", GITHUB_ACTIONS: "0" } }), 0);
	assert.equal(resolveVitestRetryCount({ tier: "unit", env: { CI: "true" } }), 3);
	assert.equal(resolveVitestRetryCount({ tier: "unit", env: { GITHUB_ACTIONS: "true" } }), 3);
	assert.equal(resolveVitestRetryCount({ tier: "unit", env: { CI: "true", [VITEST_RETRY_ENV]: "   " } }), 3);
	assert.equal(resolveVitestRetryCount({ tier: "unit", env: { CI: "true", [VITEST_RETRY_ENV]: "0" } }), 0);
	assert.equal(resolveVitestRetryCount({ tier: "unit", env: { CI: "true", [VITEST_RETRY_ENV]: " 5 " } }), 5);
	assert.equal(resolveVitestRetryCount({ tier: "unit", env: { [VITEST_RETRY_ENV]: "2" } }), 2);
	for (const nonUnitTier of ["guard", "db", "migration", "integration", "git-integration", "e2e", undefined]) {
		assert.equal(
			resolveVitestRetryCount({ tier: nonUnitTier, env: { CI: "true", [VITEST_RETRY_ENV]: "3" } }),
			0,
			String(nonUnitTier),
		);
	}
	for (const invalid of ["-1", "1.5", "abc", "false", "01", "Infinity", "1e2"]) {
		assert.throws(
			() => resolveVitestRetryCount({ tier: "unit", env: { CI: "true", [VITEST_RETRY_ENV]: invalid } }),
			/XDT_VITEST_RETRY/,
			invalid,
		);
	}
});

test("buildPnpmArgs attaches --retry and flaky reporter for CI unit Vitest runs without clobbering Desktop file timings", () => {
	const root = path.resolve("repo-root");
	const expectedReporter = `--reporter=${path.join(root, "scripts", "shared", "vitest-flaky-reporter.mjs")}`;
	const vitestCmd = { type: "packageBin", bin: "vitest", args: ["run", "--pool=threads", "--maxWorkers=1"] };
	const sampleWs = { cwd: "packages/sample" };
	const desktopWs = { cwd: "apps/desktop" };

	const localArgs = buildPnpmArgs(root, sampleWs, vitestCmd, {}, [], undefined, { tier: "unit", env: {} });
	assert.equal(localArgs.some((arg) => arg.startsWith("--retry")), false);
	assert.equal(localArgs.some((arg) => arg.startsWith("--reporter")), false);

	const ciArgs = buildPnpmArgs(
		root,
		sampleWs,
		vitestCmd,
		{ include: ["src/**/*.test.ts"] },
		["packages/sample/src/a.test.ts"],
		undefined,
		{ tier: "unit", env: { CI: "true", GITHUB_ACTIONS: "true" } },
	);
	assert.deepEqual(ciArgs.slice(4), [
		"run",
		"--pool=threads",
		"--maxWorkers=1",
		"--retry=3",
		"--reporter=default",
		"--reporter=github-actions",
		expectedReporter,
		"src/a.test.ts",
	]);

	const nonGhaCiArgs = vitestRetryArgs({
		root,
		workspace: sampleWs,
		commandSpec: vitestCmd,
		tier: "unit",
		env: { CI: "true" },
	});
	assert.deepEqual(nonGhaCiArgs, ["--retry=3", "--reporter=default", expectedReporter]);

	assert.deepEqual(
		vitestRetryArgs({
			root,
			workspace: sampleWs,
			commandSpec: vitestCmd,
			tier: "unit",
			env: { CI: "true", [VITEST_RETRY_ENV]: "0" },
		}),
		[],
	);

	assert.deepEqual(
		vitestRetryArgs({
			root,
			workspace: desktopWs,
			commandSpec: vitestCmd,
			tier: "unit",
			env: { CI: "true", GITHUB_ACTIONS: "true", XDT_VITEST_FILE_TIMINGS: "/tmp/timings.json" },
		}),
		["--retry=3"],
	);
	assert.deepEqual(
		vitestRetryArgs({
			root,
			workspace: desktopWs,
			commandSpec: vitestCmd,
			tier: "unit",
			env: { CI: "true" },
		}),
		["--retry=3", "--reporter=default", expectedReporter],
	);

	assert.deepEqual(
		vitestRetryArgs({
			root,
			workspace: sampleWs,
			commandSpec: { type: "packageBin", bin: "vitest", args: ["run", "--retry=1", "--reporter=json"] },
			tier: "unit",
			env: { CI: "true" },
		}),
		[],
	);
	assert.deepEqual(
		vitestRetryArgs({ root, workspace: sampleWs, commandSpec: vitestCmd, tier: "guard", env: { CI: "true" } }),
		[],
	);
	assert.deepEqual(
		vitestRetryArgs({
			root,
			workspace: sampleWs,
			commandSpec: { type: "packageScript", script: "test" },
			tier: "unit",
			env: { CI: "true" },
		}),
		[],
	);

	const relatedCiArgs = buildPnpmArgs(
		root,
		sampleWs,
		vitestCmd,
		{},
		["packages/sample/src/a.test.ts"],
		["packages/sample/src/a.ts"],
		{ tier: "unit", env: { CI: "true", [VITEST_RETRY_ENV]: "2" } },
	);
	assert.deepEqual(relatedCiArgs.slice(4), [
		"related",
		"--run",
		"--pool=threads",
		"--maxWorkers=1",
		"--retry=2",
		"--reporter=default",
		expectedReporter,
		"--passWithNoTests",
		"src/a.ts",
	]);
});

test("VitestFlakyReporter and extractFlakyRetriedLines surface only passed-after-retry tests", () => {
	const workspaceRoot = path.resolve("workspace-root");
	const testModulePath = path.join(workspaceRoot, "src", "feature", "race.test.ts");
	const written = [];
	const reporter = new VitestFlakyReporter({ write: (line) => written.push(line) });
	reporter.onInit({ config: { root: workspaceRoot } });
	reporter.onTestRunEnd([
		{
			moduleId: testModulePath,
			children: {
				allTests: () => [
					{
						fullName: "suite > clean pass",
						result: () => ({ state: "passed" }),
						diagnostic: () => ({ retryCount: 0, flaky: false }),
					},
					{
						fullName: "suite > permanent fail",
						result: () => ({ state: "failed", errors: [{ message: "still broken" }] }),
						diagnostic: () => ({ retryCount: 3, flaky: false }),
					},
					{
						fullName: "suite > flaky\nwith newline",
						result: () => ({
							state: "passed",
							errors: [{ message: "\u001b[31mexpected 8 to be <= 6\u001b[39m\nstack line 2" }],
						}),
						diagnostic: () => ({ retryCount: 2, flaky: true }),
					},
					{
						fullName: "suite > flaky without error detail",
						result: () => ({ state: "passed", errors: [] }),
						diagnostic: () => ({ retryCount: 1, flaky: true }),
					},
				],
			},
		},
	]);

	assert.deepEqual(written, [
		"[flaky-retried] src/feature/race.test.ts > suite > flaky with newline (retries=2; expected 8 to be <= 6)",
		"[flaky-retried] src/feature/race.test.ts > suite > flaky without error detail (retries=1)",
	]);
	assert.deepEqual(
		collectFlakyRetriedLines([
			{
				moduleId: testModulePath,
				children: {
					allTests: () => [
						{
							fullName: "clean only",
							result: () => ({ state: "passed" }),
							diagnostic: () => ({ retryCount: 0, flaky: false }),
						},
					],
				},
			},
		], workspaceRoot),
		[],
	);

	const mixedOutput = [
		" ✓ src/feature/race.test.ts (4 tests) 12ms",
		`\u001b[33m  ${written[0]}  \u001b[39m`,
		"ordinary console line mentioning [flaky-retried] in the middle",
		written[1],
		" Test Files  1 passed (1)",
	].join("\r\n");
	assert.deepEqual(extractFlakyRetriedLines(mixedOutput), written);
	assert.match(
		formatFlakyRetriedLine({
			file: "a.test.ts",
			fullName: "long error",
			retryCount: 1,
			errors: [{ message: "x".repeat(220) }],
		}),
		/\.\.\.\)$/,
	);
});

test("createWorkspaceRunReporter and runPlannedTests surface retried flakes on passing runs without failing", async () => {
	let timestamp = 1_000;
	const writes = [];
	const reporter = createWorkspaceRunReporter({
		stdout: { write: (chunk) => writes.push(String(chunk)) },
		now: () => timestamp,
	});
	const flakyLine = "[flaky-retried] src/race.test.ts > suite > flaky case (retries=2; expected 8 to be <= 6)";
	const calls = [];
	const fakeManifest = {
		workspaces: [
			{
				name: "sample",
				cwd: "packages/sample",
				status: "required",
				tiers: {
					unit: {
						status: "required",
						command: { type: "packageBin", bin: "vitest", args: ["run"] },
					},
				},
			},
		],
	};
	const results = await runPlannedTests({
		root: ROOT,
		workspaceCwds: ["packages/sample"],
		allFiles: ["packages/sample/src/race.test.ts"],
		manifest: fakeManifest,
		tier: "unit",
		env: { CI: "true" },
		reporter,
		now: () => {
			timestamp += 250;
			return timestamp;
		},
		runCommandImpl: async (command, args) => {
			calls.push({ command, args });
			return {
				exitCode: 0,
				output: `RUN v3.2.7\n ✓ src/race.test.ts (2 tests)\n${flakyLine}\nTest Files 1 passed (1)\n`,
			};
		},
	});

	assert.equal(results.length, 1);
	assert.equal(results[0].exitCode, 0);
	assert.deepEqual(results[0].flakyRetried, [flakyLine]);
	assert.ok(calls[0].args.includes("--retry=3"));
	assert.equal(
		writes.join(""),
		"START packages/sample unit\n" +
			`\n[packages/sample unit test flaky-retried (1)]\n${flakyLine}\n` +
			"PASS packages/sample unit (250ms)\n",
	);

	const summaryLogs = [];
	const originalLog = console.log;
	console.log = (...args) => summaryLogs.push(args.join(" "));
	try {
		printSummary(results, fakeManifest);
	} finally {
		console.log = originalLog;
	}
	const summaryOutput = summaryLogs.join("\n");
	assert.match(summaryOutput, /PASS packages\/sample unit/);
	assert.ok(summaryOutput.includes(`  ${flakyLine}`));
});

test("real Vitest retry run surfaces flaky test via VitestFlakyReporter and preserves Desktop FileTimingReporter", async () => {
	const req = createRequire(import.meta.url);
	const vitestEntry = req.resolve("vitest/vitest.mjs");
	const tmpDir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "cindy-vitest-flaky-e2e-")));
	try {
		const sampleDir = path.join(tmpDir, "packages", "sample");
		const reporterDir = path.join(tmpDir, "scripts", "shared");
		fs.mkdirSync(sampleDir, { recursive: true });
		fs.mkdirSync(reporterDir, { recursive: true });
		fs.writeFileSync(path.join(tmpDir, "pnpm-workspace.yaml"), 'packages:\n  - "packages/*"\n');
		fs.writeFileSync(path.join(sampleDir, "package.json"), '{"name":"sample","type":"module"}');
		fs.copyFileSync(
			path.join(ROOT, "scripts", "shared", "vitest-flaky-reporter.mjs"),
			path.join(reporterDir, "vitest-flaky-reporter.mjs"),
		);

		const stateFile = path.join(sampleDir, "attempt.txt");
		const flakyTestFile = path.join(sampleDir, "flaky.test.mjs");
		fs.writeFileSync(
			flakyTestFile,
			[
				"import fs from 'node:fs';",
				"import { describe, it, expect } from 'vitest';",
				"describe('flaky suite', () => {",
				"  it('passes on second attempt', () => {",
				`    const stateFile = ${JSON.stringify(stateFile)};`,
				"    const n = fs.existsSync(stateFile) ? Number(fs.readFileSync(stateFile, 'utf8')) : 0;",
				"    fs.writeFileSync(stateFile, String(n + 1));",
				"    expect(n).toBeGreaterThanOrEqual(1);",
				"  });",
				"});",
				"",
			].join("\n"),
		);

		const retryArgs = vitestRetryArgs({
			root: tmpDir,
			workspace: { cwd: "packages/sample" },
			commandSpec: { type: "packageBin", bin: "vitest", args: ["run"] },
			tier: "unit",
			env: { CI: "true" },
		});
		const commandResult = await runCommand(
			process.execPath,
			[vitestEntry, "run", ...retryArgs, flakyTestFile],
			{ cwd: sampleDir, env: createChildTestEnv({ CI: "true" }), shell: false, stdout: null, stderr: null },
		);
		assert.equal(commandResult.exitCode, 0, commandResult.output);
		const flakyLines = extractFlakyRetriedLines(commandResult.output);
		assert.equal(flakyLines.length, 1, commandResult.output);
		assert.match(
			flakyLines[0],
			/^\[flaky-retried\] flaky\.test\.mjs > flaky suite > passes on second attempt \(retries=1; expected 0 to be greater than or equal to 1\)$/,
		);

		const reporterWrites = [];
		const reporter = createWorkspaceRunReporter({
			stdout: { write: (chunk) => reporterWrites.push(String(chunk)) },
			now: () => 1_000,
		});
		const run = { workspace: { cwd: "packages/sample" }, tier: "unit" };
		reporter.onCommandComplete({ run, stage: "test", commandResult });
		assert.equal(
			reporterWrites.join(""),
			`\n[packages/sample unit test flaky-retried (1)]\n${flakyLines[0]}\n`,
		);

		const timingsFile = path.join(tmpDir, "desktop-timings.json");
		const file = "src/main/agent-island/__tests__/nativeContracts.test.ts";
		const desktopWorkspace = {
			name: "desktop",
			cwd: "apps/desktop",
			status: "required",
			tiers: {
				unit: {
					status: "required",
					coverage: "allowlist",
					command: { type: "packageBin", bin: "vitest", args: ["run", "--pool=forks", "--maxWorkers=1"] },
					include: [file],
				},
			},
		};
		const desktopEnv = { ...process.env, CI: "true", XDT_VITEST_FILE_TIMINGS: timingsFile };
		delete desktopEnv[VITEST_RETRY_ENV];
		const [desktopResult] = await runPlannedTests({
			root: ROOT,
			workspaceCwds: [desktopWorkspace.cwd],
			manifest: { workspaces: [desktopWorkspace] },
			allFiles: [`apps/desktop/${file}`],
			tier: "unit",
			env: desktopEnv,
			reporter: createWorkspaceRunReporter({ stdout: { write: () => {} } }),
		});
		assert.equal(desktopResult.exitCode, 0, desktopResult.output);
		assert.ok(desktopResult.args.includes("--retry=3"));
		assert.equal(desktopResult.args.some((arg) => arg.startsWith("--reporter")), false);
		const timings = JSON.parse(fs.readFileSync(timingsFile, "utf8"));
		assert.equal(timings.files[file]?.state, "passed");
	} finally {
		fs.rmSync(tmpDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
	}
});

test("applyVitestWorkerCapArgs scales exclusive default workers and caps parallel workspaces without widening pinned low caps", () => {
	assert.deepEqual(
		applyVitestWorkerCapArgs(["run", "--pool=forks", "--maxWorkers=8"], {
			workerCap: 14,
			execution: "exclusive",
		}),
		["run", "--pool=forks", "--maxWorkers=14"],
	);
	assert.deepEqual(
		applyVitestWorkerCapArgs(["run", "--maxWorkers", "8"], {
			workerCap: 14,
			execution: "exclusive",
		}),
		["run", "--maxWorkers", "14"],
	);
	assert.deepEqual(
		applyVitestWorkerCapArgs(["run", "--pool=forks", "--maxWorkers=8"], {
			workerCap: 3,
			execution: "normal",
		}),
		["run", "--pool=forks", "--maxWorkers=3"],
	);
	assert.deepEqual(
		applyVitestWorkerCapArgs(["run", "--pool=threads", "--maxWorkers=4"], {
			workerCap: 14,
			execution: "exclusive",
		}),
		["run", "--pool=threads", "--maxWorkers=4"],
	);
	assert.deepEqual(
		applyVitestWorkerCapArgs(["run", "--pool=threads", "--maxWorkers=1"], {
			workerCap: 14,
			execution: "normal",
		}),
		["run", "--pool=threads", "--maxWorkers=1"],
	);
	assert.deepEqual(
		applyVitestWorkerCapArgs(["run", "--maxWorkers=4"], {
			workerCap: 2,
			execution: "exclusive",
		}),
		["run", "--maxWorkers=2"],
	);
	assert.deepEqual(
		applyVitestWorkerCapArgs(["run", "--maxWorkers=8"], {
			workerCap: undefined,
			execution: "exclusive",
		}),
		["run", "--maxWorkers=8"],
	);
});

test("local Vitest uses a shared budget config only for workspaces without a config", async () => {
	const root = fs.mkdtempSync(path.join(os.tmpdir(), "cindy-workspace-budget-"));
	try {
		const cwd = "packages/sample";
		const config = path.join(root, "scripts/shared/vitest-work-budget.mjs");
		fs.mkdirSync(path.dirname(config), { recursive: true });
		fs.writeFileSync(config, "");
		fs.mkdirSync(path.join(root, cwd), { recursive: true });
		const run = async (env = {}, args = ["run"]) => {
			const command = { type: "packageBin", bin: "vitest", args };
			const workspace = { name: "sample", status: "required", cwd, tiers: { unit: { status: "required", command } } };
			const [result] = await runPlannedTests({
				root, manifest: { workspaces: [workspace] }, workspaceCwds: [cwd], env,
				allFiles: [cwd + "/src/sample.test.ts"], tier: "unit",
				runCommandImpl: async () => ({ exitCode: 0, output: "ok" }),
			});
			return result.args;
		};
		assert.deepEqual((await run()).slice(-2), ["--config", config]);
		assert.ok(!(await run({ CI: "true" })).includes(config));
		assert.ok(!(await run({}, ["run", "--config=custom.ts"])).includes(config));
		fs.writeFileSync(path.join(root, cwd, "vite.config.mts"), "");
		assert.ok(!(await run()).includes(config));
	} finally {
		fs.rmSync(root, { recursive: true, force: true });
	}
});

test("runPlannedTests coordinates local Vitest worker budgets across concurrent and exclusive workspaces", async () => {
	const makeWorkspace = (name, cwd, args, execution) => ({
		name,
		cwd,
		status: "required",
		tiers: {
			unit: {
				status: "required",
				...(execution ? { execution } : {}),
				command: { type: "packageBin", bin: "vitest", args },
			},
		},
	});
	const fakeManifest = {
		workspaces: [
			makeWorkspace("a", "packages/a", ["run", "--pool=threads", "--maxWorkers=8"]),
			makeWorkspace("b", "packages/b", ["run", "--pool=threads"]),
			makeWorkspace("c", "packages/c", ["run", "--pool=threads", "--maxWorkers=1"]),
			makeWorkspace("d", "packages/d", ["run", "--pool=threads", "--maxWorkers=4"]),
			makeWorkspace("desktop", "apps/desktop", ["run", "--pool=forks", "--maxWorkers=8"], "exclusive"),
			makeWorkspace("mobile", "apps/mobile", ["run", "--pool=threads", "--maxWorkers=4"], "exclusive"),
		],
	};
	const workspaceCwds = fakeManifest.workspaces.map((w) => w.cwd);
	const allFiles = workspaceCwds.map((cwd) => `${cwd}/src/sample.test.ts`);

	const highMemCalls = new Map();
	await runPlannedTests({
		root: "F:/repo",
		manifest: fakeManifest,
		workspaceCwds,
		allFiles,
		tier: "unit",
		workspaceConcurrency: 4,
		availableParallelism: 20,
		totalMemBytes: 64 * 1024 ** 3,
		env: { PATH: "/bin" },
		runCommandImpl: async (command, args, options) => {
			highMemCalls.set(normalizeRelPath(path.relative("F:/repo", options.cwd)), {
				command,
				args,
				env: options.env,
			});
			return { exitCode: 0, output: "ok" };
		},
	});
	assert.equal(highMemCalls.get("packages/a").env.CINDY_VITEST_MAX_WORKERS, "3");
	assert.ok(highMemCalls.get("packages/a").args.includes("--maxWorkers=3"));
	assert.equal(highMemCalls.get("packages/b").env.CINDY_VITEST_MAX_WORKERS, "3");
	assert.equal(highMemCalls.get("packages/c").env.CINDY_VITEST_MAX_WORKERS, "3");
	assert.ok(highMemCalls.get("packages/c").args.includes("--maxWorkers=1"));
	assert.equal(highMemCalls.get("packages/d").env.CINDY_VITEST_MAX_WORKERS, "3");
	assert.ok(highMemCalls.get("packages/d").args.includes("--maxWorkers=3"));
	assert.equal(highMemCalls.get("apps/desktop").env.CINDY_VITEST_MAX_WORKERS, "14");
	assert.ok(highMemCalls.get("apps/desktop").args.includes("--maxWorkers=14"));
	assert.equal(highMemCalls.get("apps/mobile").env.CINDY_VITEST_MAX_WORKERS, "14");
	assert.ok(highMemCalls.get("apps/mobile").args.includes("--maxWorkers=4"));

	const overrideCalls = new Map();
	await runPlannedTests({
		root: "F:/repo",
		manifest: fakeManifest,
		workspaceCwds,
		allFiles,
		tier: "unit",
		workspaceConcurrency: 4,
		availableParallelism: 20,
		totalMemBytes: 64 * 1024 ** 3,
		env: { PATH: "/bin", CINDY_VITEST_MAX_WORKERS: "6" },
		runCommandImpl: async (_command, args, options) => {
			overrideCalls.set(normalizeRelPath(path.relative("F:/repo", options.cwd)), {
				args,
				env: options.env,
			});
			return { exitCode: 0, output: "ok" };
		},
	});
	assert.equal(overrideCalls.get("packages/a").env.CINDY_VITEST_MAX_WORKERS, "1");
	assert.ok(overrideCalls.get("packages/a").args.includes("--maxWorkers=1"));
	assert.equal(overrideCalls.get("apps/desktop").env.CINDY_VITEST_MAX_WORKERS, "6");
	assert.ok(overrideCalls.get("apps/desktop").args.includes("--maxWorkers=6"));

	const ciCalls = new Map();
	await runPlannedTests({
		root: "F:/repo",
		manifest: fakeManifest,
		workspaceCwds,
		allFiles,
		tier: "unit",
		workspaceConcurrency: 4,
		availableParallelism: 20,
		totalMemBytes: 64 * 1024 ** 3,
		env: { PATH: "/bin", CI: "true" },
		runCommandImpl: async (_command, args, options) => {
			ciCalls.set(normalizeRelPath(path.relative("F:/repo", options.cwd)), {
				args,
				env: options.env,
			});
			return { exitCode: 0, output: "ok" };
		},
	});
	assert.equal(ciCalls.get("apps/desktop").env.CINDY_VITEST_MAX_WORKERS, undefined);
	assert.ok(ciCalls.get("apps/desktop").args.includes("--maxWorkers=8"));
	assert.equal(ciCalls.get("packages/a").env.CINDY_VITEST_MAX_WORKERS, undefined);
	assert.ok(ciCalls.get("packages/a").args.includes("--maxWorkers=8"));
});

test("createChildTestEnv propagates coordinated CINDY_VITEST_MAX_WORKERS case-insensitively", () => {
	assert.deepEqual(
		createChildTestEnv(
			undefined,
			{ PATH: "/bin", cindy_vitest_max_workers: "2" },
			{ vitestMaxWorkers: 14 },
		),
		{ PATH: "/bin", CINDY_VITEST_MAX_WORKERS: "14" },
	);
});
