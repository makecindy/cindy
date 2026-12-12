import { mkdtemp, open, rm, type FileHandle } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import type { FireContext, Logger, Schedule } from '@cindy/maker-scheduler';
import type { PreRunHookInput, PreRunHookResult } from './pre-run-hook.js';

export const PRE_RUN_REPORT_FILE_ENV = 'CINDY_REPORT_FILE';
const MAX_REPORT_BYTES = 4096;
const MAX_DATE = 8_640_000_000_000_000;
const REPORT_FIELDS = new Set(['type', 'summary', 'url', 'actor', 'occurredAt', 'mergeCommit']);

export interface PreRunHookReport {
  type: string;
  summary: string;
  url?: string;
  actor?: string;
  occurredAt: number;
  mergeCommit?: string;
}

export type OnPreRunHookReport = (schedule: Schedule, ctx: FireContext, report: PreRunHookReport) => Promise<void>;

function optionalText(value: unknown, limit: number): value is string | undefined {
  return value === undefined || (typeof value === 'string' && value.trim().length > 0 && value.length <= limit);
}

function parseReport(buffer: Buffer): PreRunHookReport {
  const value: unknown = JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(buffer));
  if (!value || typeof value !== 'object' || Array.isArray(value) ||
      Object.keys(value).some((key) => !REPORT_FIELDS.has(key))) throw new Error('Invalid report object');
  const { type, summary, url, actor, occurredAt, mergeCommit } = value as Record<string, unknown>;
  if (typeof type !== 'string' || !/^[a-z][a-z0-9.-]{0,63}$/.test(type) ||
      !optionalText(summary, 400) || summary === undefined || !optionalText(url, 1000) ||
      !optionalText(actor, 100) || typeof occurredAt !== 'number' || !Number.isSafeInteger(occurredAt) ||
      occurredAt < 0 || occurredAt > MAX_DATE ||
      (mergeCommit !== undefined && (typeof mergeCommit !== 'string' || !/^[a-f0-9]{40}(?:[a-f0-9]{24})?$/i.test(mergeCommit)))) {
    throw new Error('Invalid report fields');
  }
  let link: string | undefined;
  if (url) {
    const parsed = new URL(url);
    if ((parsed.protocol !== 'https:' && parsed.protocol !== 'http:') || parsed.username || parsed.password) {
      throw new Error('Invalid report URL');
    }
    link = parsed.href;
  }
  return { type, summary, url: link, actor, occurredAt, mergeCommit };
}

export async function runPreRunHookWithReport(
  input: PreRunHookInput,
  execute: (input: PreRunHookInput) => Promise<PreRunHookResult>,
  logger: Logger,
  onReport?: (report: PreRunHookReport) => Promise<void>,
): Promise<PreRunHookResult> {
  const baseEnv = input.env ?? process.env;
  if ((!onReport || input.signal?.aborted) && !Object.hasOwn(baseEnv, PRE_RUN_REPORT_FILE_ENV)) return execute(input);
  const env = { ...baseEnv };
  delete env[PRE_RUN_REPORT_FILE_ENV];
  if (!onReport || input.signal?.aborted) return execute({ ...input, env });

  let directory: string | undefined;
  let file: FileHandle | undefined;
  let report: PreRunHookReport | undefined;
  let result: PreRunHookResult;
  try {
    try {
      directory = await mkdtemp(path.join(os.tmpdir(), 'cindy-hook-report-'));
      const filePath = path.join(directory, 'report.json');
      file = await open(filePath, 'wx+', 0o600);
      env[PRE_RUN_REPORT_FILE_ENV] = filePath;
    } catch {
      logger.warn?.('[pre-run hook] could not create report file');
    }

    result = await execute({ ...input, env });
    if (file && (result.status === 'passed' || result.status === 'skipped') && !input.signal?.aborted) {
      try {
        const buffer = Buffer.alloc(MAX_REPORT_BYTES + 1);
        const { bytesRead } = await file.read(buffer, 0, buffer.length, 0);
        if (bytesRead === 0) logger.debug?.('[pre-run hook] no report supplied');
        else if (bytesRead > MAX_REPORT_BYTES) logger.warn?.('[pre-run hook] ignored oversized report');
        else report = parseReport(buffer.subarray(0, bytesRead));
      } catch {
        logger.warn?.('[pre-run hook] ignored invalid report');
      }
    }
  } finally {
    try {
      await file?.close();
    } catch {
      logger.warn?.('[pre-run hook] could not close report file');
    }
    try {
      if (directory) await rm(directory, { recursive: true, force: true });
    } catch {
      logger.warn?.('[pre-run hook] could not remove report file');
    }
  }
  if (report && !input.signal?.aborted) {
    try {
      await onReport(report);
    } catch {
      logger.warn?.('[pre-run hook] could not relay report');
    }
  }
  return result;
}
