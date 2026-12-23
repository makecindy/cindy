import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import {
  consumeLatchedStartupInterruptedResumeMarkerForRenderer,
  consumeStartupInterruptedResumeMarker,
  latchStartupInterruptedResumeMarker,
  requestStartupInterruptedResumeMarker,
  resetStartupInterruptedResumeMarkerLatchForTests,
} from '../startupInterruptedResume';

const roots: string[] = [];
afterEach(() => {
  resetStartupInterruptedResumeMarkerLatchForTests();
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
});

describe('startup interrupted-task resume marker', () => {
  it('writes an update request that is consumed once', () => {
    const root = mkdtempSync(path.join(os.tmpdir(), 'cindy-startup-resume-'));
    roots.push(root);

    const cancel = requestStartupInterruptedResumeMarker(root);
    expect(cancel).toBeTypeOf('function');
    expect(readFileSync(path.join(root, 'resume-interrupted-tasks-on-startup.json'), 'utf8'))
      .toContain('application-update');
    expect(consumeStartupInterruptedResumeMarker(root)).toBe(true);
    expect(consumeStartupInterruptedResumeMarker(root)).toBe(false);
  });

  it('cancels its own marker on aborted relaunch without removing a newer request', () => {
    const root = mkdtempSync(path.join(os.tmpdir(), 'cindy-startup-resume-'));
    roots.push(root);

    const cancelFirst = requestStartupInterruptedResumeMarker(root);
    cancelFirst?.();
    expect(consumeStartupInterruptedResumeMarker(root)).toBe(false);

    const cancelStale = requestStartupInterruptedResumeMarker(root);
    const cancelFresh = requestStartupInterruptedResumeMarker(root);
    cancelStale?.();
    expect(consumeStartupInterruptedResumeMarker(root)).toBe(true);
    cancelFresh?.();
    expect(consumeStartupInterruptedResumeMarker(root)).toBe(false);
  });

  it('returns undefined when the marker cannot be written', () => {
    const root = mkdtempSync(path.join(os.tmpdir(), 'cindy-startup-resume-'));
    roots.push(root);
    const blockedPath = path.join(root, 'not-a-dir');
    writeFileSync(blockedPath, 'file');

    expect(requestStartupInterruptedResumeMarker(blockedPath)).toBeUndefined();
    expect(consumeStartupInterruptedResumeMarker(blockedPath)).toBe(false);
  });

  it('keeps a missing marker a no-op', () => {
    const root = mkdtempSync(path.join(os.tmpdir(), 'cindy-startup-resume-'));
    roots.push(root);
    expect(consumeStartupInterruptedResumeMarker(root)).toBe(false);
  });

  it('latches the update marker once for main callers while allowing one renderer consume', () => {
    const root = mkdtempSync(path.join(os.tmpdir(), 'cindy-startup-resume-'));
    roots.push(root);

    requestStartupInterruptedResumeMarker(root);
    expect(latchStartupInterruptedResumeMarker(root)).toBe(true);
    expect(latchStartupInterruptedResumeMarker(root)).toBe(true);
    expect(consumeStartupInterruptedResumeMarker(root)).toBe(false);
    expect(consumeLatchedStartupInterruptedResumeMarkerForRenderer(root)).toBe(true);
    expect(consumeLatchedStartupInterruptedResumeMarkerForRenderer(root)).toBe(false);
    expect(latchStartupInterruptedResumeMarker(root)).toBe(true);
  });
});
