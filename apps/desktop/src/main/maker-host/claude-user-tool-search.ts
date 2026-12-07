/**
 * 读取用户**显式**配置的 Claude Code 行为环境变量覆盖。
 *
 * - `ENABLE_TOOL_SEARCH`（issue #7524）：Cindy 对未知兼容性的上游默认注入为 `'false'`
 *   （#2929 的 fail-closed 防线），但 flags 合并进子进程环境后优先级高于 settings.json 的
 *   `env` 块，用户主动写下的配置会被静默覆盖。
 * - `CLAUDE_CODE_ENABLE_TODO_TOOLS`（#14082 后续）：Cindy 默认注入 `'1'` 让网关模型和新
 *   模型也能使用计划工具（#11024、#9871），但用户显式配置为 `'0'` / `'false'` 等值时
 *   不应被静默覆写回 `'1'`。
 *
 * 优先级与终端里直接运行 claude 一致:宿主进程环境 > ~/.claude/settings.json 的 env。
 * 只读对应单个键,不读取、不记录该文件的其它内容;读不到、解析失败或值不合法一律视为
 * 未配置(回到 Cindy 默认)。
 *
 * 解析口径与 Claude CLI 一致:接受 BOM、注释与尾逗号(JSONC)。maker-core 的
 * workspace-settings-guard 里有同样的 stripJsonc,但它没有从包里导出;为避免为此改动共享包
 * 的 exports,这里保留一份同逻辑的小函数,两处改动时需同步。
 */
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

// Claude Code 接受 true / false / auto / auto:N(阈值百分比)。其它值按未配置处理,
// 避免把任意字符串写进子进程环境。
const TOOL_SEARCH_VALUE = /^(?:true|false|auto(?::\d{1,3})?)$/i;

// Claude Code 对布尔行为开关按 1/0/true/false/yes/no/on/off 解析。其它值按未配置处理。
const BOOLEAN_ENV_VALUE = /^(?:1|0|true|false|yes|no|on|off)$/i;

/** 去掉 JSONC 的注释与尾逗号(字符串里的内容原样保留)。 */
function stripJsonc(text: string): string {
  let out = '';
  let inString = false;
  for (let i = 0; i < text.length; i += 1) {
    const ch = text[i]!;
    if (inString) {
      out += ch;
      if (ch === '\\') {
        out += text[i + 1] ?? '';
        i += 1;
      } else if (ch === '"') {
        inString = false;
      }
      continue;
    }
    if (ch === '"') {
      inString = true;
      out += ch;
    } else if (ch === '/' && text[i + 1] === '/') {
      while (i < text.length && text[i] !== '\n') i += 1;
      out += '\n';
    } else if (ch === '/' && text[i + 1] === '*') {
      const end = text.indexOf('*/', i + 2);
      i = end === -1 ? text.length : end + 1;
      out += ' ';
    } else {
      out += ch;
    }
  }
  return out.replace(/,(\s*[}\]])/g, '$1');
}

function normalizeByPattern(value: unknown, pattern: RegExp): string | undefined {
  if (typeof value !== 'string') return undefined;
  const trimmed = value.trim();
  return pattern.test(trimmed) ? trimmed.toLowerCase() : undefined;
}

function resolveClaudeConfigDir(homeDir: string, configDir?: string): string {
  const trimmed = configDir?.trim();
  return trimmed || path.join(homeDir, '.claude');
}

function parseClaudeSettingsEnv(raw: string): Record<string, unknown> | undefined {
  const text = raw.startsWith('\uFEFF') ? raw.slice(1) : raw;
  const parsed: unknown = JSON.parse(stripJsonc(text));
  const settingsEnv = (parsed as { env?: unknown } | null)?.env;
  return settingsEnv && typeof settingsEnv === 'object' && !Array.isArray(settingsEnv)
    ? (settingsEnv as Record<string, unknown>)
    : undefined;
}

function readClaudeSettingsEnvSync(configDir: string): Record<string, unknown> | undefined {
  try {
    return parseClaudeSettingsEnv(fs.readFileSync(path.join(configDir, 'settings.json'), 'utf8'));
  } catch {
    return undefined;
  }
}

async function readClaudeSettingsEnvAsync(configDir: string): Promise<Record<string, unknown> | undefined> {
  try {
    return parseClaudeSettingsEnv(await fs.promises.readFile(path.join(configDir, 'settings.json'), 'utf8'));
  } catch {
    return undefined;
  }
}

export async function readUserToolSearchOverride(
  env: NodeJS.ProcessEnv = process.env,
  homeDir: string = os.homedir(),
  configDir?: string,
): Promise<string | undefined> {
  const fromEnv = normalizeByPattern(env.ENABLE_TOOL_SEARCH, TOOL_SEARCH_VALUE);
  if (fromEnv) return fromEnv;
  const settingsEnv = await readClaudeSettingsEnvAsync(resolveClaudeConfigDir(homeDir, configDir));
  return normalizeByPattern(settingsEnv?.ENABLE_TOOL_SEARCH, TOOL_SEARCH_VALUE);
}

export function readUserTodoToolsOverride(
  env: NodeJS.ProcessEnv = process.env,
  homeDir: string = os.homedir(),
  configDir?: string,
): string | undefined {
  const fromEnv = normalizeByPattern(env.CLAUDE_CODE_ENABLE_TODO_TOOLS, BOOLEAN_ENV_VALUE);
  if (fromEnv) return fromEnv;
  return normalizeByPattern(
    readClaudeSettingsEnvSync(resolveClaudeConfigDir(homeDir, configDir))?.CLAUDE_CODE_ENABLE_TODO_TOOLS,
    BOOLEAN_ENV_VALUE,
  );
}
