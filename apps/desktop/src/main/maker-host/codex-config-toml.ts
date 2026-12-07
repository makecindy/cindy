import { promises as fs } from 'node:fs';
import path from 'node:path';
import { parse } from 'smol-toml';

/** Match native Codex: accept one leading UTF-8 BOM, not arbitrary whitespace/BOMs.
 * Parse only; callers retain the original bytes for preservation and write guards.
 */
export function parseCodexConfigToml(text: string) {
  return parse(text.replace(/^\uFEFF/, ''));
}

function asRecord(value: unknown): Record<string, unknown> | undefined {
  return value && typeof value === 'object' && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : undefined;
}

function extractUpdatePlanEnabled(table: Record<string, unknown> | undefined): boolean | undefined {
  const tools = asRecord(table?.tools);
  const updatePlan = asRecord(tools?.update_plan);
  return typeof updatePlan?.enabled === 'boolean' ? updatePlan.enabled : undefined;
}

async function readCodexConfigRecord(filePath: string): Promise<Record<string, unknown> | undefined> {
  try {
    const text = await fs.readFile(filePath, 'utf8');
    return asRecord(parseCodexConfigToml(text));
  } catch {
    return undefined;
  }
}

function isSafeProfileName(name: string): boolean {
  return name.length > 0 && name !== '.' && name !== '..' && !name.includes('/') && !name.includes('\\');
}

/**
 * 读取用户在 Codex `config.toml`（以及生效 profile 的配置块 / `<profile>.config.toml`）中
 * 显式配置的 `tools.update_plan.enabled`。
 *
 * 按候选 `codexHomes` 顺序查找（先当前运行 `CODEX_HOME`，再独立 CLI 默认 `~/.codex`）：
 * 返回首个显式布尔值；缺失、损坏或非布尔值一律返回 `undefined`（回到 Cindy 默认开启）。
 */
export async function readUserCodexUpdatePlanOverride(
  codexHomes: readonly string[],
): Promise<boolean | undefined> {
  const seen = new Set<string>();
  for (const home of codexHomes) {
    const trimmed = home.trim();
    if (!trimmed) continue;
    const normalized = path.resolve(trimmed);
    if (seen.has(normalized)) continue;
    seen.add(normalized);

    const config = await readCodexConfigRecord(path.join(normalized, 'config.toml'));
    if (!config) continue;

    let value = extractUpdatePlanEnabled(config);
    if (typeof config.profile === 'string') {
      const profile = config.profile.trim();
      if (profile) {
        const profiles = asRecord(config.profiles);
        const inlineProfileValue = extractUpdatePlanEnabled(asRecord(profiles?.[profile]));
        if (inlineProfileValue !== undefined) value = inlineProfileValue;
        if (isSafeProfileName(profile)) {
          const profileFile = await readCodexConfigRecord(path.join(normalized, `${profile}.config.toml`));
          const fileProfileValue = extractUpdatePlanEnabled(profileFile);
          if (fileProfileValue !== undefined) value = fileProfileValue;
        }
      }
    }
    if (value !== undefined) return value;
  }
  return undefined;
}
