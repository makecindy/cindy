import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import { createLogger, type Logger } from '../logger.js';

const ARTIFACT_VALUE = /^(?:0|1|true|false|yes|no|on|off)$/i;
const SAFE_ERRNO_CODE = /^[A-Z][A-Z0-9_]{1,31}$/;
const FAILURE_LOG_THROTTLE_MS = 60_000;
const MAX_TRACKED_FAILURE_KEYS = 64;

const defaultLogger = createLogger('claude-user-artifact');

interface FailureRecord {
  stage: 'read' | 'parse';
  code: string;
  loggedAt: number;
}

const lastFailureByPath = new Map<string, FailureRecord>();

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

function controlledReadCode(error: unknown): string {
  const code = (error as NodeJS.ErrnoException | null)?.code;
  return typeof code === 'string' && SAFE_ERRNO_CODE.test(code) ? code : 'READ_FAILED';
}

function recordFailure(
  settingsPath: string,
  profile: 'default' | 'custom',
  stage: 'read' | 'parse',
  code: string,
  logger: Pick<Logger, 'warn' | 'info'>,
  now: number,
): void {
  const previous = lastFailureByPath.get(settingsPath);
  if (
    previous
    && previous.stage === stage
    && previous.code === code
    && now - previous.loggedAt < FAILURE_LOG_THROTTLE_MS
  ) {
    return;
  }
  if (!previous && lastFailureByPath.size >= MAX_TRACKED_FAILURE_KEYS) {
    const oldest = lastFailureByPath.keys().next().value;
    if (oldest !== undefined) lastFailureByPath.delete(oldest);
  }
  lastFailureByPath.set(settingsPath, { stage, code, loggedAt: now });
  logger.warn('readUserArtifactOverride fallback', {
    operation: 'readUserArtifactOverride',
    stage,
    code,
    profile,
  });
}

function clearFailure(
  settingsPath: string,
  profile: 'default' | 'custom',
  logger: Pick<Logger, 'warn' | 'info'>,
): void {
  if (!lastFailureByPath.delete(settingsPath)) return;
  logger.info('readUserArtifactOverride recovered', {
    operation: 'readUserArtifactOverride',
    profile,
  });
}

export interface ReadUserArtifactDeps {
  logger?: Pick<Logger, 'warn' | 'info'>;
  now?: () => number;
}

export async function readUserArtifactOverride(
  configDir?: string,
  homeDir: string = os.homedir(),
  deps?: ReadUserArtifactDeps,
): Promise<string | undefined> {
  const trimmedConfigDir = configDir?.trim();
  const profile: 'default' | 'custom' = trimmedConfigDir ? 'custom' : 'default';
  const baseDir = trimmedConfigDir || path.join(homeDir, '.claude');
  const settingsPath = path.join(baseDir, 'settings.json');
  const logger = deps?.logger ?? defaultLogger;
  const now = deps?.now ?? Date.now;

  let raw: string;
  try {
    raw = await fs.promises.readFile(settingsPath, 'utf8');
  } catch (error) {
    if ((error as NodeJS.ErrnoException | null)?.code === 'ENOENT') {
      clearFailure(settingsPath, profile, logger);
      return undefined;
    }
    recordFailure(settingsPath, profile, 'read', controlledReadCode(error), logger, now());
    return undefined;
  }

  let parsed: unknown;
  try {
    const text = raw.startsWith('\uFEFF') ? raw.slice(1) : raw;
    parsed = JSON.parse(stripJsonc(text));
  } catch {
    recordFailure(settingsPath, profile, 'parse', 'PARSE_FAILED', logger, now());
    return undefined;
  }

  clearFailure(settingsPath, profile, logger);
  const settingsEnv = (parsed as { env?: Record<string, unknown> } | null)?.env;
  return normalize(settingsEnv?.CLAUDE_CODE_ARTIFACT);
}
