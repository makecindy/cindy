import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  __activeManagedSkillProjectionCountForTests,
  prepareManagedSkillPlugins,
} from "../managed-skill-plugins.js";

const cleanup: Array<() => Promise<void>> = [];
afterEach(async () => {
  vi.restoreAllMocks();
  await Promise.all(cleanup.splice(0).map((remove) => remove()));
  expect(__activeManagedSkillProjectionCountForTests()).toBe(0);
});

describe("private Claude skill projections", () => {
  it("mounts only selected skills, preserves plugin namespaces and removes only temporary links", async () => {
    const root = await fs.mkdtemp(
      path.join(os.tmpdir(), "cindy-managed-plugin-test-"),
    );
    cleanup.push(() => fs.rm(root, { recursive: true, force: true }));
    const source = path.join(root, "approved", "learn");
    await fs.mkdir(source, { recursive: true });
    await fs.writeFile(
      path.join(source, "SKILL.md"),
      "---\nname: learn\ndescription: Fixture\n---\nBody",
    );
    const projection = await prepareManagedSkillPlugins(
      ["cindy", "cindy-plugin-example"].map((plugin) => ({
        kind: "agent-skill",
        name: "learn",
        source: "skill",
        path: path.join(source, "SKILL.md"),
        claudeCommandName: `${plugin}:learn`,
      })),
    );
    cleanup.push(projection.dispose);
    expect(projection.roots).toHaveLength(2);
    for (const plugin of projection.roots) {
      expect(
        JSON.parse(
          await fs.readFile(
            path.join(plugin, ".claude-plugin", "plugin.json"),
            "utf8",
          ),
        ).name,
      ).toBe(path.basename(plugin));
      expect(await fs.readdir(path.join(plugin, "skills"))).toEqual(["learn"]);
      expect(await fs.realpath(path.join(plugin, "skills", "learn"))).toBe(
        await fs.realpath(source),
      );
    }
    await projection.dispose();
    await expect(fs.stat(projection.roots[0]!)).rejects.toMatchObject({
      code: "ENOENT",
    });
    expect(await fs.readFile(path.join(source, "SKILL.md"), "utf8")).toContain(
      "Body",
    );
  });

  it("skips a source removed after discovery while keeping other selected skills", async () => {
    const root = await fs.mkdtemp(
      path.join(os.tmpdir(), "cindy-managed-plugin-race-"),
    );
    cleanup.push(() => fs.rm(root, { recursive: true, force: true }));
    const kept = path.join(root, "kept");
    const removed = path.join(root, "removed");
    await fs.mkdir(kept);
    await fs.mkdir(removed);
    const discovered = [kept, removed].map((source) => ({
      kind: "agent-skill" as const,
      name: path.basename(source),
      source: "skill" as const,
      path: path.join(source, "SKILL.md"),
      claudeCommandName: `cindy:${path.basename(source)}`,
    }));
    await fs.rm(removed, { recursive: true });
    const warnings: string[] = [];
    const projection = await prepareManagedSkillPlugins(discovered, (name) =>
      warnings.push(name),
    );
    cleanup.push(projection.dispose);
    expect(warnings).toEqual(["cindy:removed"]);
    expect(projection.roots).toHaveLength(1);
    expect(await fs.readdir(path.join(projection.roots[0]!, "skills"))).toEqual(
      ["kept"],
    );
  });

  it("does not mount a plugin when no skills are enabled", async () => {
    const projection = await prepareManagedSkillPlugins([]);
    expect(projection.roots).toEqual([]);
    await projection.dispose();
  });

  it("coalesces concurrent identical mounts into one staging dir regardless of order and refcounts disposal idempotently", async () => {
    const root = await fs.mkdtemp(
      path.join(os.tmpdir(), "cindy-managed-plugin-share-"),
    );
    cleanup.push(() => fs.rm(root, { recursive: true, force: true }));
    const alpha = path.join(root, "alpha");
    const beta = path.join(root, "beta");
    await fs.mkdir(alpha, { recursive: true });
    await fs.mkdir(beta, { recursive: true });
    await fs.writeFile(path.join(alpha, "SKILL.md"), "# alpha");
    await fs.writeFile(path.join(beta, "SKILL.md"), "# beta");

    const skillA = {
      kind: "agent-skill" as const,
      name: "alpha",
      source: "skill" as const,
      path: path.join(alpha, "SKILL.md"),
      claudeCommandName: "cindy:alpha",
    };
    const skillB = {
      kind: "agent-skill" as const,
      name: "beta",
      source: "skill" as const,
      path: path.join(beta, "SKILL.md"),
      claudeCommandName: "cindy-plugin-x:beta",
    };

    const mkdtempSpy = vi.spyOn(fs, "mkdtemp");
    const projections = await Promise.all([
      prepareManagedSkillPlugins([skillA, skillB]),
      prepareManagedSkillPlugins([skillB, skillA]),
      prepareManagedSkillPlugins([skillA, skillB]),
      prepareManagedSkillPlugins([skillA, skillB]),
      prepareManagedSkillPlugins([skillB, skillA]),
    ]);
    for (const p of projections) cleanup.push(p.dispose);

    expect(mkdtempSpy).toHaveBeenCalledTimes(1);
    const stagingDirs = new Set(projections.map((p) => p.stagingDir));
    expect(stagingDirs.size).toBe(1);
    expect(projections[0]!.roots.map((r) => path.basename(r))).toEqual([
      "cindy",
      "cindy-plugin-x",
    ]);
    expect(projections[1]!.roots.map((r) => path.basename(r))).toEqual([
      "cindy-plugin-x",
      "cindy",
    ]);

    if (process.platform !== "win32") {
      const manifestStat = await fs.stat(
        path.join(projections[0]!.roots[0]!, ".claude-plugin", "plugin.json"),
      );
      expect(manifestStat.mode & 0o222).toBe(0);
    }

    await projections[0]!.dispose();
    await projections[0]!.dispose();
    await Promise.all(projections.slice(1, 4).map((p) => p.dispose()));
    expect(
      await fs.readdir(path.join(projections[4]!.roots[0]!, "skills")),
    ).toEqual(["beta"]);
    expect(__activeManagedSkillProjectionCountForTests()).toBe(1);

    await projections[4]!.dispose();
    await expect(fs.stat(projections[0]!.stagingDir!)).rejects.toMatchObject({
      code: "ENOENT",
    });
    expect(__activeManagedSkillProjectionCountForTests()).toBe(0);
  });

  it("isolates projections across different skill sets and symlink retargeting", async () => {
    const root = await fs.mkdtemp(
      path.join(os.tmpdir(), "cindy-managed-plugin-isolate-"),
    );
    cleanup.push(() => fs.rm(root, { recursive: true, force: true }));
    const v1 = path.join(root, "v1");
    const v2 = path.join(root, "v2");
    const alias = path.join(root, "alias");
    await fs.mkdir(v1);
    await fs.mkdir(v2);
    await fs.writeFile(path.join(v1, "SKILL.md"), "# v1");
    await fs.writeFile(path.join(v2, "SKILL.md"), "# v2");
    await fs.symlink(
      v1,
      alias,
      process.platform === "win32" ? "junction" : "dir",
    );

    const first = await prepareManagedSkillPlugins([
      {
        kind: "agent-skill",
        name: "learn",
        source: "skill",
        path: path.join(alias, "SKILL.md"),
        claudeCommandName: "cindy:learn",
      },
    ]);
    cleanup.push(first.dispose);

    await fs.unlink(alias);
    await fs.symlink(
      v2,
      alias,
      process.platform === "win32" ? "junction" : "dir",
    );

    const second = await prepareManagedSkillPlugins([
      {
        kind: "agent-skill",
        name: "learn",
        source: "skill",
        path: path.join(alias, "SKILL.md"),
        claudeCommandName: "cindy:learn",
      },
    ]);
    cleanup.push(second.dispose);

    expect(first.stagingDir).not.toBe(second.stagingDir);
    expect(await fs.realpath(path.join(first.roots[0]!, "skills", "learn"))).toBe(
      await fs.realpath(v1),
    );
    expect(
      await fs.realpath(path.join(second.roots[0]!, "skills", "learn")),
    ).toBe(await fs.realpath(v2));
  });

  it("rebuilds cleanly when an active staging dir is externally deleted or a dispose races with a new acquire", async () => {
    const root = await fs.mkdtemp(
      path.join(os.tmpdir(), "cindy-managed-plugin-heal-"),
    );
    cleanup.push(() => fs.rm(root, { recursive: true, force: true }));
    const skillDir = path.join(root, "learn");
    await fs.mkdir(skillDir);
    await fs.writeFile(path.join(skillDir, "SKILL.md"), "# learn");
    const skills = [
      {
        kind: "agent-skill" as const,
        name: "learn",
        source: "skill" as const,
        path: path.join(skillDir, "SKILL.md"),
        claudeCommandName: "cindy:learn",
      },
    ];

    const first = await prepareManagedSkillPlugins(skills);
    cleanup.push(first.dispose);
    await fs.rm(first.stagingDir!, { recursive: true, force: true });

    const healed = await prepareManagedSkillPlugins(skills);
    cleanup.push(healed.dispose);
    expect(healed.stagingDir).not.toBe(first.stagingDir);
    expect(await fs.readdir(path.join(healed.roots[0]!, "skills"))).toEqual([
      "learn",
    ]);

    await first.dispose();
    expect(await fs.readdir(path.join(healed.roots[0]!, "skills"))).toEqual([
      "learn",
    ]);

    const [, replacement] = await Promise.all([
      healed.dispose(),
      prepareManagedSkillPlugins(skills),
    ]);
    cleanup.push(replacement.dispose);
    expect(
      await fs.readdir(path.join(replacement.roots[0]!, "skills")),
    ).toEqual(["learn"]);
  });

  it("delivers onUnavailable to every caller, skips staging when all are missing, and cleans up on build failure", async () => {
    const root = await fs.mkdtemp(
      path.join(os.tmpdir(), "cindy-managed-plugin-errors-"),
    );
    cleanup.push(() => fs.rm(root, { recursive: true, force: true }));
    const kept = path.join(root, "kept");
    const missing = path.join(root, "missing");
    await fs.mkdir(kept);

    const mkdtempSpy = vi.spyOn(fs, "mkdtemp");
    const allMissingWarnings: string[] = [];
    const emptyProjection = await prepareManagedSkillPlugins(
      [
        {
          kind: "agent-skill",
          name: "missing",
          source: "skill",
          path: path.join(missing, "SKILL.md"),
          claudeCommandName: "cindy:missing",
        },
      ],
      (name) => allMissingWarnings.push(name),
    );
    expect(allMissingWarnings).toEqual(["cindy:missing"]);
    expect(emptyProjection.roots).toEqual([]);
    expect(emptyProjection.stagingDir).toBeUndefined();
    expect(mkdtempSpy).not.toHaveBeenCalled();

    const warningsA: string[] = [];
    const warningsB: string[] = [];
    const partial = [
      {
        kind: "agent-skill" as const,
        name: "kept",
        source: "skill" as const,
        path: path.join(kept, "SKILL.md"),
        claudeCommandName: "cindy:kept",
      },
      {
        kind: "agent-skill" as const,
        name: "missing",
        source: "skill" as const,
        path: path.join(missing, "SKILL.md"),
        claudeCommandName: "cindy:missing",
      },
    ];
    const [pA, pB] = await Promise.all([
      prepareManagedSkillPlugins(partial, (name) => warningsA.push(name)),
      prepareManagedSkillPlugins(partial, (name) => warningsB.push(name)),
    ]);
    cleanup.push(pA.dispose, pB.dispose);
    expect(warningsA).toEqual(["cindy:missing"]);
    expect(warningsB).toEqual(["cindy:missing"]);
    expect(pA.stagingDir).toBe(pB.stagingDir);
    await pA.dispose();
    await pB.dispose();

    const single = [partial[0]!];
    let rejectMkdtemp!: (error: Error) => void;
    mkdtempSpy.mockImplementationOnce(
      () =>
        new Promise<string>((_resolve, reject) => {
          rejectMkdtemp = reject;
        }),
    );
    const pendingFailure = Promise.allSettled([
      prepareManagedSkillPlugins(single),
      prepareManagedSkillPlugins(single),
    ]);
    await vi.waitFor(() => {
      expect(rejectMkdtemp).toBeTypeOf("function");
    });
    await Promise.resolve();
    rejectMkdtemp(Object.assign(new Error("ENOSPC"), { code: "ENOSPC" }));
    const settled = await pendingFailure;
    for (const res of settled) {
      if (res.status === "fulfilled") cleanup.push(res.value.dispose);
    }
    expect(settled.every((res) => res.status === "rejected")).toBe(true);
    expect(__activeManagedSkillProjectionCountForTests()).toBe(0);

    const recovered = await prepareManagedSkillPlugins(single);
    cleanup.push(recovered.dispose);
    expect(
      await fs.readdir(path.join(recovered.roots[0]!, "skills")),
    ).toEqual(["kept"]);

    await expect(
      prepareManagedSkillPlugins([partial[0]!, partial[0]!]),
    ).rejects.toMatchObject({ code: "EEXIST" });
    await expect(
      prepareManagedSkillPlugins([
        {
          kind: "agent-skill",
          name: "bad",
          source: "skill",
          path: path.join(kept, "SKILL.md"),
          claudeCommandName: "../escape:bad",
        },
      ]),
    ).rejects.toThrow("Invalid managed Claude command");
  });
});
