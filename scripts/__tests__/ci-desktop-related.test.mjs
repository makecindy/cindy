// 测试价值
// - 生产入口与可观察结果：scripts/ci-desktop-related.mjs（Desktop CI 反向依赖裁剪、
//   targeted 单测选择、assignByDuration 分片切分与 Vitest CLI 参数构造）。
// - Bug／规则依据：Desktop 4,600+ 单测在 8 片 Windows/Linux 上构成 CI 关键路径；必须确保
//   静态裁剪覆盖静态/动态/别名/vi.mock/import.meta.glob 依赖与历史 sourceReads 基线，同时对
//   删除文件、共享 test harness、非 JS/TS 文件、超预算命令长度一律确定性回退 full。
// - 现有覆盖缺口：新增的 Desktop 反向依赖裁剪与分片执行器此前无任何测试覆盖。
// - 最小失败输入：漏解析 `@/` 别名或 `import.meta.glob`、漏并入 baseline sourceReads、
//   反向依赖触及 `src/test/` 未回退 full、或单片命令长度超 24KB 未回退 full。
// - tier：runner（纯内存依赖图与确定性分片单测，不读写生产源码）。

import assert from "node:assert/strict";
import test from "node:test";
import {
	buildDesktopReverseImportGraph,
	buildExplicitDesktopVitestArgs,
	extractImportSpecifiers,
	isDesktopUnitTestPath,
	isSafeDesktopScopedSourceFile,
	planScopedDesktopUnitFiles,
	planTargetedDesktopUnitFiles,
	selectDesktopShardFiles,
} from "../ci-desktop-related.mjs";

const SYNTHETIC_DESKTOP_WORKSPACE = {
	name: "desktop",
	cwd: "apps/desktop",
	status: "required",
	tiers: {
		unit: {
			status: "required",
			command: {
				type: "packageBin",
				bin: "vitest",
				args: ["run", "--pool=forks", "--maxWorkers=4", "--shard=2/8"],
			},
			exclude: [
				"**/*.git-integration.test.ts",
				"**/*.integration.test.ts",
				"**/*.e2e.test.ts",
				"src/main/localDb/**",
				"src/renderer/__tests__/toastZIndex.test.ts",
			],
		},
	},
};

function createVirtualRepo(fileContents) {
	const allFiles = Object.keys(fileContents).sort();
	const readFile = (absPath) => {
		const normalized = absPath.replace(/\\/g, "/");
		for (const rel of allFiles) {
			if (normalized.endsWith(`/${rel}`) || normalized === rel) {
				return fileContents[rel];
			}
		}
		throw new Error(`Unexpected read: ${absPath}`);
	};
	return { allFiles, readFile };
}

test("extractImportSpecifiers captures static, dynamic, alias, vi.mock, URL, and import.meta.glob edges", () => {
	const source = `
		import { a } from './alpha.js';
		export { b } from '../beta?raw';
		import '@/styles/sideEffect';
		const c = await import('./gamma');
		const d = require('../delta');
		vi.mock('@cindy/ext-apps', () => ({}));
		const e = await vi.importActual<typeof import('./epsilon')>('./epsilon');
		const workerUrl = new URL('./worker.mjs', import.meta.url);
		const mods = import.meta.glob<unknown>('./sections/**/*.settings-search.ts', { eager: true });
		const arr = import.meta.glob(['./one/*.ts', '!./one/ignore.ts']);
	`;
	const { specifiers, globs } = extractImportSpecifiers(source);
	assert.deepEqual(
		new Set(specifiers),
		new Set([
			"./alpha.js",
			"../beta",
			"@/styles/sideEffect",
			"./gamma",
			"../delta",
			"@cindy/ext-apps",
			"./epsilon",
			"./worker.mjs",
		]),
	);
	assert.deepEqual(
		new Set(globs),
		new Set(["./sections/**/*.settings-search.ts", "./one/*.ts"]),
	);
});

test("planScopedDesktopUnitFiles resolves transitive reverse imports, aliases, globs, and baseline sourceReads", () => {
	const repo = createVirtualRepo({
		"apps/desktop/src/renderer/lib/leaf.ts": "export const leaf = 1;",
		"apps/desktop/src/renderer/lib/mid.ts": "import { leaf } from './leaf.js'; export const mid = leaf;",
		"apps/desktop/src/renderer/components/Card.tsx": "import { mid } from '@/lib/mid'; export const Card = () => mid;",
		"apps/desktop/src/renderer/components/__tests__/Card.test.tsx": "import { Card } from '../Card'; export { Card };",
		"apps/desktop/src/renderer/lib/unrelated.ts": "export const other = 2;",
		"apps/desktop/src/renderer/lib/__tests__/unrelated.test.ts": "import { other } from '../unrelated'; export { other };",
		"apps/desktop/src/renderer/components/settings/foo.settings-search.ts": "export default {};",
		"apps/desktop/src/renderer/components/settings/catalog.ts": "export const m = import.meta.glob('./**/*.settings-search.ts');",
		"apps/desktop/src/renderer/components/settings/__tests__/catalog.test.ts": "import { m } from '../catalog'; export { m };",
		"apps/desktop/src/main/__tests__/legacySourceReader.test.ts": "// baseline sourceRead test",
	});

	const plan = planScopedDesktopUnitFiles({
		root: "/virtual",
		changedFiles: ["apps/desktop/src/renderer/lib/leaf.ts"],
		desktopWorkspace: SYNTHETIC_DESKTOP_WORKSPACE,
		allFiles: repo.allFiles,
		readFile: repo.readFile,
		shardCount: 4,
		timings: new Map([
			["src/renderer/components/__tests__/Card.test.tsx", 500],
			["src/main/__tests__/legacySourceReader.test.ts", 200],
		]),
		baselineSourceReadTests: [
			"apps/desktop/src/main/__tests__/legacySourceReader.test.ts",
		],
	});

	assert.equal(plan.mode, "scoped");
	assert.deepEqual(plan.selectedFiles, [
		"apps/desktop/src/main/__tests__/legacySourceReader.test.ts",
		"apps/desktop/src/renderer/components/__tests__/Card.test.tsx",
	]);
	assert.equal(plan.shardBins.length, 4);
	assert.deepEqual(plan.shardBins.flat().sort(), plan.selectedFiles);

	// Verify import.meta.glob reverse edge selects catalog.test.ts when a globbed file changes.
	const globPlan = planScopedDesktopUnitFiles({
		root: "/virtual",
		changedFiles: ["apps/desktop/src/renderer/components/settings/foo.settings-search.ts"],
		desktopWorkspace: SYNTHETIC_DESKTOP_WORKSPACE,
		allFiles: repo.allFiles,
		readFile: repo.readFile,
		shardCount: 2,
		timings: new Map(),
		baselineSourceReadTests: [],
	});
	assert.equal(globPlan.mode, "scoped");
	assert.deepEqual(globPlan.selectedFiles, [
		"apps/desktop/src/renderer/components/settings/__tests__/catalog.test.ts",
	]);
});

test("planScopedDesktopUnitFiles falls back to full on unsafe paths, deleted files, test harness edges, and limits", () => {
	const repo = createVirtualRepo({
		"apps/desktop/src/renderer/lib/helper.ts": "export const x = 1;",
		"apps/desktop/src/test/vitest/setup.ts": "import '../../renderer/lib/helper';",
		"apps/desktop/src/renderer/lib/leaf.ts": "export const y = 2;",
		"apps/desktop/src/renderer/lib/__tests__/leaf.test.ts": "import { y } from '../leaf'; export { y };",
		"apps/desktop/src/renderer/lib/__tests__/leaf2.test.ts": "import { y } from '../leaf'; export { y };",
		"apps/desktop/src/renderer/styles/app.css": "body {}",
	});

	// 1. Reverse closure reaching apps/desktop/src/test/** must fall back to full.
	const testHarness = planScopedDesktopUnitFiles({
		root: "/virtual",
		changedFiles: ["apps/desktop/src/renderer/lib/helper.ts"],
		desktopWorkspace: SYNTHETIC_DESKTOP_WORKSPACE,
		allFiles: repo.allFiles,
		readFile: repo.readFile,
		shardCount: 2,
		baselineSourceReadTests: [],
	});
	assert.equal(testHarness.mode, "full");
	assert.match(testHarness.reason, /shared test harness/);

	// 2. Deleted/missing file falls back to full.
	const deleted = planScopedDesktopUnitFiles({
		root: "/virtual",
		changedFiles: ["apps/desktop/src/renderer/lib/removed.ts"],
		desktopWorkspace: SYNTHETIC_DESKTOP_WORKSPACE,
		allFiles: repo.allFiles,
		readFile: repo.readFile,
		shardCount: 2,
		baselineSourceReadTests: [],
	});
	assert.equal(deleted.mode, "full");
	assert.match(deleted.reason, /deleted or missing/);

	// 3. Non-JS/TS file falls back to full.
	const css = planScopedDesktopUnitFiles({
		root: "/virtual",
		changedFiles: ["apps/desktop/src/renderer/styles/app.css"],
		desktopWorkspace: SYNTHETIC_DESKTOP_WORKSPACE,
		allFiles: repo.allFiles,
		readFile: repo.readFile,
		shardCount: 2,
		baselineSourceReadTests: [],
	});
	assert.equal(css.mode, "full");

	// 4. Unreadable test-hygiene baseline falls back to full when production file changed.
	const unreadableBaseline = planScopedDesktopUnitFiles({
		root: "/virtual",
		changedFiles: ["apps/desktop/src/renderer/lib/leaf.ts"],
		desktopWorkspace: SYNTHETIC_DESKTOP_WORKSPACE,
		allFiles: repo.allFiles,
		readFile: repo.readFile,
		shardCount: 2,
		baselineSourceReadTests: null,
	});
	assert.equal(unreadableBaseline.mode, "full");
	assert.match(unreadableBaseline.reason, /baseline unreadable/);

	// 5. Exceeding maxScopedTests falls back to full.
	const tooManyTests = planScopedDesktopUnitFiles({
		root: "/virtual",
		changedFiles: ["apps/desktop/src/renderer/lib/leaf.ts"],
		desktopWorkspace: SYNTHETIC_DESKTOP_WORKSPACE,
		allFiles: repo.allFiles,
		readFile: repo.readFile,
		shardCount: 2,
		baselineSourceReadTests: [],
		maxScopedTests: 1,
	});
	assert.equal(tooManyTests.mode, "full");
	assert.match(tooManyTests.reason, /exceeds scoped limit/);

	// 6. Exceeding Windows command-line budget on any shard falls back to full deterministically.
	const cmdBudget = planScopedDesktopUnitFiles({
		root: "/virtual",
		changedFiles: ["apps/desktop/src/renderer/lib/leaf.ts"],
		desktopWorkspace: SYNTHETIC_DESKTOP_WORKSPACE,
		allFiles: repo.allFiles,
		readFile: repo.readFile,
		shardCount: 2,
		baselineSourceReadTests: [],
		maxShardCmdChars: 500,
	});
	assert.equal(cmdBudget.mode, "full");
	assert.match(cmdBudget.reason, /command length/);

	// 7. Wide/entrypoint paths are never accepted as safe scoped source files.
	for (const unsafe of [
		"apps/desktop/src/main/index.ts",
		"apps/desktop/src/renderer/main.tsx",
		"apps/desktop/src/renderer/App.tsx",
		"apps/desktop/src/main/localDb/schema.ts",
		"apps/desktop/src/preload/preload.ts",
		"apps/desktop/src/shared/ipc-errors.ts",
		"apps/desktop/src/test/vitest/electron-stub.ts",
		"apps/desktop/src/renderer/i18n/locales/en/common.json",
		"apps/desktop/src/renderer/vite-env.d.ts",
	]) {
		assert.equal(isSafeDesktopScopedSourceFile(unsafe), false, unsafe);
	}
	assert.equal(isSafeDesktopScopedSourceFile("apps/desktop/src/renderer/lib/imageRef.ts"), true);
	assert.equal(isSafeDesktopScopedSourceFile("apps/desktop/src/main/usage/usageHistory.ts"), true);
});

test("planTargetedDesktopUnitFiles runs changed unit tests plus importers and rejects excluded tiers", () => {
	const repo = createVirtualRepo({
		"apps/desktop/src/main/__tests__/a.test.ts": "export const helper = 1;",
		"apps/desktop/src/main/__tests__/b.test.ts": "import { helper } from './a.test'; export { helper };",
		"apps/desktop/src/main/localDb/__tests__/db.test.ts": "export {};",
		"apps/desktop/src/renderer/__tests__/toastZIndex.test.ts": "export {};",
	});

	const targeted = planTargetedDesktopUnitFiles({
		root: "/virtual",
		changedFiles: ["apps/desktop/src/main/__tests__/a.test.ts"],
		desktopWorkspace: SYNTHETIC_DESKTOP_WORKSPACE,
		allFiles: repo.allFiles,
		readFile: repo.readFile,
	});
	assert.equal(targeted.mode, "targeted");
	assert.deepEqual(targeted.selectedFiles, [
		"apps/desktop/src/main/__tests__/a.test.ts",
		"apps/desktop/src/main/__tests__/b.test.ts",
	]);

	// Excluded tiers (localDb, guard) must never be accepted as targeted unit tests.
	for (const excluded of [
		"apps/desktop/src/main/localDb/__tests__/db.test.ts",
		"apps/desktop/src/renderer/__tests__/toastZIndex.test.ts",
	]) {
		assert.equal(isDesktopUnitTestPath(excluded, SYNTHETIC_DESKTOP_WORKSPACE), false, excluded);
		const fallback = planTargetedDesktopUnitFiles({
			root: "/virtual",
			changedFiles: [excluded],
			desktopWorkspace: SYNTHETIC_DESKTOP_WORKSPACE,
			allFiles: repo.allFiles,
			readFile: repo.readFile,
		});
		assert.equal(fallback.mode, "full", excluded);
	}
});

test("selectDesktopShardFiles partitions deterministically by timings and buildExplicitDesktopVitestArgs strips --shard", () => {
	const files = [
		"apps/desktop/src/main/__tests__/slow.test.ts",
		"apps/desktop/src/main/__tests__/med1.test.ts",
		"apps/desktop/src/main/__tests__/med2.test.ts",
		"apps/desktop/src/main/__tests__/fast.test.ts",
	];
	const timings = new Map([
		["src/main/__tests__/slow.test.ts", 5000],
		["src/main/__tests__/med1.test.ts", 2500],
		["src/main/__tests__/med2.test.ts", 2400],
		["src/main/__tests__/fast.test.ts", 300],
	]);
	const binsA = selectDesktopShardFiles(files, 2, timings);
	const binsB = selectDesktopShardFiles([...files].reverse(), 2, timings);
	assert.deepEqual(binsA, binsB);
	assert.deepEqual(binsA.flat().sort(), [...files].sort());
	// The 5000ms file gets its own shard while med1+med2+fast share the other.
	assert.deepEqual(binsA[0], ["apps/desktop/src/main/__tests__/slow.test.ts"]);

	const args = buildExplicitDesktopVitestArgs({
		root: "/virtual",
		desktopWorkspace: SYNTHETIC_DESKTOP_WORKSPACE,
		selectedFiles: ["apps/desktop/src/main/__tests__/slow.test.ts"],
		env: { CI: "true" },
	});
	assert.ok(args.includes("--pool=forks"));
	assert.ok(args.includes("--maxWorkers=4"));
	assert.ok(args.includes("--retry=3"));
	assert.ok(args.includes("src/main/__tests__/slow.test.ts"));
	assert.ok(args.includes("--exclude"));
	assert.equal(args.some((arg) => arg.startsWith("--shard=")), false);
});

test("buildDesktopReverseImportGraph maps @cindy/ext-apps alias cleanly", () => {
	const repo = createVirtualRepo({
		"apps/desktop/src/main/mcp-apps/viewStateSdk.js": "export const sdk = 1;",
		"apps/desktop/src/main/mcp-apps/__tests__/hook.test.ts": "import { sdk } from '@cindy/ext-apps'; export { sdk };",
	});
	const graph = buildDesktopReverseImportGraph({
		root: "/virtual",
		files: repo.allFiles,
		readFile: repo.readFile,
	});
	assert.deepEqual(
		[...(graph.get("apps/desktop/src/main/mcp-apps/viewStateSdk.js") ?? [])],
		["apps/desktop/src/main/mcp-apps/__tests__/hook.test.ts"],
	);
});
