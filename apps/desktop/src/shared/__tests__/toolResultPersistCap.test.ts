import { describe, expect, it } from 'vitest';
import { extractToolResultDiagnostics } from '@cindy/maker-shared/tool-result-compaction';

import {
  TOOL_RESULT_PERSIST_CONTENT_LIMIT,
  TOOL_RESULT_PERSIST_TRUNCATION_SUFFIX,
  capImportedToolResultContent,
  capToolResultTextForPersist,
  compactToolCardResult,
} from '../toolResultPersistCap';

describe('capToolResultTextForPersist', () => {
  it('returns short text unchanged', () => {
    expect(capToolResultTextForPersist('hello')).toBe('hello');
    const exact = 'x'.repeat(TOOL_RESULT_PERSIST_CONTENT_LIMIT);
    expect(capToolResultTextForPersist(exact)).toBe(exact);
  });

  it('caps oversized text to the limit with a truncation suffix', () => {
    const big = 'a'.repeat(TOOL_RESULT_PERSIST_CONTENT_LIMIT + 1);
    const capped = capToolResultTextForPersist(big);
    expect(capped.length).toBeLessThanOrEqual(TOOL_RESULT_PERSIST_CONTENT_LIMIT);
    expect(capped.endsWith(TOOL_RESULT_PERSIST_TRUNCATION_SUFFIX)).toBe(true);
    expect(capped.startsWith('aaa')).toBe(true);
  });

  it('preserves the exact UTF-16 prefix of large tool output', () => {
    const prefix = '日志😀\u0000\ud800终'.repeat(1500);
    const limit = TOOL_RESULT_PERSIST_CONTENT_LIMIT;
    const cut = limit - TOOL_RESULT_PERSIST_TRUNCATION_SUFFIX.length;
    const text = prefix + 'x'.repeat(512 * 1024);
    expect(capToolResultTextForPersist(text)).toBe(prefix.slice(0, cut) + TOOL_RESULT_PERSIST_TRUNCATION_SUFFIX);
  });

  it('keeps fixed browser diagnostics through the persistence cap and drops unknown redacted fields', () => {
    const text = JSON.stringify({
      type: 'tool_result_redacted', isError: true, ok: false, errorCode: 'BROWSER_RUNTIME_ACTION_FAILED',
      browserError: 'CHROME_OPERATION_FAILED', browserCause: 'FRAME_NOT_READY',
      message: 'x'.repeat(9000), browserReason: 'PRIVATE', path: 'PRIVATE',
    });
    const capped = capToolResultTextForPersist(text);
    expect(capped).not.toContain('PRIVATE');
    expect(extractToolResultDiagnostics(capped)).toEqual({
      isError: true, ok: false, errorCode: 'BROWSER_RUNTIME_ACTION_FAILED',
      browserError: 'CHROME_OPERATION_FAILED', browserCause: 'FRAME_NOT_READY',
    });
  });

  it('retains only bounded diagnostic fields before truncation', () => {
    const text = JSON.stringify({ body: 'x'.repeat(9000), ok: false, errorCode: 'STALE_SNAPSHOT', message: 'PRIVATE' });
    const capped = capToolResultTextForPersist(text);
    expect(capped.length).toBeLessThanOrEqual(TOOL_RESULT_PERSIST_CONTENT_LIMIT);
    expect(capped).not.toContain('PRIVATE');
    expect(extractToolResultDiagnostics(capped)).toEqual({ ok: false, errorCode: 'STALE_SNAPSHOT' });
    expect(capToolResultTextForPersist(capped)).toBe(capped);
    expect(extractToolResultDiagnostics(capToolResultTextForPersist(text, 100))).toBeUndefined();
  });

  it('is idempotent', () => {
    const big = 'b'.repeat(TOOL_RESULT_PERSIST_CONTENT_LIMIT * 3);
    const once = capToolResultTextForPersist(big);
    expect(capToolResultTextForPersist(once)).toBe(once);
  });

  it('does not split a surrogate pair at the cut point', () => {
    const budget = TOOL_RESULT_PERSIST_CONTENT_LIMIT - TOOL_RESULT_PERSIST_TRUNCATION_SUFFIX.length;
    const text = `${'x'.repeat(budget - 1)}😀${'y'.repeat(2 * TOOL_RESULT_PERSIST_CONTENT_LIMIT)}`;
    const capped = capToolResultTextForPersist(text);
    const kept = capped.slice(0, capped.length - TOOL_RESULT_PERSIST_TRUNCATION_SUFFIX.length);
    const lastCode = kept.charCodeAt(kept.length - 1);
    expect(lastCode >= 0xd800 && lastCode <= 0xdbff).toBe(false);
    expect(kept).toBe('x'.repeat(budget - 1));
  });

  it('respects a custom limit', () => {
    const capped = capToolResultTextForPersist('c'.repeat(300), 100);
    expect(capped.length).toBeLessThanOrEqual(100);
    expect(capped.endsWith(TOOL_RESULT_PERSIST_TRUNCATION_SUFFIX)).toBe(true);
  });

  it('preserves card, turn-end, control flags, and media references as valid bounded JSON when the body is oversized', () => {
    const blob = `cindy-media://blobs/${'a'.repeat(64)}.png`;
    const input = JSON.stringify({
      ok: true,
      result: { bodyHtml: '你好\\"😀'.repeat(4000), _xdt_render_image: false },
      xdt_card_id: 'draft-card',
      xdt_anchor_card_id: 'original-card',
      xdt_card_turn_end: true,
      xdt_images_in_card: true,
      xdt_media_produced: [blob],
      afterSnapshot: { ok: false, errorCode: 'ACT_INVALID_REQUEST', message: 'PRIVATE' },
    });
    const stored = capToolResultTextForPersist(input);
    expect(JSON.parse(stored)).toMatchObject({
      ok: true,
      xdt_card_id: 'draft-card',
      xdt_anchor_card_id: 'original-card',
      xdt_card_turn_end: true,
      xdt_images_in_card: true,
      _xdt_render_image: false,
      xdt_media_produced: [blob],
    });
    expect(stored).not.toContain('PRIVATE');
    expect(extractToolResultDiagnostics(stored)).toEqual({ ok: true, afterSnapshotOk: false, afterSnapshotErrorCode: 'ACT_INVALID_REQUEST' });
    expect(new TextEncoder().encode(stored).length).toBeLessThanOrEqual(8192);
    expect(capToolResultTextForPersist(stored)).toBe(stored);

    const mediaOnly = JSON.stringify({
      ok: true,
      result: { detail: 'x'.repeat(12000), xdt_media_produced: [blob] },
    });
    const storedMedia = capToolResultTextForPersist(mediaOnly);
    expect(JSON.parse(storedMedia)).toMatchObject({ ok: true, truncated: true, xdt_media_produced: [blob] });
    expect(extractToolResultDiagnostics(storedMedia)).toEqual({ ok: true });
    expect(new TextEncoder().encode(storedMedia).length).toBeLessThanOrEqual(8192);
  });

  it('does not promote nested inline image or video links when persisting a large result', () => {
    const image = 'xdt-image://inline.png';
    const video = 'xdt-video://inline.mp4';
    const result = { xdt_media_inline: true, xdt_image_url: image, xdt_video_url: video, body: 'x'.repeat(9000) };
    const stored = JSON.parse(capToolResultTextForPersist(JSON.stringify({
      ok: true, result, xdt_media_produced: [image, video], xdt_card_id: 'read-card',
    })));
    expect(stored).toMatchObject({ truncated: true, xdt_media_produced: [image, video], xdt_card_id: 'read-card' });
    expect(stored).not.toHaveProperty('xdt_image_url');
    expect(stored).not.toHaveProperty('xdt_video_url');
  });

  it('keeps a complete media action object within the persistence budget', () => {
    const actions = { provider: 'mivo', jobId: 'image-job', buttons: [{ customId: 'upscale', label: 'Upscale' }] };
    const input = JSON.stringify({ ok: true, result: { _xdt_actions: actions, body: 'x'.repeat(9000) } });
    expect(JSON.parse(capToolResultTextForPersist(input))).toMatchObject({ ok: true, truncated: true, _xdt_actions: actions });
    const oversized = JSON.stringify({
      xdt_card_id: 'image-card',
      _xdt_actions: { ...actions, buttons: [{ customId: 'upscale', label: '图'.repeat(9000) }] },
    });
    const stored = capToolResultTextForPersist(oversized);
    expect(JSON.parse(stored)).toMatchObject({ xdt_card_id: 'image-card', truncated: true });
    expect(JSON.parse(stored)).not.toHaveProperty('_xdt_actions');
    expect(new TextEncoder().encode(stored).length).toBeLessThanOrEqual(8192);
  });
});

describe('capImportedToolResultContent', () => {
  it('caps string tool_result and leaves other roles alone', () => {
    const huge = 'z'.repeat(TOOL_RESULT_PERSIST_CONTENT_LIMIT * 2);
    const capped = capImportedToolResultContent('tool_result', huge);
    expect(typeof capped).toBe('string');
    expect((capped as string).length).toBeLessThanOrEqual(TOOL_RESULT_PERSIST_CONTENT_LIMIT);
    expect(capImportedToolResultContent('assistant', huge)).toBe(huge);
    expect(capImportedToolResultContent('tool_result', { text: huge })).toEqual({ text: huge });
  });

  it('refuses lossless projection when process media or file links would be dropped', () => {
    const withProcessMedia = JSON.stringify({
      ok: true,
      xdt_card_id: 'card-1',
      cindy_process_media: [{ kind: 'image', url: 'cindy-media://blobs/' + 'a'.repeat(64) + '.png' }],
      body: 'x'.repeat(10_000),
    });
    const withFileLink = JSON.stringify({
      ok: true,
      xdt_card_id: 'card-2',
      text: `xdt-file:///tmp/deliverable.pdf ${'x'.repeat(10_000)}`,
    });
    expect(compactToolCardResult(withProcessMedia, TOOL_RESULT_PERSIST_CONTENT_LIMIT, undefined, true)).toBeNull();
    expect(compactToolCardResult(withFileLink, TOOL_RESULT_PERSIST_CONTENT_LIMIT, undefined, true)).toBeNull();
  });

  it('does not re-compact an already truncated presentation payload with multi-byte preview text', () => {
    const input = JSON.stringify({
      ok: true,
      xdt_image_urls: ['cindy-media://blobs/' + 'a'.repeat(64) + '.png'],
      output: '图'.repeat(3000),
    });
    const first = compactToolCardResult(input, TOOL_RESULT_PERSIST_CONTENT_LIMIT, { ok: true }, true);
    expect(first).not.toBeNull();
    expect(compactToolCardResult(first!, TOOL_RESULT_PERSIST_CONTENT_LIMIT, { ok: true }, true)).toBeNull();
  });
});
