import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const ARTIFACT_VALUE = /^(?:0|1|true|false|yes|no|on|off)$/i;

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
  return ARTIFACT_VALUE.test(trimmed) ? trimmed.toLowerCase() : undefined;
}

export async function readUserArtifactOverride(
  configDir?: string,
  homeDir: string = os.homedir(),
): Promise<string | undefined> {
  const baseDir = configDir?.trim() || path.join(homeDir, '.claude');
  try {
    const raw = await fs.promises.readFile(path.join(baseDir, 'settings.json'), 'utf8');
    const text = raw.startsWith('\uFEFF') ? raw.slice(1) : raw;
    const parsed: unknown = JSON.parse(stripJsonc(text));
    const settingsEnv = (parsed as { env?: Record<string, unknown> } | null)?.env;
    return normalize(settingsEnv?.CLAUDE_CODE_ARTIFACT);
  } catch {
    return undefined;
  }
}
