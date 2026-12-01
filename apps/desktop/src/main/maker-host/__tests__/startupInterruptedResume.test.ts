import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import {
  consumeStartupInterruptedResumeMarker,
  requestStartupInterruptedResumeMarker,
} from '../startupInterruptedResume';

const roots: string[] = [];
afterEach(() => {
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
});

describe('startup interrupted-task resume marker', () => {
  it('writes an update request that is consumed once', () => {
    const root = mkdtempSync(path.join(os.tmpdir(), 'cindy-startup-resume-'));
    roots.push(root);

    expect(requestStartupInterruptedResumeMarker(root)).toBe(true);
    expect(readFileSync(path.join(root, 'resume-interrupted-tasks-on-startup.json'), 'utf8'))
      .toContain('application-update');
    expect(consumeStartupInterruptedResumeMarker(root)).toBe(true);
    expect(consumeStartupInterruptedResumeMarker(root)).toBe(false);
  });

  it('keeps a missing marker a no-op', () => {
    const root = mkdtempSync(path.join(os.tmpdir(), 'cindy-startup-resume-'));
    roots.push(root);
    expect(consumeStartupInterruptedResumeMarker(root)).toBe(false);
  });
});
