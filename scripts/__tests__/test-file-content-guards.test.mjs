import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import { classifyCiChanges } from "../ci-changes.mjs";
import { findSymlinkPlatformSkips } from "../shared/symlink-test-guard.mjs";
import { discoverTestFiles, readAllFiles } from "../test-workspaces.mjs";

const ROOT = path.resolve(fileURLToPath(new URL("../..", import.meta.url)));
const GUARD_FILE = "scripts/__tests__/test-file-content-guards.test.mjs";

function symlinkPlatformSkipViolations(root) {
	const violations = [];
	for (const file of discoverTestFiles(readAllFiles(root))) {
		const source = fs.readFileSync(path.join(root, file), "utf8");
		for (const violation of findSymlinkPlatformSkips(source)) {
			violations.push(`${file}:${violation.line}`);
		}
	}
	return violations;
}

test("default desktop unit keeps real Git subprocess coverage to one smoke", () => {
	const files = discoverTestFiles(readAllFiles(ROOT))
		.filter((file) =>
			file.startsWith("apps/desktop/src/main/") &&
			file.endsWith(".test.ts") &&
			!file.endsWith(".git-integration.test.ts"),
		)
		.filter((file) => /\b(?:runGit|gitExec)\(/.test(
			fs.readFileSync(path.join(ROOT, file), "utf8"),
		));

	assert.deepEqual(files, [
		"apps/desktop/src/main/git-review/__tests__/gitReviewSmoke.test.ts",
		"apps/desktop/src/main/git-review/__tests__/gitRunner.test.ts",
		"apps/desktop/src/main/worktree/__tests__/gitExec.test.ts",
	]);
});

test("tests never bind a fixed numeric port", () => {
	const violations = [];
	for (const file of discoverTestFiles(readAllFiles(ROOT))) {
		const source = fs.readFileSync(path.join(ROOT, file), "utf8");
		const directPort = /\.listen\s*\(\s*(\d+)/g;
		const objectPort = /\.listen\s*\(\s*\{[\s\S]{0,300}?\bport\s*:\s*(\d+)/g;
		for (const pattern of [directPort, objectPort]) {
			for (const match of source.matchAll(pattern)) {
				if (Number(match[1]) !== 0) violations.push(`${file}:${match[1]}`);
			}
		}
	}
	assert.deepEqual(violations, []);
});

test("symlink tests never skip solely because the host is Windows", () => {
	assert.deepEqual(symlinkPlatformSkipViolations(ROOT), []);
});

test("a PR that only adds an unexplained Windows skip around a symlink test fails the contract tier", (t) => {
	const changed = "packages/maker-core/src/agents/shared/sample.test.ts";
	assert.equal(classifyCiChanges([changed]).runner_full, false);
	const scripts = JSON.parse(fs.readFileSync(path.join(ROOT, "package.json"), "utf8")).scripts;
	for (const name of ["test:runner", "test:runner:contracts"]) {
		assert.ok(scripts[name].split(/\s+/).includes(GUARD_FILE), name);
	}

	const root = fs.mkdtempSync(path.join(os.tmpdir(), "cindy-content-guard-"));
	t.after(() => fs.rmSync(root, { recursive: true, force: true }));
	const file = path.join(root, ...changed.split("/"));
	fs.mkdirSync(path.dirname(file), { recursive: true });
	const block = [
		"describe.skipIf(process.platform === 'win32')('guard script', () => {",
		"  it('runs through a link', () => {",
		"    fs.symlinkSync(target, link);",
		"  });",
		"});",
		"",
	].join("\n");
	fs.writeFileSync(file, block);
	assert.deepEqual(symlinkPlatformSkipViolations(root), [`${changed}:1`]);
	fs.writeFileSync(file, `// symlink-platform-skip: The stub is a sh script run through its shebang.\n${block}`);
	assert.deepEqual(symlinkPlatformSkipViolations(root), []);
});

test("symlink platform-skip guard detects hard skips without flagging capability probes", () => {
	assert.deepEqual(
		findSymlinkPlatformSkips(`
			it.skipIf(process.platform === "win32")("rejects escape", async () => {
				await fs.symlink(outside, link);
			});
		`),
		[{ line: 2 }],
	);
	assert.deepEqual(
		findSymlinkPlatformSkips(`
			it.skipIf(!canCreateSymlink)("rejects escape", async () => {
				await fs.symlink(outside, link);
			});
			it.skipIf(process.platform === "win32")("sends SIGTERM", async () => {
				await stopProcess();
			});
		`),
		[],
	);
	assert.deepEqual(
		findSymlinkPlatformSkips(`
			it("rejects escape", async () => {
				if (process.platform === "win32") return;
				await fs.symlink(outside, link);
			});
		`),
		[{ line: 3 }],
	);
});

test("symlink platform-skip guard requires a concrete POSIX-only exception", () => {
	const skippedTest = `
		// symlink-platform-skip: Windows cannot represent non-UTF-8 link target bytes.
		it.skipIf(process.platform === "win32")("hashes raw link bytes", async () => {
			await fs.symlink(Buffer.from([0xff]), link);
		});
	`;
	assert.deepEqual(findSymlinkPlatformSkips(skippedTest), []);
	assert.deepEqual(
		findSymlinkPlatformSkips(skippedTest.replace(
			"Windows cannot represent non-UTF-8 link target bytes.",
			"POSIX only",
		)),
		[{ line: 3 }],
	);
});
