import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const TOOL_SEARCH_VALUE = /^(?:true|false|auto(?::\d{1,3})?)$/i;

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

function normalize(value: unknown): string | undefined {
  if (typeof value !== 'string') return undefined;
  const trimmed = value.trim();
  return TOOL_SEARCH_VALUE.test(trimmed) ? trimmed.toLowerCase() : undefined;
}

export async function readUserToolSearchOverride(
  env: NodeJS.ProcessEnv = process.env,
  homeDir: string = os.homedir(),
): Promise<string | undefined> {
  const fromEnv = normalize(env.ENABLE_TOOL_SEARCH);
  if (fromEnv) return fromEnv;
  try {
    const raw = await fs.promises.readFile(path.join(homeDir, '.claude', 'settings.json'), 'utf8');
    const text = raw.startsWith('\uFEFF') ? raw.slice(1) : raw;
    const parsed: unknown = JSON.parse(stripJsonc(text));
    const settingsEnv = (parsed as { env?: Record<string, unknown> } | null)?.env;
    return normalize(settingsEnv?.ENABLE_TOOL_SEARCH);
  } catch {
    return undefined;
  }
}
