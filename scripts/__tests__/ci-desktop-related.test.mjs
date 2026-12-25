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

	for (const unsafe of [
		"apps/desktop/src/main/index.ts",
		"apps/desktop/src/renderer/index.tsx",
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

function planVirtualChange(files, changedFiles) {
	const repo = createVirtualRepo(files);
	return planScopedDesktopUnitFiles({
		root: "/virtual",
		changedFiles,
		desktopWorkspace: SYNTHETIC_DESKTOP_WORKSPACE,
		allFiles: repo.allFiles,
		readFile: repo.readFile,
		shardCount: 2,
		timings: new Map(),
		baselineSourceReadTests: [],
	});
}

test("planScopedDesktopUnitFiles selects tests that read the changed source as text", () => {
	const tests = "apps/desktop/src/renderer/__tests__";
	const target = "apps/desktop/src/renderer/components/Stream.tsx";
	const files = {
		[target]: "import { leaf } from '../lib/leaf'; export const Stream = () => leaf;",
		"apps/desktop/src/renderer/lib/leaf.ts": "export const leaf = 1;",
		"apps/desktop/src/renderer/components/Other.tsx": "export const Other = 1;",
		[`${tests}/dirname.test.ts`]:
			"const source = ts.createSourceFile('Stream.tsx', readFileSync(resolve(__dirname, '../components/Stream.tsx'), 'utf8')); new Function(source.text)();",
		[`${tests}/segments.test.ts`]:
			"readFileSync(path.join(path.dirname(fileURLToPath(import.meta.url)), '..', 'components', 'Stream.tsx'), 'utf8');",
		[`${tests}/cwd.test.ts`]: "await fs.readFile('src/renderer/components/Stream.tsx', 'utf8');",
		[`${tests}/rootConstant.test.ts`]:
			"const ROOT = resolve(import.meta.dirname, '..'); const file = `${ROOT}/components/Stream.tsx`; readFileSync(file, 'utf8');",
		[`${tests}/wrapper.test.ts`]:
			"const read = (relative: string) => readFileSync(resolve(__dirname, relative), 'utf8'); read('../components/Stream.tsx');",
		[`${tests}/iteration.test.ts`]:
			"for (const name of ['Other', 'Stream']) readFileSync(resolve(__dirname, `../components/${name}.tsx`), 'utf8');",
		[`${tests}/arrayPath.test.ts`]:
			"const parts = ['src/renderer', 'components', 'Stream.tsx']; readFileSync(join(...parts), 'utf8');",
		[`${tests}/arrayJoin.test.ts`]:
			"readFileSync(['src', 'renderer', 'components', 'Stream.tsx'].join('/'), 'utf8');",
		[`${tests}/loadStream.ts`]:
			"export const stream = readFileSync(new URL('../components/' + 'Stream.tsx', import.meta.url), 'utf8');",
		[`${tests}/helper.test.ts`]: "import { stream } from './loadStream'; expect(stream).toBeTruthy();",
		[`${tests}/other.test.ts`]: "readFileSync(resolve(__dirname, '../components/Other.tsx'), 'utf8');",
	};

	const plan = planVirtualChange(files, [target]);
	assert.equal(plan.mode, "scoped");
	assert.deepEqual(
		plan.selectedFiles,
		["arrayJoin", "arrayPath", "cwd", "dirname", "helper", "iteration", "rootConstant", "segments", "wrapper"].map(
			(name) => `${tests}/${name}.test.ts`,
		),
	);

	const downstream = planVirtualChange(files, ["apps/desktop/src/renderer/lib/leaf.ts"]);
	assert.equal(downstream.mode, "scoped");
	assert.deepEqual(downstream.selectedFiles, []);
});

test("planScopedDesktopUnitFiles always selects source readers whose path cannot be resolved", () => {
	const tests = "apps/desktop/src/renderer/__tests__";
	const files = {
		"apps/desktop/src/renderer/lib/leaf.ts": "export const leaf = 1;",
		"apps/desktop/src/renderer/i18n/locales/en/common.json": "{}",
		[`${tests}/roots.ts`]: "export const RENDERER = resolve(__dirname, '..');",
		[`${tests}/readAny.ts`]:
			"export function readAny(relative: string) { return readFileSync(resolve(__dirname, relative), 'utf8'); }",
		[`${tests}/dynamic.test.ts`]: "readFileSync(resolve(__dirname, '..', pickFile()), 'utf8');",
		[`${tests}/walk.test.ts`]:
			"function walk(dir) { return readdirSync(dir).flatMap(name => name.endsWith('.ts') ? [join(dir, name)] : walk(join(dir, name))); } walk(resolve(__dirname, '..'));",
		[`${tests}/unknownFlow.test.ts`]:
			"for (const file of listSources({ cwd: resolve(__dirname, '..') })) readFileSync(file, 'utf8');",
		[`${tests}/importGraph.test.ts`]:
			"const visit = file => { for (const next of importsOf(readFileSync(file, 'utf8'))) visit(next); }; [resolve(__dirname, '../../preload/preload.ts')].forEach(visit);",
		[`${tests}/importedRoot.test.ts`]:
			"import { RENDERER } from './roots'; readFileSync(join(RENDERER, 'lib', name), 'utf8');",
		[`${tests}/helperDynamic.test.ts`]: "import { readAny } from './readAny'; readAny(target);",
		[`${tests}/literalRoot.test.ts`]:
			"declare function pickFile(root: string): string; readFileSync(pickFile('src/renderer'), 'utf8');",
		[`${tests}/temporary.test.ts`]:
			"const dir = mkdtempSync(join(tmpdir(), 'x-')); writeOutput(dir); readFileSync(join(dir, name), 'utf8');",
		[`${tests}/locales.test.ts`]:
			"for (const locale of readdirSync(resolve(__dirname, '../i18n/locales'))) readFileSync(resolve(__dirname, '../i18n/locales', locale, 'common.json'), 'utf8');",
	};

	const plan = planVirtualChange(files, ["apps/desktop/src/renderer/lib/leaf.ts"]);
	assert.equal(plan.mode, "scoped");
	assert.deepEqual(
		plan.selectedFiles,
		["dynamic", "helperDynamic", "importGraph", "importedRoot", "literalRoot", "unknownFlow", "walk"].map((name) => `${tests}/${name}.test.ts`),
	);

	const testOnly = planVirtualChange(files, [`${tests}/temporary.test.ts`]);
	assert.deepEqual(testOnly.selectedFiles, [`${tests}/temporary.test.ts`]);
});

test("planScopedDesktopUnitFiles falls back to full when unimported test harness code reads the changed source", () => {
	const plan = planVirtualChange(
		{
			"apps/desktop/src/renderer/lib/leaf.ts": "export const leaf = 1;",
			"apps/desktop/src/test/vitest/setup.ts": "readFileSync(resolve(__dirname, '../../renderer/lib/leaf.ts'), 'utf8');",
		},
		["apps/desktop/src/renderer/lib/leaf.ts"],
	);
	assert.equal(plan.mode, "full");
	assert.match(plan.reason, /shared test harness reads a changed file/);
});

test("planScopedDesktopUnitFiles stays fast on repeatedly referenced paths and never narrows a full plan", () => {
	const tests = "apps/desktop/src/renderer/__tests__";
	const leaf = "apps/desktop/src/renderer/lib/leaf.ts";
	const chain = Array.from({ length: 60 }, (_, index) => `const p${index + 1} = p${index} ?? p${index};`);
	const plan = planVirtualChange(
		{
			[leaf]: "export const leaf = 1;",
			[`${tests}/chain.test.ts`]: `const p0 = 'src/renderer/lib/leaf.ts'; ${chain.join(" ")} readFileSync(p60, 'utf8');`,
		},
		[leaf],
	);
	assert.deepEqual(plan.selectedFiles, [`${tests}/chain.test.ts`]);

	const importers = Array.from({ length: 4 }, (_, index) => `${tests}/${"abcd"[index]}${index % 2 ? "" : "-long".repeat(40)}.test.ts`);
	const files = Object.fromEntries(importers.map((file) => [file, "import { leaf } from '../lib/leaf';"]));
	const planWith = (extra) => {
		const repo = createVirtualRepo({ [leaf]: "export const leaf = 1;", ...files, ...extra });
		return planScopedDesktopUnitFiles({
			root: "/virtual",
			changedFiles: [leaf],
			desktopWorkspace: SYNTHETIC_DESKTOP_WORKSPACE,
			allFiles: repo.allFiles,
			readFile: repo.readFile,
			shardCount: 2,
			timings: new Map(),
			baselineSourceReadTests: [],
			maxShardCmdChars: 2_050,
		});
	};
	assert.equal(planWith({}).mode, "full");
	assert.equal(planWith({ [`${tests}/b-reader.test.ts`]: "readFileSync('src/renderer/lib/leaf.ts');" }).mode, "full");
});

test("planScopedDesktopUnitFiles keeps readers it cannot follow instead of dropping them", (t) => {
	const tests = "apps/desktop/src/renderer/__tests__";
	const leaf = "apps/desktop/src/renderer/leaf.ts";
	const target = "join('src', 'renderer', 'leaf.ts')";
	const candidates = Array.from({ length: 201 }, (_, index) => `'${index === 200 ? "leaf" : `other${index}`}.ts'`);
	const chain = Array.from({ length: 3_000 }, (_, index) => `const p${index + 1} = p${index};`);
	const readers = {
		aliasShadowedByCatch: `import { readFileSync as r } from 'node:fs'; try {} catch (r) {} r(${target});`,
		appendedText: "let file = 'src/renderer/lea'; file += 'f.ts'; readFileSync(file);",
		arrayAssigned: "const parts = ['..', 'other.ts']; parts[1] = 'leaf.ts'; readFileSync(join(__dirname, ...parts));",
		arrayEscaped: "const parts = ['..']; addLeaf(parts); readFileSync(join(__dirname, ...parts));",
		arrayJoined: "const parts = ['src', 'other.ts']; parts.splice(1, 1, 'renderer', 'leaf.ts'); readFileSync(parts.join('/'));",
		arrayIndexed: "const files = [join('src', 'renderer/leaf.ts')]; log(files[0]); for (const file of files) readFileSync(file);",
		arrayMutatedInCallback:
			"const parts = ['..', 'x.ts']; parts.forEach((part, index, all) => { all[1] = 'leaf.ts'; }); readFileSync(join(__dirname, ...parts));",
		arrayMutatedByAlias:
			"const parts = ['..', 'x.ts']; const edit = (part, index, all) => { all[1] = 'leaf.ts'; }; const alias = edit; parts.forEach(alias); readFileSync(join(__dirname, ...parts));",
		arrayPushed: "const parts = ['..']; parts.push('leaf.ts'); readFileSync(join(__dirname, ...parts));",
		arrayTruncated: "const parts = ['..', 'leaf.ts', 'x']; parts.length = 2; readFileSync(join(__dirname, ...parts));",
		backslashes: "readFileSync(join(__dirname, '..\\\\leaf.ts'));",
		classParameter: `class C { run(p = ${target}) { readFileSync(p); } } new C().run();`,
		deepChain: `const p0 = ${target}; ${chain.join(" ")} readFileSync(p3000);`,
		destructured: `const { p } = { p: ${target} }; readFileSync(p);`,
		dirnameText: "readFileSync(join(dirname('src/renderer/sibling.ts'), 'leaf.ts'));",
		doubledText: `const t0 = 'x'; ${Array.from({ length: 40 }, (_, index) => `const t${index + 1} = t${index} + t${index};`).join(" ")} readFileSync(t40);`,
		elementCall: `fs['readFileSync'](${target});`,
		emptySegment: "const suffix = ''; readFileSync(join('src', 'renderer', 'leaf', suffix) + '.ts');",
		globPattern: "globSync('src/renderer/*.ts');",
		joinedAbsoluteSegment: "readFileSync(join(__dirname, '/../leaf.ts'));",
		manyCandidates: `for (const name of [${candidates.join(", ")}]) readFileSync(join('src', 'renderer', name));`,
		manyCombinations: `for (const a of [${candidates.slice(0, 20).join(", ")}]) for (const b of [${candidates.slice(20, 40).join(", ")}]) readFileSync(join('src', a, b));`,
		objectProperty: `const o = { p: ${target} }; readFileSync(o.p);`,
		reassigned: "let file = 'src/renderer/other.ts'; file = pick(); readFileSync(file);",
		shorthandReader: `import { readFileSync as r } from 'node:fs'; const io = { r }; io.r(${target});`,
		singleSegment: "const root = resolve(__dirname, '..'); const file = root + '/leaf.ts'; readFileSync(path.join(file));",
		wrappedReader: `const read = promisify(fs.readFile); read(${target});`,
	};
	const files = Object.fromEntries(Object.entries(readers).map(([name, source]) => [`${tests}/${name}.test.ts`, source]));
	const warn = t.mock.method(console, "warn", () => {});

	const plan = planVirtualChange(
		{
			[leaf]: "export const leaf = 1;",
			...files,
			[`${tests}/mockedReader.test.ts`]:
				"vi.mock('node:fs', () => ({ readFileSync: vi.fn() })); const parts = ['src', 'x']; parts.map(String);",
		},
		[leaf],
	);

	assert.equal(plan.mode, "scoped");
	assert.deepEqual(plan.selectedFiles, Object.keys(files).sort());
	assert.equal(warn.mock.callCount(), 1);
	assert.match(warn.mock.calls[0].arguments[0], /deepChain\.test\.ts \(RangeError: Maximum call stack size exceeded\)/);
});
