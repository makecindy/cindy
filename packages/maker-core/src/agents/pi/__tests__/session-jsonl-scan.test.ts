import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';

import { scanPiSessionJsonl } from '../session-jsonl-scan.js';

const dirs: string[] = [];

afterEach(async () => {
  await Promise.all(dirs.splice(0).map((dir) => rm(dir, { recursive: true, force: true })));
});

async function rawSessionFile(content: string): Promise<string> {
  const dir = await mkdtemp(path.join(os.tmpdir(), 'pi-session-scan-'));
  dirs.push(dir);
  const file = path.join(dir, 'session.jsonl');
  await writeFile(file, content);
  return file;
}

async function sessionFile(lines: string[]): Promise<string> {
  return rawSessionFile(`${lines.join('\n')}\n`);
}

describe('scanPiSessionJsonl', () => {
  it('collects user entry ids and the last plan-mode flag without loading image payloads', async () => {
    const hugeImage = `{"type":"message","id":"img1","parentId":"root","message":{"role":"user","content":[{"type":"image","data":"${'A'.repeat(8000)}"}]}}`;
    const file = await sessionFile([
      '{"type":"session","version":3,"id":"s1"}',
      '{"type":"message","id":"u1","parentId":null,"message":{"role":"user","content":[{"type":"text","text":"hi"}]}}',
      hugeImage,
      '{"type":"custom","id":"p1","customType":"plan-mode","data":{"enabled":true}}',
      '{"type":"message","id":"a1","parentId":"u1","message":{"role":"assistant","content":[{"type":"text","text":"ok"}]}}',
      '{"type":"custom","id":"p2","customType":"plan-mode","data":{"enabled":false}}',
    ]);

    const scan = await scanPiSessionJsonl(file);
    expect(scan).not.toBeNull();
    expect([...scan!.userEntryIds].sort()).toEqual(['img1', 'u1']);
    expect(scan!.lastPlanModeEnabled).toBe(false);
    expect(scan!.activeBranchUserEntryIds).toBeNull();
  });

  it('reconstructs active-branch user entry ids while excluding abandoned retry branches and preserving image-only turns', async () => {
    const hugeImage = `{"type":"message","id":"u3-img","parentId":"a2","message":{"role":"user","content":[{"type":"image","data":"${'B'.repeat(8000)}"}]}}`;
    const file = await sessionFile([
      '{"type":"session","version":3,"id":"s1"}',
      '{"type":"message","id":"u1","parentId":null,"message":{"role":"user","content":"one"}}',
      '{"type":"message","id":"a1","parentId":"u1","message":{"role":"assistant","content":[{"type":"text","text":"r1"}]}}',
      '{"type":"message","id":"u2","parentId":"a1","message":{"role":"user","content":"two"}}',
      '{"type":"message","id":"a2","parentId":"u2","message":{"role":"assistant","content":[{"type":"text","text":"r2"}]}}',
      '{"type":"message","id":"u3-failed","parentId":"a2","message":{"role":"user","content":"three"}}',
      '{"type":"message","id":"a3-failed","parentId":"u3-failed","message":{"role":"assistant","stopReason":"error","content":[]}}',
      hugeImage,
      '{"type":"message","id":"a3-ok","parentId":"u3-img","message":{"role":"assistant","content":[{"type":"text","text":"r3"}]}}',
    ]);

    const scan = await scanPiSessionJsonl(file);
    expect(scan?.activeBranchUserEntryIds).toEqual(['u1', 'u2', 'u3-img']);
  });

  it('returns null when the session file is missing', async () => {
    await expect(scanPiSessionJsonl(path.join(os.tmpdir(), 'missing-pi-session.jsonl'))).resolves.toBeNull();
  });

  it.each([
    { label: 'no nested ids', data: { blob: 'X'.repeat(70_000) } },
    { label: 'nested id and parentId', data: { id: 'nested-id', parentId: 'nested-parent', blob: 'X'.repeat(70_000) } },
    { label: 'nested id and null parentId', data: { id: 'nested-id', parentId: null, blob: 'X'.repeat(70_000) } },
  ])('reads trailing id/parentId for 70 KB custom entries ($label)', async ({ data }) => {
    const customEntry = JSON.stringify({
      type: 'custom',
      customType: 'cindy-large-state',
      data,
      id: 'c1',
      parentId: 'a0',
      timestamp: '2026-12-30T00:00:02.000Z',
    });
    const file = await sessionFile([
      '{"type":"session","version":3,"id":"s1"}',
      '{"type":"message","id":"u0","parentId":null,"timestamp":"2026-12-30T00:00:00.000Z","message":{"role":"user","content":"zero"}}',
      '{"type":"message","id":"a0","parentId":"u0","timestamp":"2026-12-30T00:00:01.000Z","message":{"role":"assistant","content":[]}}',
      customEntry,
      '{"type":"message","id":"u1","parentId":"c1","timestamp":"2026-12-30T00:00:03.000Z","message":{"role":"user","content":"one"}}',
      '{"type":"message","id":"a1","parentId":"u1","timestamp":"2026-12-30T00:00:04.000Z","message":{"role":"assistant","content":[]}}',
      '{"type":"message","id":"u2","parentId":"a1","timestamp":"2026-12-30T00:00:05.000Z","message":{"role":"user","content":"two"}}',
    ]);

    const scan = await scanPiSessionJsonl(file);
    expect(scan?.activeBranchUserEntryIds).toEqual(['u0', 'u1', 'u2']);
    expect([...scan!.userEntryIds].sort()).toEqual(['u0', 'u1', 'u2']);
  });

  it.each([
    { label: 'no nested ids', details: { blob: 'Y'.repeat(70_000) } },
    { label: 'nested id and parentId', details: { id: 'nested-id', parentId: 'nested-parent', blob: 'Y'.repeat(70_000) } },
    { label: 'nested id and null parentId', details: { id: 'nested-id', parentId: null, blob: 'Y'.repeat(70_000) } },
  ])('reads trailing id/parentId for 70 KB custom_message entries ($label)', async ({ details }) => {
    const customMessage = JSON.stringify({
      type: 'custom_message',
      customType: 'cindy-large-note',
      content: 'note',
      display: true,
      details,
      id: 'cm1',
      parentId: 'a0',
      timestamp: '2026-12-30T00:00:02.000Z',
    });
    const file = await sessionFile([
      '{"type":"session","version":3,"id":"s1"}',
      '{"type":"message","id":"u0","parentId":null,"timestamp":"2026-12-30T00:00:00.000Z","message":{"role":"user","content":"zero"}}',
      '{"type":"message","id":"a0","parentId":"u0","timestamp":"2026-12-30T00:00:01.000Z","message":{"role":"assistant","content":[]}}',
      customMessage,
      '{"type":"message","id":"u1","parentId":"cm1","timestamp":"2026-12-30T00:00:03.000Z","message":{"role":"user","content":"one"}}',
      '{"type":"message","id":"a1","parentId":"u1","timestamp":"2026-12-30T00:00:04.000Z","message":{"role":"assistant","content":[]}}',
      '{"type":"message","id":"u2","parentId":"a1","timestamp":"2026-12-30T00:00:05.000Z","message":{"role":"user","content":"two"}}',
    ]);

    const scan = await scanPiSessionJsonl(file);
    expect(scan?.activeBranchUserEntryIds).toEqual(['u0', 'u1', 'u2']);
    expect([...scan!.userEntryIds].sort()).toEqual(['u0', 'u1', 'u2']);
  });

  it('reads trailing id/parentId for custom entries over 4096 chars crossing a 64 KB chunk boundary', async () => {
    const padAssistant = JSON.stringify({
      type: 'message',
      id: 'a0',
      parentId: 'u0',
      timestamp: '2026-12-30T00:00:01.000Z',
      message: { role: 'assistant', content: [{ type: 'text', text: 'P'.repeat(61_000) }] },
    });
    const boundaryCustom = JSON.stringify({
      type: 'custom',
      customType: 'cindy-boundary-state',
      data: { id: 'nested-boundary', parentId: 'nested-parent', blob: 'Z'.repeat(8_000) },
      id: 'c-boundary',
      parentId: 'a0',
      timestamp: '2026-12-30T00:00:02.000Z',
    });
    const file = await sessionFile([
      '{"type":"session","version":3,"id":"s1"}',
      '{"type":"message","id":"u0","parentId":null,"timestamp":"2026-12-30T00:00:00.000Z","message":{"role":"user","content":"zero"}}',
      padAssistant,
      boundaryCustom,
      '{"type":"custom","customType":"plan-mode","data":{"enabled":true},"id":"p1","parentId":"c-boundary","timestamp":"2026-12-30T00:00:02.500Z"}',
      '{"type":"message","id":"u1","parentId":"p1","timestamp":"2026-12-30T00:00:03.000Z","message":{"role":"user","content":"one"}}',
      '{"type":"message","id":"a1","parentId":"u1","timestamp":"2026-12-30T00:00:04.000Z","message":{"role":"assistant","content":[]}}',
      '{"type":"message","id":"u2","parentId":"a1","timestamp":"2026-12-30T00:00:05.000Z","message":{"role":"user","content":"two"}}',
    ]);

    const scan = await scanPiSessionJsonl(file);
    expect(scan?.activeBranchUserEntryIds).toEqual(['u0', 'u1', 'u2']);
    expect(scan?.lastPlanModeEnabled).toBe(true);
  });

  it('handles 70 KB user messages and 70 KB toolResult messages along the active branch', async () => {
    const longUser = JSON.stringify({
      type: 'message',
      id: 'u1-long',
      parentId: 'a0',
      timestamp: '2026-12-30T00:00:02.000Z',
      message: { role: 'user', content: [{ type: 'image', data: 'I'.repeat(70_000) }] },
    });
    const longToolResult = JSON.stringify({
      type: 'message',
      id: 'tr1-long',
      parentId: 'u1-long',
      timestamp: '2026-12-30T00:00:03.000Z',
      message: {
        role: 'toolResult',
        toolCallId: 'call-1',
        toolName: 'read',
        content: [{ type: 'text', text: 'T'.repeat(70_000) }],
      },
    });
    const file = await sessionFile([
      '{"type":"session","version":3,"id":"s1"}',
      '{"type":"message","id":"u0","parentId":null,"timestamp":"2026-12-30T00:00:00.000Z","message":{"role":"user","content":"zero"}}',
      '{"type":"message","id":"a0","parentId":"u0","timestamp":"2026-12-30T00:00:01.000Z","message":{"role":"assistant","content":[]}}',
      longUser,
      longToolResult,
      '{"type":"message","id":"a1","parentId":"tr1-long","timestamp":"2026-12-30T00:00:04.000Z","message":{"role":"assistant","content":[]}}',
      '{"type":"message","id":"u2","parentId":"a1","timestamp":"2026-12-30T00:00:05.000Z","message":{"role":"user","content":"two"}}',
    ]);

    const scan = await scanPiSessionJsonl(file);
    expect(scan?.activeBranchUserEntryIds).toEqual(['u0', 'u1-long', 'u2']);
    expect([...scan!.userEntryIds].sort()).toEqual(['u0', 'u1-long', 'u2']);
  });

  it('returns null for activeBranchUserEntryIds when a parent entry id is missing or custom tail metadata is missing', async () => {
    const brokenParentFile = await sessionFile([
      '{"type":"session","version":3,"id":"s1"}',
      '{"type":"message","id":"u0","parentId":null,"timestamp":"2026-12-30T00:00:00.000Z","message":{"role":"user","content":"zero"}}',
      '{"type":"message","id":"a0","parentId":"u0","timestamp":"2026-12-30T00:00:01.000Z","message":{"role":"assistant","content":[]}}',
      '{"type":"message","id":"u1","parentId":"missing-parent","timestamp":"2026-12-30T00:00:02.000Z","message":{"role":"user","content":"one"}}',
    ]);
    const brokenScan = await scanPiSessionJsonl(brokenParentFile);
    expect(brokenScan?.activeBranchUserEntryIds).toBeNull();
    expect([...brokenScan!.userEntryIds].sort()).toEqual(['u0', 'u1']);

    const unreliableCustom = JSON.stringify({
      type: 'custom',
      customType: 'cindy-broken-tail',
      data: { id: 'nested-only', parentId: 'a0', blob: 'Q'.repeat(70_000) },
    });
    const unreliableFile = await sessionFile([
      '{"type":"session","version":3,"id":"s1"}',
      '{"type":"message","id":"u0","parentId":null,"timestamp":"2026-12-30T00:00:00.000Z","message":{"role":"user","content":"zero"}}',
      '{"type":"message","id":"a0","parentId":"u0","timestamp":"2026-12-30T00:00:01.000Z","message":{"role":"assistant","content":[]}}',
      unreliableCustom,
      '{"type":"message","id":"u1","parentId":"nested-only","timestamp":"2026-12-30T00:00:02.000Z","message":{"role":"user","content":"one"}}',
    ]);
    const unreliableScan = await scanPiSessionJsonl(unreliableFile);
    expect(unreliableScan?.activeBranchUserEntryIds).toBeNull();
  });

  it.each([
    { label: 'short', content: 'half', expected: ['u1', 'u2'] },
    { label: '~5,000 chars', content: 'M'.repeat(5_000), expected: ['u1', 'u2'] },
    { label: '~70,000 chars', content: 'L'.repeat(70_000), expected: null },
  ])('handles a torn trailing user record ($label)', async ({ content, expected }) => {
    const baseLines = [
      '{"type":"session","version":3,"id":"s1"}',
      '{"type":"message","id":"u1","parentId":null,"timestamp":"2026-12-30T00:00:00.000Z","message":{"role":"user","content":"one"}}',
      '{"type":"message","id":"a1","parentId":"u1","timestamp":"2026-12-30T00:00:01.000Z","message":{"role":"assistant","content":[]}}',
      '{"type":"message","id":"u2","parentId":"a1","timestamp":"2026-12-30T00:00:02.000Z","message":{"role":"user","content":"two"}}',
      '{"type":"message","id":"a2","parentId":"u2","timestamp":"2026-12-30T00:00:03.000Z","message":{"role":"assistant","content":[]}}',
    ];
    const torn = `{"type":"message","id":"u3","parentId":"a2","timestamp":"2026-12-30T00:00:04.000Z","message":{"role":"user","content":"${content}`;
    const scan = await scanPiSessionJsonl(await rawSessionFile(`${[...baseLines, torn].join('\n')}`));
    expect(scan?.activeBranchUserEntryIds).toEqual(expected);
  });

  it('handles torn trailing custom records without miscounting or falsely linking', async () => {
    const baseLines = [
      '{"type":"session","version":3,"id":"s1"}',
      '{"type":"message","id":"u1","parentId":null,"timestamp":"2026-12-30T00:00:00.000Z","message":{"role":"user","content":"one"}}',
      '{"type":"message","id":"a1","parentId":"u1","timestamp":"2026-12-30T00:00:01.000Z","message":{"role":"assistant","content":[]}}',
      '{"type":"message","id":"u2","parentId":"a1","timestamp":"2026-12-30T00:00:02.000Z","message":{"role":"user","content":"two"}}',
      '{"type":"message","id":"a2","parentId":"u2","timestamp":"2026-12-30T00:00:03.000Z","message":{"role":"assistant","content":[]}}',
    ];
    const tornCustomShort = '{"type":"custom","customType":"cindy-state","data":{"blob":"half';
    const tornCustomLong = `{"type":"custom","customType":"cindy-state","data":{"id":"nested","parentId":"a2","blob":"${'C'.repeat(70_000)}`;

    const shortCustomScan = await scanPiSessionJsonl(await rawSessionFile(`${[...baseLines, tornCustomShort].join('\n')}`));
    expect(shortCustomScan?.activeBranchUserEntryIds).toEqual(['u1', 'u2']);

    const longCustomScan = await scanPiSessionJsonl(await rawSessionFile(`${[...baseLines, tornCustomLong].join('\n')}`));
    expect(longCustomScan?.activeBranchUserEntryIds).toBeNull();
  });

  it('skips a torn record followed by a newline and a valid subsequent record', async () => {
    const file = await sessionFile([
      '{"type":"session","version":3,"id":"s1"}',
      '{"type":"message","id":"u1","parentId":null,"timestamp":"2026-12-30T00:00:00.000Z","message":{"role":"user","content":"one"}}',
      '{"type":"message","id":"a1","parentId":"u1","timestamp":"2026-12-30T00:00:01.000Z","message":{"role":"assistant","content":[]}}',
      '{"type":"message","id":"u2","parentId":"a1","timestamp":"2026-12-30T00:00:02.000Z","message":{"role":"user","content":"two"}}',
      '{"type":"message","id":"a2","parentId":"u2","timestamp":"2026-12-30T00:00:03.000Z","message":{"role":"assistant","content":[]}}',
      '{"type":"custom","customType":"cindy-state","data":{"blob":"broken',
      '{"type":"message","id":"u3-torn","parentId":"a2","timestamp":"2026-12-30T00:00:04.000Z","message":{"role":"user","content":"half',
      '   ',
      '{"type":"message","id":"u4","parentId":"a2","timestamp":"2026-12-30T00:00:05.000Z","message":{"role":"user","content":"four"}}',
    ]);

    const scan = await scanPiSessionJsonl(file);
    expect(scan?.activeBranchUserEntryIds).toEqual(['u1', 'u2', 'u4']);
  });

  it('counts valid long user messages at EOF without a trailing newline', async () => {
    const baseLines = [
      '{"type":"session","version":3,"id":"s1"}',
      '{"type":"message","id":"u1","parentId":null,"timestamp":"2026-12-30T00:00:00.000Z","message":{"role":"user","content":"one"}}',
      '{"type":"message","id":"a1","parentId":"u1","timestamp":"2026-12-30T00:00:01.000Z","message":{"role":"assistant","content":[]}}',
      '{"type":"message","id":"u2","parentId":"a1","timestamp":"2026-12-30T00:00:02.000Z","message":{"role":"user","content":"two"}}',
      '{"type":"message","id":"a2","parentId":"u2","timestamp":"2026-12-30T00:00:03.000Z","message":{"role":"assistant","content":[]}}',
    ];
    const validMedium = JSON.stringify({
      type: 'message',
      id: 'u3-medium',
      parentId: 'a2',
      timestamp: '2026-12-30T00:00:04.000Z',
      message: { role: 'user', content: 'V'.repeat(5_000) },
    });
    const validLong = JSON.stringify({
      type: 'message',
      id: 'u3-long',
      parentId: 'a2',
      timestamp: '2026-12-30T00:00:04.000Z',
      message: { role: 'user', content: 'W'.repeat(70_000) },
    });

    const mediumScan = await scanPiSessionJsonl(await rawSessionFile(`${[...baseLines, validMedium].join('\n')}`));
    expect(mediumScan?.activeBranchUserEntryIds).toEqual(['u1', 'u2', 'u3-medium']);
    expect(mediumScan?.userEntryIds.has('u3-medium')).toBe(true);

    const longScan = await scanPiSessionJsonl(await rawSessionFile(`${[...baseLines, validLong].join('\n')}`));
    expect(longScan?.activeBranchUserEntryIds).toEqual(['u1', 'u2', 'u3-long']);
    expect(longScan?.userEntryIds.has('u3-long')).toBe(true);
  });
});
