import { mkdirSync, mkdtempSync, promises as fs, rmSync, symlinkSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";

import { afterEach, describe, expect, it } from "vitest";

import {
  assertReviewMessageContentPaths,
  buildReviewReadGrants,
  confineReadOnlyMessageContent,
  readOnlyOmittedAttachmentsNotice,
  resolveReviewReadPath,
} from "./review-read-scope.js";

const tempDirs: string[] = [];

async function makeTempDir(): Promise<string> {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), "cindy-review-scope-"));
  tempDirs.push(dir);
  return dir;
}

afterEach(async () => {
  await Promise.all(
    tempDirs
      .splice(0)
      .map((dir) => fs.rm(dir, { recursive: true, force: true })),
  );
});

function canCreateSymlink(): boolean {
  const probe = mkdtempSync(path.join(os.tmpdir(), "cindy-review-scope-symlink-probe-"));
  try {
    writeFileSync(path.join(probe, "target"), "probe");
    symlinkSync(
      path.join(probe, "target"),
      path.join(probe, "link"),
    );
    return true;
  } catch {
    return false;
  } finally {
    rmSync(probe, { recursive: true, force: true });
  }
}

const canLink = canCreateSymlink();

describe("review read scope", () => {
  it.runIf(Boolean(process.env.CINDY_REVIEW_REAL_WORKSPACE))(
    "resolves a pnpm-linked source file in an explicitly requested real workspace",
    async () => {
      const workspace = process.env.CINDY_REVIEW_REAL_WORKSPACE!;
      const source = path.join(
        workspace,
        "apps",
        "mobile",
        "modules",
        "xdt-ios-app-distribution",
        "src",
        "index.ts",
      );
      expect((await fs.stat(source)).nlink).toBe(2);

      const grants = await buildReviewReadGrants(workspace, []);
      expect(await resolveReviewReadPath(source, workspace, grants)).toBe(
        await fs.realpath(source),
      );
    },
  );

  it("allows workspace files and exact external attachment grants", async () => {
    const root = await makeTempDir();
    const workspace = path.join(root, "workspace");
    const external = path.join(root, "contract.txt");
    await fs.mkdir(workspace);
    await fs.writeFile(path.join(workspace, "code.ts"), "export {};");
    await fs.writeFile(external, "terms");

    const grants = await buildReviewReadGrants(workspace, [external]);
    const realWorkspaceFile = await fs.realpath(
      path.join(workspace, "code.ts"),
    );
    const realExternal = await fs.realpath(external);
    expect(await resolveReviewReadPath("code.ts", workspace, grants)).toBe(
      realWorkspaceFile,
    );
    expect(await resolveReviewReadPath(external, workspace, grants)).toBe(
      realExternal,
    );
  });

  it("rejects sensitive files before a harness can preprocess them", async () => {
    const root = await makeTempDir();
    const workspace = path.join(root, "workspace");
    const dotenv = path.join(workspace, ".env.local");
    const gitConfig = path.join(workspace, ".git", "config");
    await fs.mkdir(workspace);
    await fs.mkdir(path.dirname(gitConfig));
    await fs.writeFile(dotenv, "TOKEN=secret");
    await fs.writeFile(gitConfig, "url=https://token@example.invalid/repo");

    const grants = await buildReviewReadGrants(workspace, []);
    await expect(
      assertReviewMessageContentPaths(
        [{ type: "image", path: dotenv, mimeType: "image/png" }],
        workspace,
        grants,
      ),
    ).rejects.toThrow(/refused/i);
    await expect(buildReviewReadGrants(workspace, [dotenv])).rejects.toThrow(
      /sensitive/i,
    );
    expect(
      await resolveReviewReadPath(gitConfig, workspace, grants),
    ).toBeNull();
  });

  it.skipIf(!canLink)("resolves symlinks before checking both scope and credential policy", async () => {
    const root = await makeTempDir();
    const workspace = path.join(root, "workspace");
    const outsideDir = path.join(root, "outside");
    const outside = path.join(outsideDir, "outside.txt");
    const keyDir = path.join(root, ".ssh");
    const key = path.join(keyDir, "id_ed25519");
    await fs.mkdir(workspace);
    await fs.mkdir(outsideDir);
    await fs.mkdir(keyDir);
    await fs.writeFile(outside, "outside");
    await fs.writeFile(key, "private-key");
    let outsideLink: string;
    let keyLink: string;
    if (process.platform === "win32") {
      const outsideJunction = path.join(workspace, "outside-link");
      const keyJunction = path.join(workspace, "key-link");
      await fs.symlink(outsideDir, outsideJunction, "junction");
      await fs.symlink(keyDir, keyJunction, "junction");
      outsideLink = path.join(outsideJunction, path.basename(outside));
      keyLink = path.join(keyJunction, path.basename(key));
    } else {
      outsideLink = path.join(workspace, "outside-link.txt");
      keyLink = path.join(workspace, "key.png");
      await fs.symlink(outside, outsideLink);
      await fs.symlink(key, keyLink);
    }

    const grants = await buildReviewReadGrants(workspace, []);
    expect(
      await resolveReviewReadPath(outsideLink, workspace, grants),
    ).toBeNull();
    expect(await resolveReviewReadPath(keyLink, workspace, grants)).toBeNull();
  });

  it("resolves directory junctions before checking scope and credential policy", async () => {
    const root = await makeTempDir();
    const workspace = path.join(root, "workspace");
    const outsideDir = path.join(root, "outside-dir");
    await fs.mkdir(workspace);
    await fs.mkdir(outsideDir);
    const outsideSecret = path.join(outsideDir, "token.env");
    const outsideDoc = path.join(outsideDir, "notes.txt");
    await fs.writeFile(outsideSecret, "SECRET=value");
    await fs.writeFile(outsideDoc, "public");
    const linkDir = path.join(workspace, "linked-dir");
    await fs.symlink(
      outsideDir,
      linkDir,
      process.platform === "win32" ? "junction" : "dir",
    );

    const grants = await buildReviewReadGrants(workspace, []);
    expect(
      await resolveReviewReadPath(
        path.join(linkDir, "token.env"),
        workspace,
        grants,
      ),
    ).toBeNull();
    expect(
      await resolveReviewReadPath(
        path.join(linkDir, "notes.txt"),
        workspace,
        grants,
      ),
    ).toBeNull();
  });

  it("rejects pre-existing hard links in workspace and explicit file grants", async () => {
    if (process.platform === "win32") return;
    const root = await makeTempDir();
    const workspace = path.join(root, "workspace");
    const outside = path.join(root, "outside-secret.txt");
    const linked = path.join(workspace, "linked.txt");
    await fs.mkdir(workspace);
    await fs.writeFile(outside, "sensitive bytes");
    await fs.link(outside, linked);

    const grants = await buildReviewReadGrants(workspace, []);
    expect(await resolveReviewReadPath(linked, workspace, grants)).toBeNull();
    await expect(buildReviewReadGrants(workspace, [outside])).rejects.toThrow(
      /multiply linked/i,
    );
    await expect(
      assertReviewMessageContentPaths(
        [{ type: "image", path: linked, mimeType: "image/png" }],
        workspace,
        grants,
      ),
    ).rejects.toThrow(/refused/i);
  });

  it("allows a two-link pnpm local package source only when its denied mirror is confined", async () => {
    if (process.platform === "win32") return;
    const root = await makeTempDir();
    const workspace = path.join(root, "workspace");
    const sourcePackage = path.join(
      workspace,
      "apps",
      "mobile",
      "modules",
      "local-module",
    );
    const source = path.join(sourcePackage, "src", "index.ts");
    const mirror = path.join(
      workspace,
      "node_modules",
      "local-module",
      "src",
      "index.ts",
    );
    await fs.mkdir(path.dirname(source), { recursive: true });
    await fs.mkdir(path.dirname(mirror), { recursive: true });
    await fs.writeFile(source, "export const value = 1;");
    await fs.link(source, mirror);

    const grants = await buildReviewReadGrants(workspace, [
      sourcePackage,
      source,
    ]);
    expect(await resolveReviewReadPath(source, workspace, grants)).toBe(
      await fs.realpath(source),
    );

    const outside = path.join(root, "outside.ts");
    await fs.link(source, outside);
    expect(await resolveReviewReadPath(source, workspace, grants)).toBeNull();
  });

  // symlink-platform-skip: This case validates POSIX inode and hard-link confinement semantics.
  it("uses a confined package manifest to resolve scoped pnpm mirrors", async () => {
    if (process.platform === "win32") return;
    const root = await makeTempDir();
    const workspace = path.join(root, "workspace");
    const packageRoot = path.join(workspace, "packages", "maker-core");
    const manifest = path.join(packageRoot, "package.json");
    const source = path.join(packageRoot, "src", "index.ts");
    const mirror = path.join(
      workspace,
      "node_modules",
      "@cindy",
      "maker-core",
      "src",
      "index.ts",
    );
    await fs.mkdir(path.dirname(source), { recursive: true });
    await fs.mkdir(path.dirname(mirror), { recursive: true });
    await fs.writeFile(manifest, '{"name":"@cindy/maker-core"}');
    await fs.writeFile(source, "export const value = 1;");
    await fs.link(source, mirror);

    const grants = await buildReviewReadGrants(workspace, [
      packageRoot,
      source,
    ]);
    expect(await resolveReviewReadPath(source, workspace, grants)).toBe(
      await fs.realpath(source),
    );

    const outsideManifest = path.join(root, "outside-package.json");
    await fs.writeFile(outsideManifest, '{"name":"@cindy/maker-core"}');
    await fs.unlink(manifest);
    await fs.symlink(outsideManifest, manifest);
    expect(await resolveReviewReadPath(source, workspace, grants)).toBeNull();
  });

  describe("read-only group attachments", () => {
    const blobHash = "ab".repeat(32);
    const managedUrl = `cindy-media://blobs/${blobHash}.png`;

    async function hostMediaFixture() {
      const root = await makeTempDir();
      const workspace = path.join(root, "workspace");
      const blob = path.join(root, "media", "blobs", blobHash.slice(0, 2), `${blobHash}.png`);
      const outsideFile = path.join(root, "owner-private.txt");
      await fs.mkdir(workspace);
      await fs.mkdir(path.dirname(blob), { recursive: true });
      await fs.writeFile(path.join(workspace, "notes.md"), "# notes");
      await fs.writeFile(blob, "png bytes");
      await fs.writeFile(outsideFile, "private");
      return { root, workspace, blob, outsideFile };
    }

    it("keeps Host media and in-scope files while dropping out-of-scope attachments with a notice", async () => {
      const { workspace, blob, outsideFile } = await hostMediaFixture();
      const grants = await buildReviewReadGrants(workspace, []);

      const confined = await confineReadOnlyMessageContent(
        [
          { type: "text", text: "@Ask Cindy what is wrong here?" },
          { type: "image", path: blob, managedUrl, mimeType: "image/png", pathOrigin: "desktop-host" },
          { type: "file", path: path.join(workspace, "notes.md") },
          { type: "file", path: outsideFile },
          { type: "image", path: outsideFile, mimeType: "image/png" },
        ],
        workspace,
        grants,
      );

      expect(confined).toEqual([
        { type: "text", text: "@Ask Cindy what is wrong here?" },
        { type: "image", path: await fs.realpath(blob), managedUrl, mimeType: "image/png", pathOrigin: "desktop-host" },
        { type: "file", path: await fs.realpath(path.join(workspace, "notes.md")) },
        { type: "text", text: readOnlyOmittedAttachmentsNotice(2) },
      ]);
    });

    it("does not let a managed URL vouch for a path that is not its blob", async () => {
      const { root, workspace, outsideFile } = await hostMediaFixture();
      const grants = await buildReviewReadGrants(workspace, []);
      const misnamed = path.join(root, "elsewhere", blobHash.slice(0, 2), "screenshot.png");
      const credential = path.join(root, ".ssh", blobHash.slice(0, 2), `${blobHash}.png`);
      await fs.mkdir(path.dirname(misnamed), { recursive: true });
      await fs.mkdir(path.dirname(credential), { recursive: true });
      await fs.writeFile(misnamed, "png bytes");
      await fs.writeFile(credential, "secret");

      for (const candidate of [
        { type: "image" as const, path: outsideFile, managedUrl },
        { type: "image" as const, path: misnamed, managedUrl },
        { type: "image" as const, path: credential, managedUrl },
        { type: "image" as const, path: outsideFile, managedUrl: "xdt-image://session/owner-private.txt" },
        { type: "file" as const, path: outsideFile },
      ]) {
        expect(await confineReadOnlyMessageContent([candidate], workspace, grants)).toEqual([
          { type: "text", text: readOnlyOmittedAttachmentsNotice(1) },
        ]);
      }
    });

    it.skipIf(!canLink)("resolves links in the blob position before trusting Host media", async () => {
      const { root, workspace, outsideFile } = await hostMediaFixture();
      const grants = await buildReviewReadGrants(workspace, []);
      const forged = path.join(root, "forged", blobHash.slice(0, 2), `${blobHash}.png`);
      await fs.mkdir(path.dirname(forged), { recursive: true });
      await fs.symlink(outsideFile, forged);

      expect(
        await confineReadOnlyMessageContent([{ type: "image", path: forged, managedUrl }], workspace, grants),
      ).toEqual([{ type: "text", text: readOnlyOmittedAttachmentsNotice(1) }]);
    });

    it("leaves plain text untouched and keeps Review strict for the same Host media", async () => {
      const { workspace, blob } = await hostMediaFixture();
      const grants = await buildReviewReadGrants(workspace, []);

      expect(await confineReadOnlyMessageContent("hello", workspace, grants)).toBe("hello");
      await expect(
        assertReviewMessageContentPaths([{ type: "image", path: blob, managedUrl }], workspace, grants),
      ).rejects.toThrow(/refused/i);
    });
  });

  describe("agent worktree workspaces", () => {
    it.each([
      ["claude worktree", ["repo", ".claude", "worktrees", "topic"]],
      ["codex worktree", [".codex", "worktrees", "ab12", "repo"]],
    ])(
      "allows source files inside a %s while keeping internal credentials and symlink escapes blocked",
      async (_label, workspaceSegments) => {
        const root = await makeTempDir();
        const workspace = path.join(root, ...workspaceSegments);
        const sourceFile = path.join(workspace, "src", "index.ts");
        const dotenvFile = path.join(workspace, ".env");
        const claudeSettings = path.join(workspace, ".claude", "settings.json");
        const codexAuth = path.join(workspace, ".codex", "auth.json");
        const outsideCredDir = path.join(root, ".claude");
        const outsideCred = path.join(outsideCredDir, "credentials.json");
        await fs.mkdir(path.dirname(sourceFile), { recursive: true });
        await fs.mkdir(path.dirname(claudeSettings), { recursive: true });
        await fs.mkdir(path.dirname(codexAuth), { recursive: true });
        await fs.mkdir(outsideCredDir, { recursive: true });
        await fs.writeFile(sourceFile, "export const ok = true;");
        await fs.writeFile(dotenvFile, "SECRET=1");
        await fs.writeFile(claudeSettings, '{"token":"secret"}');
        await fs.writeFile(codexAuth, '{"token":"secret"}');
        await fs.writeFile(outsideCred, '{"token":"outside"}');

        const grants = await buildReviewReadGrants(workspace, [sourceFile]);
        const realSource = await fs.realpath(sourceFile);
        const realWorkspace = await fs.realpath(workspace);

        expect(await resolveReviewReadPath("src/index.ts", workspace, grants)).toBe(realSource);
        expect(await resolveReviewReadPath(sourceFile, workspace, grants)).toBe(realSource);
        expect(await resolveReviewReadPath(realSource, workspace, grants)).toBe(realSource);
        expect(await resolveReviewReadPath(".", workspace, grants)).toBe(realWorkspace);

        expect(await resolveReviewReadPath(".env", workspace, grants)).toBeNull();
        expect(await resolveReviewReadPath(dotenvFile, workspace, grants)).toBeNull();
        expect(await resolveReviewReadPath(".claude/settings.json", workspace, grants)).toBeNull();
        expect(await resolveReviewReadPath(claudeSettings, workspace, grants)).toBeNull();
        expect(await resolveReviewReadPath(".codex/auth.json", workspace, grants)).toBeNull();
        expect(await resolveReviewReadPath(codexAuth, workspace, grants)).toBeNull();
        expect(await resolveReviewReadPath(outsideCred, workspace, grants)).toBeNull();

        await expect(buildReviewReadGrants(workspace, [dotenvFile])).rejects.toThrow(/sensitive/i);
        await expect(buildReviewReadGrants(workspace, [claudeSettings])).rejects.toThrow(/sensitive/i);
        await expect(buildReviewReadGrants(workspace, [codexAuth])).rejects.toThrow(/sensitive/i);
        await expect(buildReviewReadGrants(workspace, [outsideCred])).rejects.toThrow(/sensitive/i);

        if (canLink) {
          const escapeLink = path.join(workspace, "src", "escape.json");
          await fs.symlink(outsideCred, escapeLink);
          expect(await resolveReviewReadPath(escapeLink, workspace, grants)).toBeNull();
          await expect(buildReviewReadGrants(workspace, [escapeLink])).rejects.toThrow(/sensitive/i);
        }
      },
    );

    it("rejects credential roots and worktree containers themselves as workingDir or extraPaths", async () => {
      const root = await makeTempDir();
      const safeWorkspace = path.join(root, "workspace");
      const forbiddenDirs = [
        path.join(root, ".claude"),
        path.join(root, ".codex"),
        path.join(root, ".ssh"),
        path.join(root, ".claude", "worktrees"),
        path.join(root, ".codex", "worktrees"),
      ];
      await fs.mkdir(safeWorkspace, { recursive: true });
      for (const dir of forbiddenDirs) {
        await fs.mkdir(dir, { recursive: true });
        await expect(buildReviewReadGrants(dir, [])).rejects.toThrow(/sensitive/i);
        await expect(buildReviewReadGrants(safeWorkspace, [dir])).rejects.toThrow(/sensitive/i);
      }
    });

    it.each([
      [".config", ["gh", "hosts.yml"]],
      [".cargo", ["credentials.toml"]],
      [".m2", ["settings.xml"]],
    ])(
      "preserves root-spanning credential denials when workingDir ends in %s",
      async (parentName, childSegments) => {
        const root = await makeTempDir();
        const plainDir = path.join(root, parentName);
        const plainSecret = path.join(plainDir, ...childSegments);
        const worktreeSubdir = path.join(root, "repo", ".claude", "worktrees", "topic", parentName);
        const worktreeSecret = path.join(worktreeSubdir, ...childSegments);
        await fs.mkdir(path.dirname(plainSecret), { recursive: true });
        await fs.mkdir(path.dirname(worktreeSecret), { recursive: true });
        await fs.writeFile(plainSecret, "secret");
        await fs.writeFile(worktreeSecret, "secret");

        const relativeSecret = path.join(...childSegments);
        const plainGrants = await buildReviewReadGrants(plainDir, []);
        expect(await resolveReviewReadPath(relativeSecret, plainDir, plainGrants)).toBeNull();
        expect(await resolveReviewReadPath(plainSecret, plainDir, plainGrants)).toBeNull();
        await expect(buildReviewReadGrants(plainDir, [plainSecret])).rejects.toThrow(/sensitive/i);

        const worktreeGrants = await buildReviewReadGrants(worktreeSubdir, []);
        expect(await resolveReviewReadPath(relativeSecret, worktreeSubdir, worktreeGrants)).toBeNull();
        expect(await resolveReviewReadPath(worktreeSecret, worktreeSubdir, worktreeGrants)).toBeNull();
        await expect(buildReviewReadGrants(worktreeSubdir, [worktreeSecret])).rejects.toThrow(
          /sensitive/i,
        );
      },
    );

    it("honors the approved worktree grant even when its parent repository directory is also granted", async () => {
      const root = await makeTempDir();
      const repoRoot = path.join(root, "repo");
      const workspace = path.join(repoRoot, ".claude", "worktrees", "topic");
      const sourceFile = path.join(workspace, "src", "index.ts");
      const dotenvFile = path.join(workspace, ".env");
      const repoClaudeSettings = path.join(repoRoot, ".claude", "settings.json");
      const otherWorktreeFile = path.join(repoRoot, ".claude", "worktrees", "other", "index.ts");
      await fs.mkdir(path.dirname(sourceFile), { recursive: true });
      await fs.mkdir(path.dirname(otherWorktreeFile), { recursive: true });
      await fs.writeFile(sourceFile, "export const ok = true;");
      await fs.writeFile(dotenvFile, "SECRET=1");
      await fs.writeFile(repoClaudeSettings, '{"token":"secret"}');
      await fs.writeFile(otherWorktreeFile, "export const other = true;");

      const grants = await buildReviewReadGrants(workspace, [repoRoot]);
      const realSource = await fs.realpath(sourceFile);

      expect(await resolveReviewReadPath("src/index.ts", workspace, grants)).toBe(realSource);
      expect(await resolveReviewReadPath(sourceFile, workspace, grants)).toBe(realSource);
      expect(await resolveReviewReadPath(".env", workspace, grants)).toBeNull();
      expect(await resolveReviewReadPath(repoClaudeSettings, workspace, grants)).toBeNull();
      expect(await resolveReviewReadPath(otherWorktreeFile, workspace, grants)).toBeNull();
    });
  });
});
