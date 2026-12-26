import crypto from "node:crypto";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import type { AgentDeps } from "../base-agent.js";

type ManagedSkills = Awaited<
  ReturnType<NonNullable<AgentDeps["getManagedSkills"]>>
>;

export interface ManagedSkillPlugins {
  stagingDir?: string;
  roots: string[];
  dispose: () => Promise<void>;
}

interface ResolvedManagedSkill {
  pluginName: string;
  skillName: string;
  source: string;
}

interface SharedProjectionEntry {
  hash: string;
  stagingDir: string;
  refs: number;
  ready: Promise<void>;
}

const activeProjections = new Map<string, SharedProjectionEntry>();

export function __activeManagedSkillProjectionCountForTests(): number {
  return activeProjections.size;
}

function computeProjectionHash(skills: readonly ResolvedManagedSkill[]): string {
  const hash = crypto.createHash("sha256");
  const sorted = [...skills].sort(
    (a, b) =>
      a.pluginName.localeCompare(b.pluginName) ||
      a.skillName.localeCompare(b.skillName) ||
      a.source.localeCompare(b.source),
  );
  for (const skill of sorted) {
    hash.update(skill.pluginName);
    hash.update("\0");
    hash.update(skill.skillName);
    hash.update("\0");
    hash.update(skill.source);
    hash.update("\n");
  }
  return hash.digest("hex").slice(0, 24);
}

async function directoryExists(dir: string): Promise<boolean> {
  try {
    return (await fs.stat(dir)).isDirectory();
  } catch {
    return false;
  }
}

async function acquireProjection(
  hash: string,
  available: readonly ResolvedManagedSkill[],
): Promise<SharedProjectionEntry> {
  for (;;) {
    const existing = activeProjections.get(hash);
    if (existing) {
      existing.refs += 1;
      try {
        await existing.ready;
      } catch (error) {
        existing.refs -= 1;
        throw error;
      }
      if (await directoryExists(existing.stagingDir)) {
        return existing;
      }
      existing.refs -= 1;
      if (activeProjections.get(hash) === existing) {
        activeProjections.delete(hash);
      }
      if (existing.refs === 0 && existing.stagingDir) {
        await fs
          .rm(existing.stagingDir, { recursive: true, force: true })
          .catch(() => {});
      }
      continue;
    }

    const entry: SharedProjectionEntry = {
      hash,
      stagingDir: "",
      refs: 1,
      ready: Promise.resolve(),
    };
    entry.ready = (async () => {
      let staging = "";
      try {
        staging = await fs.mkdtemp(
          path.join(os.tmpdir(), `cindy-claude-skills-${hash}-`),
        );
        entry.stagingDir = staging;
        const byPlugin = new Map<string, ResolvedManagedSkill[]>();
        for (const skill of available) {
          const list = byPlugin.get(skill.pluginName);
          if (list) list.push(skill);
          else byPlugin.set(skill.pluginName, [skill]);
        }
        const linkType = process.platform === "win32" ? "junction" : "dir";
        await Promise.all(
          [...byPlugin.entries()].map(async ([pluginName, pluginSkills]) => {
            const root = path.join(staging, pluginName);
            await Promise.all([
              fs.mkdir(path.join(root, ".claude-plugin"), { recursive: true }),
              fs.mkdir(path.join(root, "skills"), { recursive: true }),
            ]);
            const manifestPath = path.join(
              root,
              ".claude-plugin",
              "plugin.json",
            );
            await fs.writeFile(
              manifestPath,
              JSON.stringify({ name: pluginName, version: "1.0.0" }),
            );
            if (process.platform !== "win32") {
              await fs.chmod(manifestPath, 0o444);
            }
            await Promise.all(
              pluginSkills.map((skill) =>
                fs.symlink(
                  skill.source,
                  path.join(root, "skills", skill.skillName),
                  linkType,
                ),
              ),
            );
          }),
        );
      } catch (error) {
        if (activeProjections.get(hash) === entry) {
          activeProjections.delete(hash);
        }
        if (staging) {
          await fs.rm(staging, { recursive: true, force: true }).catch(() => {});
        }
        throw error;
      }
    })();
    activeProjections.set(hash, entry);
    try {
      await entry.ready;
      return entry;
    } catch (error) {
      entry.refs -= 1;
      if (activeProjections.get(hash) === entry) {
        activeProjections.delete(hash);
      }
      throw error;
    }
  }
}

export async function prepareManagedSkillPlugins(
  skills: ManagedSkills,
  onUnavailable?: (name: string) => void,
): Promise<ManagedSkillPlugins> {
  if (!skills.length) return { roots: [], dispose: async () => {} };
  const parsed: Array<{
    pluginName: string;
    skillName: string;
    skillPath: string;
    claudeCommandName: string;
  }> = [];
  for (const skill of skills) {
    if (!skill.path) {
      throw new Error(`Managed skill has no path: ${skill.name}`);
    }
    const [pluginName, skillName, extra] = skill.claudeCommandName.split(":");
    if (
      extra !== undefined ||
      !pluginName ||
      !skillName ||
      !/^[a-zA-Z0-9][a-zA-Z0-9._-]*$/.test(pluginName) ||
      !/^[a-zA-Z0-9][a-zA-Z0-9._-]*$/.test(skillName)
    ) {
      throw new Error(
        `Invalid managed Claude command: ${skill.claudeCommandName}`,
      );
    }
    parsed.push({
      pluginName,
      skillName,
      skillPath: skill.path,
      claudeCommandName: skill.claudeCommandName,
    });
  }

  const resolvedResults = await Promise.all(
    parsed.map(async (item) => {
      try {
        const source = await fs.realpath(path.dirname(item.skillPath));
        return { ok: true as const, item, source };
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
        return { ok: false as const, item };
      }
    }),
  );

  const available: ResolvedManagedSkill[] = [];
  const seenCommands = new Set<string>();
  const pluginOrder: string[] = [];
  const seenPlugins = new Set<string>();
  for (const entry of resolvedResults) {
    if (!entry.ok) {
      onUnavailable?.(entry.item.claudeCommandName);
      continue;
    }
    const commandKey = `${entry.item.pluginName}\0${entry.item.skillName}`;
    if (seenCommands.has(commandKey)) {
      throw Object.assign(
        new Error(
          `Duplicate managed Claude command: ${entry.item.claudeCommandName}`,
        ),
        { code: "EEXIST" },
      );
    }
    seenCommands.add(commandKey);
    available.push({
      pluginName: entry.item.pluginName,
      skillName: entry.item.skillName,
      source: entry.source,
    });
    if (!seenPlugins.has(entry.item.pluginName)) {
      seenPlugins.add(entry.item.pluginName);
      pluginOrder.push(entry.item.pluginName);
    }
  }

  if (!available.length) return { roots: [], dispose: async () => {} };

  const hash = computeProjectionHash(available);
  const entry = await acquireProjection(hash, available);
  let disposed = false;
  const dispose = async () => {
    if (disposed) return;
    disposed = true;
    entry.refs -= 1;
    if (entry.refs > 0) return;
    if (activeProjections.get(hash) === entry) {
      activeProjections.delete(hash);
    }
    await fs.rm(entry.stagingDir, { recursive: true, force: true });
  };
  return {
    stagingDir: entry.stagingDir,
    roots: pluginOrder.map((pluginName) =>
      path.join(entry.stagingDir, pluginName),
    ),
    dispose,
  };
}
