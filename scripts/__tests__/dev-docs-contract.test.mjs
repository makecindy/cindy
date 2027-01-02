import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import {
	RULE_INDEX_PATH,
	globToRegExp,
	loadRules,
	parseRuleHeader,
	renderIndex,
	ruleProblems,
	rulesForFiles,
} from "../rule-index.mjs";
import { classifyCiChanges } from "../ci-changes.mjs";
import { DESKTOP_VITEST_UNIT_INCLUDE } from "../ci-desktop-related.mjs";
import { readAllFiles } from "../test-workspaces.mjs";
import { DESKTOP_TYPECHECK_SHARDS } from "../../apps/desktop/scripts/typecheck-all.mjs";

const ROOT = path.resolve(fileURLToPath(new URL("../..", import.meta.url)));
const CONTRIBUTING_DOCS = ["CONTRIBUTING.md", "CONTRIBUTING.en.md"];
const COMMAND_CHECKED_DOCS = [
	"AGENTS.md",
	...CONTRIBUTING_DOCS,
	"docs/dev-rules/development-workflow.md",
	"docs/dev-rules/environment-setup.md",
	"docs/dev-rules/desktop-development.md",
	"docs/dev-rules/mobile-development.md",
	"apps/desktop/README.md",
];
const WORKSPACES = new Map([
	["desktop", "apps/desktop/package.json"],
	["mobile", "apps/mobile/package.json"],
]);
const PNPM_BUILTINS = new Set(["install", "--version"]);

function readText(relativePath) {
	return fs.readFileSync(path.join(ROOT, relativePath), "utf8");
}

function readJson(relativePath) {
	return JSON.parse(readText(relativePath));
}

function readSupportedLocales(relativePath) {
	const declaration = readText(relativePath).match(/SUPPORTED_LOCALES\s*=\s*\[([^\]]*)\]/s)?.[1];
	const locales = declaration
		? [...declaration.matchAll(/["']([^"']+)["']/g)].map((match) => match[1])
		: [];
	assert.ok(locales.length, `${relativePath} must declare SUPPORTED_LOCALES`);
	return locales;
}

function workflowJob(workflow, jobId) {
	const lines = workflow.split(/\r?\n/);
	const start = lines.findIndex((line) => line === `  ${jobId}:`);
	if (start === -1) return undefined;
	const endOffset = lines
		.slice(start + 1)
		.findIndex((line) => /^  [a-zA-Z0-9_-]+:$/.test(line));
	const end = endOffset === -1 ? lines.length : start + 1 + endOffset;
	return lines.slice(start + 1, end).join("\n");
}

function shellLines(relativePath) {
	const markdown = readText(relativePath);
	return [...markdown.matchAll(/```(?:bash|sh)?\r?\n([\s\S]*?)```/g)]
		.flatMap((match) => match[1].split(/\r?\n/))
		.map((line) => line.trim())
		.filter((line) => line.startsWith("pnpm "));
}

function assertPnpmCommandExists(line, rootPackage) {
	const tokens = line.split(/\s+/);
	if (tokens[1] === "--filter") {
		const selector = tokens[2];
		const command = tokens[3];
		const workspaceManifest = WORKSPACES.get(selector);
		assert.ok(workspaceManifest, `unknown workspace selector in documented command: ${line}`);
		const workspacePackage = readJson(workspaceManifest);
		if (command === "exec") {
			const binary = tokens[4];
			assert.ok(
				workspacePackage.dependencies?.[binary] || workspacePackage.devDependencies?.[binary],
				`documented binary '${binary}' is not declared by ${workspaceManifest}: ${line}`,
			);
			return;
		}
		assert.ok(
			workspacePackage.scripts?.[command],
			`documented script '${command}' is missing from ${workspaceManifest}: ${line}`,
		);
		return;
	}

	const command = tokens[1];
	if (PNPM_BUILTINS.has(command)) return;
	assert.ok(rootPackage.scripts?.[command], `documented root script is missing: ${line}`);
}

function stripCodeSpans(text) {
	return (
		text
			.replace(/^[ \t]*```[\s\S]*?^[ \t]*```/gm, "")
			.replace(/(`+)(?:(?!\1)[^\n])*?\1/g, "")
	);
}

function localMarkdownLinks(relativePath) {
	return [...stripCodeSpans(readText(relativePath)).matchAll(/\[[^\]]*\]\(([^)]+)\)/g)]
		.map((match) => match[1].trim())
		.filter((target) => !/^(?:https?:|mailto:|#)/.test(target));
}

function listLinkCheckedDocs() {
	const agentDocs = execFileSync("git", [
		"ls-files", "-z", "--cached", "--others", "--exclude-standard", "--",
		"AGENTS.md", ":(glob)apps/**/AGENTS.md", ":(glob)packages/**/AGENTS.md",
	], { cwd: ROOT, encoding: "utf8" }).split("\0").filter((relativePath) =>
		relativePath && fs.existsSync(path.join(ROOT, relativePath)));
	const out = ["AGENTS.md", "REVIEW.md", ...agentDocs, ...CONTRIBUTING_DOCS];
	const walk = (relativeDir) => {
		for (const entry of fs.readdirSync(path.join(ROOT, relativeDir), { withFileTypes: true })) {
			const relativePath = path.join(relativeDir, entry.name);
			if (entry.isDirectory()) walk(relativePath);
			else if (entry.name.endsWith(".md")) out.push(relativePath);
		}
	};
	walk("docs");
	return [...new Set(out)].sort();
}

test("developer docs only document pnpm commands that exist", () => {
	const rootPackage = readJson("package.json");
	for (const relativePath of COMMAND_CHECKED_DOCS) {
		for (const line of shellLines(relativePath)) {
			assertPnpmCommandExists(line, rootPackage);
		}
	}
});

test("CONTRIBUTING docs link to AGENTS and do not duplicate fenced pnpm command blocks", () => {
	for (const relativePath of CONTRIBUTING_DOCS) {
		assert.match(readText(relativePath), /\bAGENTS\.md\b/);
		assert.equal(shellLines(relativePath).length, 0, `${relativePath} must link to AGENTS.md or package.json scripts`);
	}
});

test("developer documentation links resolve", () => {
	for (const relativePath of listLinkCheckedDocs()) {
		const sourceDir = path.dirname(path.join(ROOT, relativePath));
		for (const target of localMarkdownLinks(relativePath)) {
			const fileTarget = decodeURIComponent(target.split("#", 1)[0]);
			assert.ok(
				fs.existsSync(path.resolve(sourceDir, fileTarget)),
				`broken local link in ${relativePath}: ${target}`,
			);
		}
	}
});

test("login-all-hifi embeds generated truth as a script-safe static literal", () => {
	const html = readText("docs/design-previews/login-all-hifi/index.html");
	const match = html.match(/<script id="qa-truth">const RAW = ([\s\S]*?)<\/script>/);
	assert.ok(match, "login-all-hifi must define RAW directly from its generated truth literal");
	assert.doesNotMatch(
		html,
		/document\.getElementById\(["']qa-truth["']\)\.textContent/,
		"generated truth must not re-enter HTML rendering through DOM text",
	);
	assert.deepEqual(JSON.parse(match[1]), readJson("docs/design-previews/login-all-hifi/truth.json"));
});

test("login QA preview countdowns match Desktop and Mobile product constants", () => {
	const desktopMs = Number(readText("apps/desktop/src/renderer/components/login/loginDesignTokens.ts")
		.match(/RESEND_COUNTDOWN_MS\s*=\s*([\d_]+)/)?.[1].replaceAll("_", ""));
	const mobileSeconds = Number(readText("apps/mobile/src/auth/loginSkinLayout.ts")
		.match(/RESEND_COUNTDOWN_SECONDS\s*=\s*([\d_]+)/)?.[1].replaceAll("_", ""));
	assert.ok(desktopMs > 0 && mobileSeconds > 0);
	assert.equal(desktopMs, mobileSeconds * 1000);
	for (const demo of ["login-flow-hifi", "login-all-hifi"]) {
		const dir = `docs/design-previews/${demo}`;
		const truth = readJson(`${dir}/truth.json`);
		const block = readText(`${dir}/index.html`).match(/<script id="qa-truth"[^>]*>([\s\S]*?)<\/script>/);
		assert.ok(block, `${demo} must embed truth`);
		assert.deepEqual(JSON.parse(block[1].replace(/^const RAW = /, "")), truth);
		assert.equal((truth.desk ?? truth).constants.resendCountdownMs.value, desktopMs, demo);
		if (truth.mobile) assert.equal(truth.mobile.constants.resendSeconds.value, mobileSeconds, demo);
	}
});

test("current locale-aware QA artifacts cover every supported locale", () => {
	const supportedLocales = readSupportedLocales("apps/desktop/src/shared/locale.ts");
	assert.deepEqual(
		readSupportedLocales("apps/mobile/src/i18n/locale.ts"),
		supportedLocales,
		"Desktop and Mobile must expose the same concrete locale set",
	);
	const expectedSet = [...supportedLocales].sort();
	const currentLoginDemos = [
		{
			dir: "docs/design-previews/login-flow-hifi",
			copyPaths: [["copy"]],
		},
		{
			dir: "docs/design-previews/login-all-hifi",
			copyPaths: [["desk", "copy"], ["mobile", "copy"]],
		},
		{
			dir: "docs/design-previews/login-deletion-bubble",
			copyPaths: [["desktop", "copy"], ["mobile", "copy"]],
		},
	];

	for (const { dir, copyPaths } of currentLoginDemos) {
		const spec = readJson(`${dir}/spec.json`);
		const truth = readJson(`${dir}/truth.json`);
		assert.deepEqual(spec.matrix.langs, supportedLocales, `${dir} matrix locale order drifted`);
		assert.deepEqual(
			truth.supportedLocales.map(({ value }) => value),
			supportedLocales,
			`${dir} embedded locale order drifted`,
		);
		assert.deepEqual(
			[...new Set(spec.verify.cases.map(({ prefs }) => prefs.lang))].sort(),
			expectedSet,
			`${dir} representative cases must exercise every supported locale`,
		);
		for (const copyPath of copyPaths) {
			const copy = copyPath.reduce((value, key) => value?.[key], truth);
			assert.deepEqual(
				Object.keys(copy ?? {}).sort(),
				expectedSet,
				`${dir} truth ${copyPath.join(".")} locale coverage drifted`,
			);
		}
	}

	for (const dir of ["docs/design-previews/login-deletion-bubble"]) {
		const html = readText(`${dir}/index.html`);
		const embedded = html.match(
			/<script id="qa-truth" type="application\/json">([\s\S]*?)<\/script>/,
		)?.[1];
		assert.ok(embedded, `${dir} must embed generated truth`);
		assert.deepEqual(JSON.parse(embedded), readJson(`${dir}/truth.json`), `${dir} embedded truth drifted`);
	}
});

test("runtime versions and the docs contract are code-owned", () => {
	const rootPackage = readJson("package.json");
	assert.equal(rootPackage.engines.node, ">=22.13");
	assert.equal(rootPackage.engines.pnpm, ">=11.25 <12");
	assert.match(rootPackage.packageManager, /^pnpm@11\./);
	assert.match(rootPackage.scripts["test:runner"], /scripts\/__tests__\/dev-docs-contract\.test\.mjs/);
});

function assertCompleteShardMatrix(job) {
	const matrix = /^        shard: \[([\d, ]+)\]$/m.exec(job);
	assert.ok(matrix, "unit shard job must declare a numeric shard matrix");
	const indexes = matrix[1].split(",").map((value) => Number(value.trim()));
	const count = indexes.length;
	assert.ok(count >= 2, "unit shard job must split the tier across parallel jobs");
	assert.deepEqual(indexes, Array.from({ length: count }, (_, i) => i + 1));
	assert.match(job, new RegExp(`^      XDT_UNIT_TEST_SHARD: \\$\\{\\{ matrix\\.shard \\}\\}/${count}$`, "m"));
	assert.match(job, /^      fail-fast: false$/m);
}

test("client CI keeps the complete sharded and targeted unit gates on Windows", () => {
	const workflow = readText(".github/workflows/ci.yml");
	const changes = workflowJob(workflow, "changes");
	assert.ok(changes, "client CI must define the lightweight change classifier");
	assert.match(changes, /^        run: node scripts\/ci-changes\.mjs$/m);
	assert.match(changes, /sparse-checkout-cone-mode:\s*false/);
	assert.doesNotMatch(changes, /fetch-depth:\s*0/);

	const shards = workflowJob(workflow, "windows-unit-shards");
	assert.ok(shards, "client CI must define Windows desktop unit shards");
	assert.match(shards, /^    needs: changes$/m);
	assert.match(
		shards,
		/^    if: needs\.changes\.outputs\.desktop_unit_mode == 'full' \|\| needs\.changes\.outputs\.desktop_unit_mode == 'scoped'$/m,
	);
	assert.match(shards, /^    runs-on: windows-latest$/m);
	assertCompleteShardMatrix(shards);
	assert.match(shards, /^        run: pnpm run test:desktop:ci$/m);
	assert.doesNotMatch(shards, /pnpm test:unit(?:\s|$)/);
	assert.doesNotMatch(shards, /pnpm test:runner/);

	const targeted = workflowJob(workflow, "windows-desktop-targeted");
	assert.ok(targeted, "client CI must define Windows targeted desktop unit tests");
	assert.match(targeted, /^    needs: changes$/m);
	assert.match(targeted, /^    if: needs\.changes\.outputs\.desktop_unit_mode == 'targeted'$/m);
	assert.match(targeted, /^    runs-on: windows-latest$/m);
	assert.match(targeted, /^        run: pnpm run test:desktop:ci -- --mode targeted$/m);

	const mobileUnit = workflowJob(workflow, "windows-mobile-unit");
	assert.ok(mobileUnit, "client CI must define Windows mobile unit tests");
	assert.match(mobileUnit, /^    needs: changes$/m);
	assert.match(mobileUnit, /^    if: needs\.changes\.outputs\.mobile_unit == 'true'$/m);
	assert.match(mobileUnit, /^    runs-on: windows-latest$/m);
	assertCompleteShardMatrix(mobileUnit);
	assert.match(mobileUnit, /^        run: pnpm run test:workspaces --tier unit --workspace mobile$/m);

	const packagesUnit = workflowJob(workflow, "windows-packages-unit");
	assert.ok(packagesUnit, "client CI must define Windows package unit tests");
	assert.match(packagesUnit, /^    needs: changes$/m);
	assert.match(packagesUnit, /^    if: needs\.changes\.outputs\.packages_unit == 'true'$/m);
	assert.match(packagesUnit, /^    runs-on: windows-latest$/m);
	assert.match(packagesUnit, /pnpm run test:workspaces --tier unit --workspace \$env:PACKAGES_WORKSPACES/);
	assert.match(packagesUnit, /pnpm run test:workspaces --tier unit --exclude-workspace desktop,mobile/);

	const runnerChecks = workflowJob(workflow, "windows-runner-checks");
	assert.ok(runnerChecks, "client CI must run Windows runner/DB checks once");
	assert.match(runnerChecks, /^    needs: changes$/m);
	assert.match(runnerChecks, /^    if: needs\.changes\.outputs\.windows_runner_checks == 'true'$/m);
	assert.match(runnerChecks, /^    runs-on: windows-latest$/m);
	assert.doesNotMatch(runnerChecks, /^    strategy:/m);
	assert.equal([...runnerChecks.matchAll(/^        run: pnpm test:runner$/gm)].length, 1);
	assert.match(runnerChecks, /botCanonicalSession\.test\.ts/);
	assert.match(runnerChecks, /^        run: pnpm --dir apps\/desktop exec vitest run src\/main\/maker-ipc\/__tests__\/botGroupWorkDir\.git-integration\.test\.ts --maxWorkers=1$/m);
	assert.match(runnerChecks, /^          lfs: true$/m);
	assert.doesNotMatch(runnerChecks, /^          fetch-depth: 0$/m);
	assert.match(runnerChecks, /^      - name: Fetch comparison base commit$/m);
	assert.match(runnerChecks, /^        id: database-changes\r?\n        run: node scripts\/ci-database-tests\.mjs detect$/m);
	assert.match(runnerChecks, /^        if: needs\.changes\.outputs\.database_maybe == 'true' && steps\.database-changes\.outputs\.required == 'true'\r?\n        run: node scripts\/ci-database-tests\.mjs run$/m);
	assert.doesNotMatch(runnerChecks, /continue-on-error:/);
	const events = workflow.slice(workflow.indexOf('\non:'), workflow.indexOf('\npermissions:'));
	for (const event of ['pull_request', 'merge_group', 'push', 'workflow_dispatch']) {
		assert.match(events, new RegExp(`^  ${event}:`, 'm'));
	}
	assert.doesNotMatch(events, /paths(?:-ignore)?:/);
	assert.match(workflow, /^  cancel-in-progress: \$\{\{ github\.event_name != 'push' \}\}$/m);

	const gate = workflowJob(workflow, "windows-unit");
	assert.ok(gate, "client CI must preserve the stable Windows unit check");
	assert.match(gate, /^    name: Windows unit tests$/m);
	assert.match(gate, /^    if: \$\{\{ always\(\) \}\}$/m);
	for (const dep of [
		"changes",
		"windows-unit-shards",
		"windows-desktop-targeted",
		"windows-mobile-unit",
		"windows-packages-unit",
		"windows-runner-checks",
	]) {
		assert.match(gate, new RegExp(`^      - ${dep}$`, "m"));
	}
	assert.match(gate, /^          CHANGES_RESULT: \$\{\{ needs\.changes\.result \}\}$/m);
	assert.match(gate, /^          test "\$CHANGES_RESULT" = "success"$/m);
	assert.match(gate, /true:success\|false:skipped/);
	assert.match(gate, /full:success:skipped\|scoped:success:skipped/);
	assert.match(gate, /targeted:skipped:success/);
	assert.match(gate, /none:skipped:skipped/);
});

test("client CI runs Linux checks, guards, runner tests, and unit suites in parallel behind stable verify", () => {
	const workflow = readText(".github/workflows/ci.yml");
	const rootPackage = readJson("package.json");
	assert.match(rootPackage.scripts["test:runner:contracts"], /scripts\/__tests__\/dev-docs-contract\.test\.mjs/);
	assert.equal(rootPackage.scripts["test:desktop:ci"], "node scripts/ci-desktop-related.mjs");

	const checks = workflowJob(workflow, "verify-checks");
	assert.ok(checks, "client CI must define Linux verification checks");
	assert.match(checks, /^    needs: changes$/m);
	assert.doesNotMatch(checks, /^    if:/m);
	assert.doesNotMatch(checks, /^          fetch-depth: 0$/m);
	assert.match(checks, /^      - name: Fetch comparison base commit$/m);
	assert.match(checks, /^        run: pnpm test:runner:contracts$/m);
	assert.match(checks, /^      - name: Check unit test hygiene\r?\n        run: pnpm check:test-hygiene$/m);
	assert.doesNotMatch(checks, /node scripts\/test-workspaces\.mjs --tier unit/);

	const guards = workflowJob(workflow, "verify-guards");
	assert.ok(guards, "client CI must run source-contract guards in parallel");
	assert.match(guards, /^    needs: changes$/m);
	assert.match(guards, /^    if: needs\.changes\.outputs\.verify_guards == 'true'$/m);
	assert.match(guards, /pnpm run test:workspaces --tier guard --workspace "\$GUARD_WORKSPACES"/);
	assert.match(guards, /pnpm test:guard/);

	const runnerTests = workflowJob(workflow, "linux-runner-tests");
	assert.ok(runnerTests, "client CI must run full Linux test runner self-tests when scripts/infra change");
	assert.match(runnerTests, /^    needs: changes$/m);
	assert.match(runnerTests, /^    if: needs\.changes\.outputs\.runner_full == 'true'$/m);
	assert.match(runnerTests, /^        run: pnpm test:runner$/m);

	const tcMain = workflowJob(workflow, "typecheck-desktop-main");
	assert.ok(tcMain, "client CI must run Desktop main typecheck in parallel");
	assert.match(tcMain, /^    needs: changes$/m);
	assert.match(tcMain, /^    if: needs\.changes\.outputs\.desktop_main_typecheck == 'true'$/m);
	assert.match(tcMain, /node scripts\/check-typecheck-shards\.mjs/);
	assert.match(tcMain, /^          node scripts\/typecheck-shard\.mjs tsconfig\.main\.json$/m);
	assert.match(tcMain, /^          node scripts\/typecheck-shard\.mjs tsconfig\.main-tests\.json$/m);
	assert.doesNotMatch(tcMain, /max-old-space-size/);

	const tcRenderer = workflowJob(workflow, "typecheck-desktop-renderer");
	assert.ok(tcRenderer, "client CI must run Desktop renderer typecheck in parallel");
	assert.match(tcRenderer, /^    needs: changes$/m);
	assert.match(tcRenderer, /^    if: needs\.changes\.outputs\.desktop_renderer_typecheck == 'true'$/m);
	assert.match(tcRenderer, /node scripts\/check-typecheck-shards\.mjs/);
	assert.match(tcRenderer, /^          node scripts\/typecheck-shard\.mjs tsconfig\.renderer\.json$/m);
	assert.doesNotMatch(tcRenderer, /max-old-space-size/);

	const ciShards = (job) =>
		[...job.matchAll(/^          node scripts\/typecheck-shard\.mjs (\S+)$/gm)].map((match) => match[1]);
	const isRendererShard = (shard) => shard.startsWith("tsconfig.renderer");
	assert.deepEqual(
		ciShards(tcRenderer).sort(),
		DESKTOP_TYPECHECK_SHARDS.filter(isRendererShard).sort(),
		"Desktop renderer CI job must run every renderer typecheck shard",
	);
	assert.deepEqual(
		ciShards(tcMain).sort(),
		DESKTOP_TYPECHECK_SHARDS.filter((shard) => !isRendererShard(shard)).sort(),
		"Desktop main CI job must run every main typecheck shard",
	);

	const tcMobile = workflowJob(workflow, "typecheck-mobile");
	assert.ok(tcMobile, "client CI must run Mobile typecheck in parallel");
	assert.match(tcMobile, /^    needs: changes$/m);
	assert.match(tcMobile, /^    if: needs\.changes\.outputs\.mobile_typecheck == 'true'$/m);
	assert.match(tcMobile, /^        run: pnpm mobile:typecheck$/m);

	const shards = workflowJob(workflow, "linux-unit-shards");
	assert.ok(shards, "client CI must define Linux desktop unit shards");
	assert.match(shards, /^    needs: changes$/m);
	assert.match(
		shards,
		/^    if: needs\.changes\.outputs\.desktop_unit_mode == 'full' \|\| needs\.changes\.outputs\.desktop_unit_mode == 'scoped'$/m,
	);
	assert.match(shards, /^    runs-on: ubuntu-latest$/m);
	assertCompleteShardMatrix(shards);
	assert.match(shards, /^        run: pnpm run test:desktop:ci$/m);
	assert.doesNotMatch(shards, /pnpm test:(?:unit|runner)/);

	const targeted = workflowJob(workflow, "linux-desktop-targeted");
	assert.ok(targeted, "client CI must define Linux targeted desktop unit tests");
	assert.match(targeted, /^    needs: changes$/m);
	assert.match(targeted, /^    if: needs\.changes\.outputs\.desktop_unit_mode == 'targeted'$/m);
	assert.match(targeted, /^        run: pnpm run test:desktop:ci -- --mode targeted$/m);

	const mobileUnit = workflowJob(workflow, "linux-mobile-unit");
	assert.ok(mobileUnit, "client CI must define Linux mobile unit tests");
	assert.match(mobileUnit, /^    needs: changes$/m);
	assert.match(mobileUnit, /^    if: needs\.changes\.outputs\.mobile_unit == 'true'$/m);
	assert.match(mobileUnit, /^        run: pnpm run test:workspaces --tier unit --workspace mobile$/m);

	const packagesUnit = workflowJob(workflow, "linux-packages-unit");
	assert.ok(packagesUnit, "client CI must define Linux package unit tests");
	assert.match(packagesUnit, /^    needs: changes$/m);
	assert.match(packagesUnit, /^    if: needs\.changes\.outputs\.packages_unit == 'true'$/m);
	assert.match(packagesUnit, /pnpm run test:workspaces --tier unit --workspace "\$PACKAGES_WORKSPACES"/);
	assert.match(packagesUnit, /pnpm run test:workspaces --tier unit --exclude-workspace desktop,mobile/);
	assert.equal([...packagesUnit.matchAll(/--tier integration --workspace @cindy\/maker-pi-manager/g)].length, 1);

	const gate = workflowJob(workflow, "verify");
	assert.ok(gate, "client CI must preserve the stable verify check");
	assert.match(gate, /^    name: verify$/m);
	assert.match(gate, /^    if: \$\{\{ always\(\) \}\}$/m);
	for (const dep of [
		"changes",
		"verify-checks",
		"verify-guards",
		"linux-runner-tests",
		"typecheck-desktop-main",
		"typecheck-desktop-renderer",
		"typecheck-mobile",
		"linux-unit-shards",
		"linux-desktop-targeted",
		"linux-mobile-unit",
		"linux-packages-unit",
		"host-regressions",
		"host-regressions-targeted",
	]) {
		assert.match(gate, new RegExp(`^      - ${dep}$`, "m"));
	}
	assert.match(gate, /^          CHANGES_RESULT: \$\{\{ needs\.changes\.result \}\}$/m);
	assert.match(gate, /^          HOST_MODE: \$\{\{ needs\.changes\.outputs\.host_mode \}\}$/m);
	assert.match(gate, /^          HOST_REGRESSIONS_TARGETED_RESULT: \$\{\{ needs\.host-regressions-targeted\.result \}\}$/m);
	assert.match(gate, /^          test "\$CHANGES_RESULT" = "success"$/m);
	assert.match(gate, /true:success\|false:skipped/);
	assert.match(gate, /full:success:skipped\|scoped:success:skipped/);
	assert.match(gate, /targeted:skipped:success/);
	assert.match(gate, /none:skipped:skipped/);
	assert.match(gate, /check_host_gate "\$HOST_MODE" "\$HOST_REGRESSIONS_RESULT" "\$HOST_REGRESSIONS_TARGETED_RESULT"/);
	const host = workflowJob(workflow, "host-regressions");
	assert.match(host, /^    needs: changes$/m);
	assert.match(host, /^    if: needs\.changes\.outputs\.host_mode == 'full'$/m);
	assert.match(host, /^      - name: Load Host acceptance scripts \(imports only\)\r?\n        if: matrix\.os == 'ubuntu-latest' && matrix\.shard == 6$/m);
	const hostTargeted = workflowJob(workflow, "host-regressions-targeted");
	assert.ok(hostTargeted, "client CI must define targeted Host regression job");
	assert.match(hostTargeted, /^    needs: changes$/m);
	assert.match(hostTargeted, /^    if: needs\.changes\.outputs\.host_mode == 'targeted'$/m);
	assert.match(hostTargeted, /^        run: pnpm --filter @cindy\/host test:files$/m);
	assert.match(hostTargeted, /^        run: pnpm --filter @cindy\/host typecheck$/m);
});

test("ci-changes runner classification covers the packaged native ABI smoke entries", () => {
	for (const entry of [
		"apps/desktop/src/main/nativeAbiSmokeTrace.ts",
		"apps/desktop/src/main/packagedNativeAbiSmoke.ts",
	]) {
		assert.equal(classifyCiChanges([entry]).runner_full, true, `ci-changes misses native ABI runner coverage: ${entry}`);
	}
});

test("cross-app relative references stay covered by ci-changes and Desktop Vitest include stays in sync", () => {
	const vitestConfig = readText("apps/desktop/vitest.config.ts");
	const includeBlock = vitestConfig.match(/const desktopTestInclude = \[([\s\S]*?)\];/)?.[1];
	assert.ok(includeBlock, "apps/desktop/vitest.config.ts must define desktopTestInclude");
	const configuredPatterns = [...includeBlock.matchAll(/['"]([^'"]+)['"]/g)].map((m) => m[1]);
	assert.deepEqual(
		[...DESKTOP_VITEST_UNIT_INCLUDE],
		configuredPatterns,
		"DESKTOP_VITEST_UNIT_INCLUDE in scripts/ci-desktop-related.mjs drifted from apps/desktop/vitest.config.ts",
	);

	const JS_TS_RE = /\.[cm]?[jt]sx?$/;
	const isInspectableFile = (file) =>
		(JS_TS_RE.test(file) && !file.endsWith(".d.ts")) ||
		/(?:^|\/)tsconfig(?:\.[^/]+)?\.json$/.test(file);
	const desktopRawFiles = readAllFiles(path.join(ROOT, "apps/desktop")).map((file) => `apps/desktop/${file}`);
	const mobileRawFiles = readAllFiles(path.join(ROOT, "apps/mobile")).map((file) => `apps/mobile/${file}`);
	const remoteDaemonRawFiles = fs.existsSync(path.join(ROOT, "apps/remote-daemon"))
		? readAllFiles(path.join(ROOT, "apps/remote-daemon")).map((file) => `apps/remote-daemon/${file}`)
		: [];
	const desktopKnown = new Set(desktopRawFiles);
	const mobileKnown = new Set(mobileRawFiles);
	const remoteDaemonKnown = new Set(remoteDaemonRawFiles);
	const collectAppFiles = (appDir) =>
		(appDir === "apps/desktop"
			? desktopRawFiles
			: appDir === "apps/mobile"
				? mobileRawFiles
				: appDir === "apps/remote-daemon"
					? remoteDaemonRawFiles
					: readAllFiles(path.join(ROOT, appDir)).map((file) => `${appDir}/${file}`)
		).filter(isInspectableFile);

	const extractCrossAppTargets = (sourceFile, sourceText, targetPrefix, { includeExplicitRepoPaths = true } = {}) => {
		const targets = new Set();
		const dir = path.posix.dirname(sourceFile);
		for (const line of sourceText.split(/\r?\n/)) {
			const trimmed = line.trim();
			if (trimmed.startsWith("//") || trimmed.startsWith("*") || trimmed.startsWith("/*")) {
				continue;
			}
			for (const match of line.matchAll(/['"]((?:\.\.\/)+[^'"\r\n]+)['"]/g)) {
				const raw = match[1].replace(/[?#].*$/, "").replace(/\/+$/, "");
				const resolved = path.posix.normalize(path.posix.join(dir, raw));
				if (resolved.startsWith(targetPrefix)) {
					targets.add(resolved);
				}
			}
			if (includeExplicitRepoPaths) {
				const escaped = targetPrefix.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
				for (const match of line.matchAll(new RegExp(`['"](${escaped}[^'"\\r\\n]+)['"]`, "g"))) {
					const raw = match[1].replace(/[?#].*$/, "");
					if (raw.endsWith("/")) continue;
					const resolved = path.posix.normalize(raw);
					if (resolved.startsWith(targetPrefix)) {
						targets.add(resolved);
					}
				}
			}
		}
		return [...targets];
	};

	const normalizeTargetForClassification = (target) => {
		const clean = target.replace(/\/+$/, "");
		const abs = path.join(ROOT, ...clean.split("/"));
		if (fs.existsSync(abs)) {
			if (fs.statSync(abs).isDirectory()) return `${clean}/index.ts`;
			return clean;
		}
		const stem = clean.replace(/\.(?:[cm]?js|jsx)$/, "");
		for (const ext of [".ts", ".tsx", ".mts", ".js", ".mjs", ".json"]) {
			if (fs.existsSync(path.join(ROOT, ...`${stem}${ext}`.split("/")))) {
				return `${stem}${ext}`;
			}
		}
		return `${stem}.ts`;
	};

	const extractRuntimeImportSpecs = (source) => {
		const cleaned = source.replace(
			/^\s*(?:import|export)\s+type\b[\s\S]*?(?:from\s+['"][^'"]+['"]|;)/gm,
			"",
		);
		const specs = new Set();
		for (const match of cleaned.matchAll(
			/(?:^|[^\w$])(?:from\s+|(?:import|export)\s+|(?:import|require)\s*\(\s*)['"]([^'"\r\n]+)['"]/gm,
		)) {
			const spec = match[1].replace(/[?#].*$/, "");
			if (spec) specs.add(spec);
		}
		return [...specs];
	};

	const resolveModuleInSet = (importer, spec, knownSet, aliasTarget) => {
		let base = null;
		if (aliasTarget && spec.startsWith("@/")) {
			base = `${aliasTarget}${spec.slice(2)}`;
		} else if (spec.startsWith("./") || spec.startsWith("../")) {
			base = path.posix.normalize(path.posix.join(path.posix.dirname(importer), spec));
		}
		if (!base) return null;
		if (knownSet.has(base)) return base;
		const stripped = base.replace(/\.(?:[cm]?js|jsx)$/, "");
		for (const ext of [".ts", ".tsx", ".mts", ".cts", ".js", ".jsx", ".mjs", ".cjs", ".json"]) {
			if (knownSet.has(`${stripped}${ext}`)) return `${stripped}${ext}`;
			if (knownSet.has(`${base}${ext}`)) return `${base}${ext}`;
			if (knownSet.has(`${base}/index${ext}`)) return `${base}/index${ext}`;
		}
		return null;
	};

	const traceRuntimeClosure = (entrySeeds, knownSet, aliasTarget) => {
		const visited = new Set();
		const queue = [];
		for (const seed of entrySeeds) {
			if (knownSet.has(seed) && JS_TS_RE.test(seed) && !visited.has(seed)) {
				visited.add(seed);
				queue.push(seed);
			}
		}
		while (queue.length > 0) {
			const current = queue.pop();
			const src = readText(current);
			for (const spec of extractRuntimeImportSpecs(src)) {
				const next = resolveModuleInSet(current, spec, knownSet, aliasTarget);
				if (next && !visited.has(next)) {
					visited.add(next);
					if (JS_TS_RE.test(next)) queue.push(next);
				}
			}
		}
		return [...visited].sort();
	};

	const uncovered = [];
	const desktopImportedMobileSeeds = new Set();
	const desktopImportedRemoteDaemonSeeds = new Set();
	const mobileImportedDesktopSeeds = new Set();
	const hostImportedMobileSeeds = new Set();
	const hostImportedDesktopSeeds = new Set();
	const hostImportedRemoteDaemonSeeds = new Set();
	const remoteDaemonImportedDesktopSeeds = new Set();

	const targetExistsOnDisk = (target) => {
		const clean = target.replace(/\/+$/, "");
		const abs = path.join(ROOT, ...clean.split("/"));
		if (fs.existsSync(abs)) return true;
		const stem = clean.replace(/\.(?:[cm]?js|jsx)$/, "");
		return [".ts", ".tsx", ".mts", ".js", ".mjs", ".json"].some((ext) =>
			fs.existsSync(path.join(ROOT, ...`${stem}${ext}`.split("/"))),
		);
	};

	const triggersDesktopGuard = (probe) => {
		const c = classifyCiChanges([probe]);
		return (
			c.verify_guards &&
			(c.guard_workspaces === "" || c.guard_workspaces.split(",").includes("apps/desktop"))
		);
	};

	for (const file of collectAppFiles("apps/desktop")) {
		const isMainNonTest =
			file.startsWith("apps/desktop/src/main/") &&
			!file.includes("/__tests__/") &&
			!/\.(?:test|spec)\./.test(file);
		const isGuardTest = file.endsWith(".guard.test.ts") || file.endsWith(".guard.test.tsx");
		const text = readText(file);
		if (text.includes("mobile")) {
			for (const target of extractCrossAppTargets(file, text, "apps/mobile/")) {
				const probe = normalizeTargetForClassification(target);
				if (classifyCiChanges([probe]).desktop_unit_mode === "none") {
					uncovered.push(`desktop file ${file} references ${target} (probe ${probe}) without triggering desktop`);
				}
			}
			for (const spec of extractRuntimeImportSpecs(text)) {
				if (!spec.includes("mobile")) continue;
				const resolved = resolveModuleInSet(file, spec, mobileKnown, "apps/mobile/src/");
				if (resolved) desktopImportedMobileSeeds.add(resolved);
			}
		}
		if (text.includes("remote-daemon")) {
			for (const target of extractCrossAppTargets(file, text, "apps/remote-daemon/")) {
				if (!targetExistsOnDisk(target)) continue;
				const probe = normalizeTargetForClassification(target);
				const c = classifyCiChanges([probe]);
				if (c.desktop_unit_mode !== "full" || !c.desktop_main_typecheck || !c.desktop_renderer_typecheck) {
					uncovered.push(`desktop file ${file} references ${target} (probe ${probe}) without triggering full desktop`);
				}
			}
			for (const spec of extractRuntimeImportSpecs(text)) {
				if (!spec.includes("remote-daemon")) continue;
				const resolved = resolveModuleInSet(file, spec, remoteDaemonKnown, null);
				if (resolved) desktopImportedRemoteDaemonSeeds.add(resolved);
			}
		}
		if (text.includes("apps/host/") || text.includes("../host/")) {
			for (const target of extractCrossAppTargets(file, text, "apps/host/")) {
				if (!targetExistsOnDisk(target)) continue;
				const probe = normalizeTargetForClassification(target);
				const ok = isGuardTest
					? triggersDesktopGuard(probe)
					: classifyCiChanges([probe]).desktop_unit_mode !== "none";
				if (!ok) {
					uncovered.push(`desktop file ${file} references ${target} (probe ${probe}) without triggering desktop`);
				}
			}
		}
		if (isMainNonTest && text.includes("renderer/")) {
			for (const target of extractCrossAppTargets(file, text, "apps/desktop/src/renderer/")) {
				if (target.includes("${")) continue;
				const probe = normalizeTargetForClassification(target);
				if (!classifyCiChanges([probe]).host) {
					uncovered.push(`desktop main file ${file} references ${target} (probe ${probe}) without triggering host`);
				}
			}
		}
	}
	for (const dep of traceRuntimeClosure(desktopImportedMobileSeeds, mobileKnown, "apps/mobile/src/")) {
		if (classifyCiChanges([dep]).desktop_unit_mode === "none") {
			uncovered.push(`desktop transitive mobile runtime dep ${dep} does not trigger desktop`);
		}
	}
	for (const dep of traceRuntimeClosure(desktopImportedRemoteDaemonSeeds, remoteDaemonKnown, null)) {
		const c = classifyCiChanges([dep]);
		if (c.desktop_unit_mode !== "full" || !c.desktop_main_typecheck || !c.desktop_renderer_typecheck) {
			uncovered.push(`desktop transitive remote-daemon runtime dep ${dep} does not trigger full desktop`);
		}
	}

	for (const file of collectAppFiles("apps/mobile")) {
		const text = readText(file);
		if (text.includes("desktop")) {
			for (const target of extractCrossAppTargets(file, text, "apps/desktop/")) {
				const probe = normalizeTargetForClassification(target);
				if (!classifyCiChanges([probe]).mobile_unit) {
					uncovered.push(`mobile file ${file} references ${target} (probe ${probe}) without triggering mobile`);
				}
			}
			for (const spec of extractRuntimeImportSpecs(text)) {
				if (!spec.includes("desktop")) continue;
				const resolved = resolveModuleInSet(file, spec, desktopKnown, "apps/desktop/src/renderer/");
				if (resolved) mobileImportedDesktopSeeds.add(resolved);
			}
		}
		if (text.includes("host")) {
			for (const target of extractCrossAppTargets(file, text, "apps/host/")) {
				const probe = normalizeTargetForClassification(target);
				if (!classifyCiChanges([probe]).mobile_unit) {
					uncovered.push(`mobile file ${file} references ${target} (probe ${probe}) without triggering mobile`);
				}
			}
		}
		if (text.includes("remote-daemon")) {
			for (const target of extractCrossAppTargets(file, text, "apps/remote-daemon/")) {
				if (!targetExistsOnDisk(target)) continue;
				const probe = normalizeTargetForClassification(target);
				if (!classifyCiChanges([probe]).mobile_unit) {
					uncovered.push(`mobile file ${file} references ${target} (probe ${probe}) without triggering mobile`);
				}
			}
		}
	}
	for (const dep of traceRuntimeClosure(mobileImportedDesktopSeeds, desktopKnown, "apps/desktop/src/renderer/")) {
		if (!classifyCiChanges([dep]).mobile_unit) {
			uncovered.push(`mobile transitive desktop runtime dep ${dep} does not trigger mobile`);
		}
	}

	for (const file of collectAppFiles("apps/host")) {
		const text = readText(file);
		for (const prefix of ["apps/desktop/src/renderer/", "apps/desktop/scripts/", "scripts/__tests__/", "apps/harmony/"]) {
			if (!text.includes(path.posix.basename(prefix))) continue;
			for (const target of extractCrossAppTargets(file, text, prefix)) {
				const probe = normalizeTargetForClassification(target);
				if (!classifyCiChanges([probe]).host) {
					uncovered.push(`host file ${file} references ${target} (probe ${probe}) without triggering host`);
				}
			}
		}
		if (text.includes("renderer") || text.includes("desktop/scripts/")) {
			for (const spec of extractRuntimeImportSpecs(text)) {
				if (!spec.includes("renderer") && !spec.includes("desktop/scripts/")) continue;
				const resolved = resolveModuleInSet(file, spec, desktopKnown, "apps/desktop/src/renderer/");
				if (resolved) hostImportedDesktopSeeds.add(resolved);
			}
		}
		if (text.includes("mobile")) {
			for (const target of extractCrossAppTargets(file, text, "apps/mobile/")) {
				const probe = normalizeTargetForClassification(target);
				if (!classifyCiChanges([probe]).host) {
					uncovered.push(`host file ${file} references ${target} (probe ${probe}) without triggering host`);
				}
			}
			for (const spec of extractRuntimeImportSpecs(text)) {
				if (!spec.includes("mobile")) continue;
				const resolved = resolveModuleInSet(file, spec, mobileKnown, "apps/mobile/src/");
				if (resolved) hostImportedMobileSeeds.add(resolved);
			}
		}
		if (text.includes("remote-daemon")) {
			for (const target of extractCrossAppTargets(file, text, "apps/remote-daemon/")) {
				if (!targetExistsOnDisk(target)) continue;
				const probe = normalizeTargetForClassification(target);
				if (!classifyCiChanges([probe]).host) {
					uncovered.push(`host file ${file} references ${target} (probe ${probe}) without triggering host`);
				}
			}
			for (const spec of extractRuntimeImportSpecs(text)) {
				if (!spec.includes("remote-daemon")) continue;
				const resolved = resolveModuleInSet(file, spec, remoteDaemonKnown, null);
				if (resolved) hostImportedRemoteDaemonSeeds.add(resolved);
			}
		}
		if (text.includes("packages/")) {
			for (const target of extractCrossAppTargets(file, text, "packages/")) {
				if (!targetExistsOnDisk(target)) continue;
				const probe = normalizeTargetForClassification(target);
				if (!classifyCiChanges([probe]).host) {
					uncovered.push(`host file ${file} references ${target} (probe ${probe}) without triggering host`);
				}
			}
		}
	}
	for (const dep of traceRuntimeClosure(hostImportedDesktopSeeds, desktopKnown, "apps/desktop/src/renderer/")) {
		if ((dep.startsWith("apps/desktop/src/renderer/") || dep.startsWith("apps/desktop/scripts/")) && !classifyCiChanges([dep]).host) {
			uncovered.push(`host transitive desktop runtime dep ${dep} does not trigger host`);
		}
	}
	for (const dep of traceRuntimeClosure(hostImportedMobileSeeds, mobileKnown, "apps/mobile/src/")) {
		if (!classifyCiChanges([dep]).host) {
			uncovered.push(`host transitive mobile runtime dep ${dep} does not trigger host`);
		}
	}
	for (const dep of traceRuntimeClosure(hostImportedRemoteDaemonSeeds, remoteDaemonKnown, null)) {
		if (!classifyCiChanges([dep]).host) {
			uncovered.push(`host transitive remote-daemon runtime dep ${dep} does not trigger host`);
		}
	}

	const triggersPackageWorkspace = (probe, workspaceCwd) => {
		const c = classifyCiChanges([probe]);
		return (
			c.packages_unit &&
			(c.packages_workspaces === "" ||
				c.packages_workspaces.split(",").includes(workspaceCwd))
		);
	};

	if (fs.existsSync(path.join(ROOT, "apps/remote-daemon"))) {
		for (const file of collectAppFiles("apps/remote-daemon")) {
			const text = readText(file);
			if (text.includes("desktop")) {
				for (const target of extractCrossAppTargets(file, text, "apps/desktop/")) {
					const probe = normalizeTargetForClassification(target);
					if (!triggersPackageWorkspace(probe, "apps/remote-daemon")) {
						uncovered.push(`remote-daemon file ${file} references ${target} (probe ${probe}) without triggering apps/remote-daemon`);
					}
				}
				for (const spec of extractRuntimeImportSpecs(text)) {
					if (!spec.includes("desktop")) continue;
					const resolved = resolveModuleInSet(file, spec, desktopKnown, "apps/desktop/src/renderer/");
					if (resolved) remoteDaemonImportedDesktopSeeds.add(resolved);
				}
			}
			for (const prefix of ["apps/mobile/", "apps/host/"]) {
				if (!text.includes(prefix.slice(5, -1))) continue;
				for (const target of extractCrossAppTargets(file, text, prefix)) {
					if (!targetExistsOnDisk(target)) continue;
					const probe = normalizeTargetForClassification(target);
					if (!triggersPackageWorkspace(probe, "apps/remote-daemon")) {
						uncovered.push(`remote-daemon file ${file} references ${target} (probe ${probe}) without triggering apps/remote-daemon`);
					}
				}
			}
		}
		for (const dep of traceRuntimeClosure(remoteDaemonImportedDesktopSeeds, desktopKnown, "apps/desktop/src/renderer/")) {
			if (!triggersPackageWorkspace(dep, "apps/remote-daemon")) {
				uncovered.push(`remote-daemon transitive desktop runtime dep ${dep} does not trigger apps/remote-daemon`);
			}
		}
	}

	const packageFiles = readAllFiles(path.join(ROOT, "packages"))
		.map((file) => `packages/${file}`)
		.filter((file) => JS_TS_RE.test(file) && !file.endsWith(".d.ts"))
		.filter((file) => !/\.(?:integration|e2e|git-integration)\.test\./.test(file))
		.filter((file) => !file.endsWith("/eslint.config.mjs"));
	for (const file of packageFiles) {
		const ownerPkg = file.split("/").slice(0, 2).join("/");
		const text = readText(file);
		if (!text.includes("apps/desktop") && !text.includes("apps/mobile")) continue;
		const includeExplicitRepoPaths = ownerPkg === "packages/design-tokens";
		for (const prefix of ["apps/desktop/", "apps/mobile/"]) {
			for (const target of extractCrossAppTargets(file, text, prefix, { includeExplicitRepoPaths })) {
				const abs = path.join(ROOT, ...target.split("/"));
				if (!fs.existsSync(abs) && !fs.existsSync(`${abs}.ts`) && !fs.existsSync(`${abs}.tsx`)) {
					continue;
				}
				const probe = normalizeTargetForClassification(target);
				if (!triggersPackageWorkspace(probe, ownerPkg)) {
					uncovered.push(`package file ${file} references ${target} (probe ${probe}) without triggering ${ownerPkg}`);
				}
			}
		}
	}

	const rootPkg = readJson("package.json");
	const parseNodeTestFiles = (script) =>
		script.split("&&")[0].replace(/^node\s+(?:--experimental-strip-types\s+)?--test\s+/, "").trim().split(/\s+/).filter(Boolean);
	const allRunnerFiles = parseNodeTestFiles(rootPkg.scripts["test:runner"]);
	const contractRunnerSet = new Set(parseNodeTestFiles(rootPkg.scripts["test:runner:contracts"]));
	const RUNNER_META_TESTS = new Set([
		"scripts/__tests__/test-workspaces.test.mjs",
		"scripts/__tests__/check-test-hygiene.test.mjs",
	]);
	for (const file of allRunnerFiles) {
		if (RUNNER_META_TESTS.has(file)) continue;
		const text = readText(file);
		if (!text.includes("../../apps/") && !text.includes("../../packages/")) continue;
		for (const prefix of ["apps/", "packages/"]) {
			for (const target of extractCrossAppTargets(file, text, prefix, { includeExplicitRepoPaths: false })) {
				const abs = path.join(ROOT, ...target.split("/"));
				if (!fs.existsSync(abs) || fs.statSync(abs).isDirectory()) continue;
				if (!contractRunnerSet.has(file)) {
					uncovered.push(`root runner test ${file} loads ${target} but is missing from test:runner:contracts`);
				}
				const probe = normalizeTargetForClassification(target);
				if (!classifyCiChanges([probe]).runner_full) {
					uncovered.push(`root runner test ${file} loads ${target} (probe ${probe}) without triggering runner_full`);
				}
			}
		}
	}

	assert.deepEqual(
		uncovered,
		[],
		`Uncovered cross-app references found (register them in scripts/ci-changes.mjs):\n${uncovered.join("\n")}`,
	);
});

test("rule docs declare when to read them and the generated index is current", () => {
	const rules = loadRules(ROOT);
	const tracked = execFileSync("git", ["ls-files", "-z", "--cached", "--others", "--exclude-standard"], {
		cwd: ROOT,
		encoding: "utf8",
		maxBuffer: 64 * 1024 * 1024,
	})
		.split("\0")
		.filter((file) => file && fs.existsSync(path.join(ROOT, file)));
	assert.deepEqual(ruleProblems(rules, tracked), []);
	assert.equal(
		readText(RULE_INDEX_PATH).replace(/\r\n/g, "\n"),
		renderIndex(rules),
		`${RULE_INDEX_PATH} is stale; run pnpm rules:index`,
	);
});

test("changed paths resolve to the rules that govern them", () => {
	const rules = loadRules(ROOT);
	const filesFor = (...files) => rulesForFiles(rules, files).map((hit) => hit.rule.file);
	for (const [file, rule] of [
		["apps/desktop/src/main/updateService.ts", "docs/dev-rules/cindy-updater.md"],
		["apps/desktop/src/main/logger.ts", "docs/dev-rules/log-upload-and-redaction.md"],
		["packages/maker-core/src/agents/pi/index.ts", "docs/dev-rules/pi-harness.md"],
		["packages/maker-core/src/agents/acp/session.ts", "docs/dev-rules/acp-plugin-harness.md"],
		["packages/maker-core/src/agents/acp/session.ts", "docs/dev-rules/maker-core-and-agent-behavior.md"],
		["apps/desktop/src/main/cindy-brain/pluginHarnesses.ts", "docs/dev-rules/acp-plugin-harness.md"],
		["apps/desktop/src/main/cindy-brain/pluginHarnesses.ts", "docs/dev-rules/plugin-security-and-authoring.md"],
		["apps/desktop/src/main/maker-ipc/register.ts", "docs/dev-rules/architecture-invariants.md"],
		["apps/host/src/agent/session-control.ts", "docs/dev-rules/architecture-invariants.md"],
		["apps/mobile/src/session/HomeSurface.tsx", "docs/dev-rules/architecture-invariants.md"],
		["apps/mobile/src/components/HomeConnectionAvatar.tsx", "docs/design-rules/DESIGN.md"],
		["apps/desktop/src/renderer/features/cc-agent/CCAgentSidebarUpper.tsx", "docs/dev-rules/desktop-development.md"],
		["apps/desktop/src/renderer/components/layout/MainLayout.tsx", "docs/dev-rules/desktop-development.md"],
		["apps/desktop/src/renderer/components/new-chat/ChatInput.tsx", "docs/dev-rules/desktop-development.md"],
		["apps/desktop/src/renderer/features/right-sidebar/RightSidebarShell.tsx", "docs/dev-rules/desktop-development.md"],
		["AGENTS.md", "docs/dev-rules/development-workflow.md"],
		["REVIEW.md", "docs/dev-rules/development-workflow.md"],
		[".github/PULL_REQUEST_TEMPLATE.md", "docs/dev-rules/development-workflow.md"],
	]) {
		assert.ok(filesFor(file).includes(rule), `${file} should surface ${rule}`);
	}
	assert.deepEqual(filesFor("LICENSE"), []);
	assert.ok(rules.some((rule) => rule.topic));
});

test("rule declarations use anchored, directory-aware path patterns", () => {
	const matches = (glob, file) => globToRegExp(glob).test(file);
	for (const [glob, file, expected] of [
		["apps/x/**", "apps/x/a/b.ts", true],
		["apps/x/**", "apps/xy/a.ts", false],
		["apps/*/a.ts", "apps/x/y/a.ts", false],
		["apps/**/a.ts", "apps/a.ts", true],
		["packages/{one,two}/**", "packages/two/src/i.ts", true],
		["packages/{one,two}/**", "packages/three/src/i.ts", false],
		["a/b.ts", "a/b.tsx", false],
		["a/b.ts", "x/a/b.ts", false],
	]) {
		assert.equal(matches(glob, file), expected, `${glob} vs ${file}`);
	}
	const header = parseRuleHeader(
		"# T\n\n> **读取时机**：改 A\n> 或 B 之前\n> **适用路径**：`a/**`、\n> `b/c.ts`\n\n正文\n\n> **适用路径**：`no/**`\n",
	);
	assert.deepEqual(
		{ when: header.when, globs: header.globs, topic: header.topic },
		{ when: "改 A 或 B 之前", globs: ["a/**", "b/c.ts"], topic: false },
	);
	assert.equal(parseRuleHeader("# T\n\n> **读取时机**：x\n> **适用路径**：按主题\n").topic, true);
	const row = renderIndex([
		{ file: "docs/dev-rules/x.md", title: "a\\b|c", when: "w", declared: true, topic: true, globs: [] },
	])
		.split("\n")
		.find((line) => line.startsWith("| ["));
	assert.equal(row, "| [a\\\\b\\|c](x.md) | w | 主题 |");
});

const ROOT_AGENTS_MAX_BYTES = 2_500;
const ROOT_AGENTS_MAX_ENTRIES = 15;
test("root AGENTS.md stays within its size and entry budget", () => {
	const agents = readText("AGENTS.md").replace(/\r\n/g, "\n");
	const bytes = Buffer.byteLength(agents, "utf8");
	const entries = agents.split(/\r?\n/).filter((line) => line.startsWith("- ")).length;
	assert.ok(
		bytes <= ROOT_AGENTS_MAX_BYTES,
		`AGENTS.md is ${bytes} bytes (limit ${ROOT_AGENTS_MAX_BYTES}); move topic rules into their own doc header`,
	);
	assert.ok(
		entries <= ROOT_AGENTS_MAX_ENTRIES,
		`AGENTS.md has ${entries} entries (limit ${ROOT_AGENTS_MAX_ENTRIES}); declare 读取时机／适用路径 in the rule doc instead`,
	);
});

test("product philosophy stays anchored in AGENTS.md and intact in core-product-principles.md", () => {
	const agents = readText("AGENTS.md").replace(/\r\n/g, "\n");
	assert.match(agents, /^## 产品方向$/m, "AGENTS.md must keep the 「产品方向」 section");
	assert.match(agents, /面向大众用户/, "AGENTS.md must state Cindy's everyday-user positioning");
	assert.match(agents, /每一分简单/, "AGENTS.md must state the core simplicity philosophy");
	assert.match(
		agents,
		/docs\/product-rules\/core-product-principles\.md/,
		"AGENTS.md must link directly to docs/product-rules/core-product-principles.md",
	);

	const principles = readText("docs/product-rules/core-product-principles.md").replace(/\r\n/g, "\n");
	for (const required of [
		"## 1. 服务大众，追求极致",
		"能没有的元素就不要；能合并的入口或页面不拆分",
		"动手做新功能前先答清五件事",
		"## 2. 产品扛复杂度，把控制留给人",
		"消灭手动刷新与静默恢复",
		"保留旧内容不闪白不转圈",
		"## 3. 连接与连续性：上游 GUI、同权与不断线",
		"上游 GUI 非退化",
		"用户能操作的自己资源，Agent 也有第一步即可发现的工具",
		"## 4. 清楚的分工，让能力持续生长",
		"Cindy 的所有界面都可以通过插件来修改，所有信息都可以通过插件来获取",
		"伙伴（带对外身份的项目）",
		"## 5. 原则与现状",
	]) {
		assert.ok(
			principles.includes(required),
			`docs/product-rules/core-product-principles.md is missing required product philosophy anchor: ${required}`,
		);
	}

	const design = readText("docs/design-rules/DESIGN.md").replace(/\r\n/g, "\n");
	assert.match(design, /单一动效焦点与视觉克制/, "DESIGN.md must preserve the single motion focus & visual restraint rule");
});

test("pre-PR self-review, real-runtime verification, and desktop leak-prevention anchors stay wired", () => {
	const agents = readText("AGENTS.md").replace(/\r\n/g, "\n");
	assert.match(agents, /pnpm rules:changed/, "AGENTS.md must direct agents to run pnpm rules:changed before PR");
	assert.match(agents, /REVIEW\.md/, "AGENTS.md must point to REVIEW.md for pre-PR self-review");
	assert.match(agents, /docs\/dev-rules\/development-workflow\.md/, "AGENTS.md must point to development-workflow.md");

	const desktopAgents = readText("apps/desktop/AGENTS.md").replace(/\r\n/g, "\n");
	assert.match(
		desktopAgents,
		/docs\/dev-rules\/desktop-development\.md/,
		"apps/desktop/AGENTS.md must link to docs/dev-rules/desktop-development.md",
	);

	const desktopDoc = readText("docs/dev-rules/desktop-development.md").replace(/\r\n/g, "\n");
	assert.match(desktopDoc, /useCallback/, "desktop-development.md must cover persistent-view useCallback closure-chain leaks");
	assert.match(
		desktopDoc,
		/apps\/desktop\/src\/renderer\/hooks\/useStableCallback\.ts/,
		"desktop-development.md must point to Desktop's useStableCallback hook",
	);
	assert.ok(
		fs.existsSync(path.join(ROOT, "apps/desktop/src/renderer/hooks/useStableCallback.ts")),
		"Desktop useStableCallback hook referenced by desktop-development.md must exist",
	);

	const workflowDoc = readText("docs/dev-rules/development-workflow.md").replace(/\r\n/g, "\n");
	assert.match(workflowDoc, /^## 提 PR 前独立自审与分层验收$/m, "development-workflow.md must keep the pre-PR self-review & verification section");
	assert.match(workflowDoc, /pnpm rules:changed/, "development-workflow.md must require pnpm rules:changed before PR");
	assert.match(workflowDoc, /REVIEW\.md/, "development-workflow.md must reference REVIEW.md for self-review");

	const reviewDoc = readText("REVIEW.md").replace(/\r\n/g, "\n");
	assert.match(reviewDoc, /docs\/dev-rules\/desktop-development\.md/, "REVIEW.md must link to desktop-development.md");
	assert.match(reviewDoc, /docs\/dev-rules\/development-workflow\.md/, "REVIEW.md must link to development-workflow.md");

	const prTemplate = readText(".github/PULL_REQUEST_TEMPLATE.md").replace(/\r\n/g, "\n");
	assert.match(prTemplate, /pnpm rules:changed/, "PR template checklist must include pnpm rules:changed");
	assert.match(prTemplate, /REVIEW\.md/, "PR template checklist must include REVIEW.md self-review");
});
