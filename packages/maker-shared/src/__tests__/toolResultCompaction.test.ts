import { describe, expect, it } from 'vitest';

import {
  COMPUTER_TOOL_ERROR_CODES,
  extractToolResultDiagnostics,
  formatToolResultCompactionBytes,
  parseToolResultCompactionMarker,
} from '../toolResultCompaction.js';

describe('tool result compaction marker', () => {
  const marker = {
    type: 'tool_result_compacted',
    version: 1,
    originalBytes: 128 * 1024,
    compactedAt: 500,
  } as const;

  it('parses persisted strings and mapped message objects', () => {
    expect(parseToolResultCompactionMarker(JSON.stringify(marker))).toEqual(marker);
    expect(parseToolResultCompactionMarker(marker)).toEqual(marker);
  });

  it('rejects malformed or unsupported values', () => {
    expect(parseToolResultCompactionMarker('{')).toBeNull();
    expect(parseToolResultCompactionMarker({ ...marker, version: 2 })).toBeNull();
    expect(parseToolResultCompactionMarker({ ...marker, originalBytes: -1 })).toBeNull();
    expect(parseToolResultCompactionMarker('ordinary tool output')).toBeNull();
  });

  it('formats the retained original byte count consistently across clients', () => {
    expect(formatToolResultCompactionBytes(128 * 1024)).toBe('128 KB');
    expect(formatToolResultCompactionBytes(3.4 * 1024 * 1024)).toBe('3.4 MB');
  });

  it('字节数取整后跨过档位时升档,不留 "1024 KB" / "1024.0 MB"', () => {
    expect(formatToolResultCompactionBytes(1023.6)).toBe('1.0 KB');
    expect(formatToolResultCompactionBytes(1024 * 1024 - 1)).toBe('1.0 MB');
    expect(formatToolResultCompactionBytes(1023)).toBe('1023 B');
    expect(formatToolResultCompactionBytes(1024 * 1023)).toBe('1023 KB');
    expect(formatToolResultCompactionBytes(12.4 * 1024 * 1024)).toBe('12.4 MB');
    expect(formatToolResultCompactionBytes(10.5 * 1024 * 1024)).toBe('10.5 MB');
    expect(formatToolResultCompactionBytes(50.49 * 1024 * 1024)).toBe('50.5 MB');
    expect(formatToolResultCompactionBytes(1024 * 1024 * 1023.6)).toBe('1023.6 MB');
  });
});


describe('tool result diagnostics', () => {
  it('keeps every declared computer error code in the self-contained sanitizer', () => {
    for (const errorCode of COMPUTER_TOOL_ERROR_CODES) {
      expect(extractToolResultDiagnostics({ ok: false, errorCode })?.errorCode).toBe(errorCode);
    }
  });

  it('sanitizes diagnostics without module-level references (it is serialized with toString())', async () => {
    const { sanitizeToolResultDiagnostics } = await import('../toolResultCompaction.js');
    const standalone = new Function(`return (${sanitizeToolResultDiagnostics.toString()})`)() as typeof sanitizeToolResultDiagnostics;
    expect(standalone({ errorCode: 'STALE_SNAPSHOT' })?.errorCode).toBe('STALE_SNAPSHOT');
  });

  it('preserves an automation closure receipt through archive compaction', () => {
    const previousFailure = { errorCode: 'TASK_ACTION_AUTHORIZATION_EXPIRED', firedAt: 100, laterRunSucceeded: true };
    const diagnostics = extractToolResultDiagnostics({ content: [{ type: 'text', text: JSON.stringify({
      ok: true, data: { deleted: 'private-id', previousFailure: { ...previousFailure, prompt: 'private text' } },
    }) }] });
    expect(diagnostics).toEqual({ ok: true, previousFailure });
    expect(parseToolResultCompactionMarker({ type: 'tool_result_compacted', version: 1,
      compactedAt: 200, originalBytes: 1000, diagnostics })?.diagnostics).toEqual(diagnostics);
  });

  it('keeps verification and observation separate from an unknown action', () => {
    expect(extractToolResultDiagnostics(JSON.stringify({
      tool: 'click', ok: false, outcome: { status: 'unknown' },
      data: { outcome_unknown: true, effect: 'unverifiable', status: 'unsatisfied', delivery: { mode: 'background' } },
      observation: { ok: true, screenshot: 'PRIVATE' },
    }))).toEqual({ ok: false, outcome: 'unknown', outcomeUnknown: true, effect: 'unverifiable',
      verificationStatus: 'unsatisfied', deliveryMode: 'background', observationOk: true });
  });

  it.each(['satisfied', 'unsatisfied', 'unknown', 'PRIVATE_STATUS'])(
    'retains only an explicit allowlisted postcheck status: %s', status => {
      const diagnostics = extractToolResultDiagnostics({
        ok: true, tool: 'type_text', data: { effect: 'unverifiable' },
        outcome: { status: 'unknown' },
        postcheck: { ok: true, tool: 'verify_state', data: { status, message: 'PRIVATE' } },
      });
      expect(diagnostics).toEqual({ ok: true, outcome: 'unknown', effect: 'unverifiable',
        ...(status !== 'PRIVATE_STATUS' ? { verificationStatus: status } : {}) });
    },
  );

  it.each(['DESKTOP_INPUT_BUSY', 'DESKTOP_INPUT_YIELDED'])(
    'retains the explicit input ownership reason: %s', errorCode => {
      const diagnostics = extractToolResultDiagnostics({
        ok: false, errorCode, data: { outcome_unknown: true, message: 'PRIVATE' },
      });
      expect(diagnostics).toEqual({ ok: false, errorCode, outcomeUnknown: true });
      expect(parseToolResultCompactionMarker({ type: 'tool_result_compacted', version: 1,
        originalBytes: 100, compactedAt: 1, diagnostics })?.diagnostics).toEqual(diagnostics);
    },
  );

  it.each([
    'element_outside_target_window', 'type_text_incomplete', 'select_menu_would_raise_window',
    'minimized_or_hidden_window', 'target_focus_unconfirmed', 'off_space_or_ax_unresolved', 'tool_invocation_failed',
    'BROWSER_RUNTIME_NOT_CONFIGURED', 'BROWSER_RUNTIME_UNAVAILABLE', 'BROWSER_SCREENSHOT_INVALID',
    'no_focused_text_input', 'window_not_key', 'delivery_failed', 'target_occluded', 'px_frame_mismatch', 'screen_locked',
    'app_unresponsive', 'SCREEN_SHARING_REQUIRES_FOREGROUND_HID', 'SECURE_FIELD_CHECK_UNAVAILABLE',
    'COMPUTER_DRIVER_UPDATING', 'POSTCONDITION_UNVERIFIABLE',
    'ambiguous_window_target', 'bring_to_front_exact_window_unverified', 'zoom_context_missing', 'SYSTEM_DIALOG_REQUIRES_PERSON',
  ])(
    'retains the audited tool failure without retaining its private message: %s', errorCode => {
      const diagnostics = extractToolResultDiagnostics({
        ok: false, errorCode, data: { message: 'PRIVATE', outcome_unknown: true },
      });
      expect(diagnostics).toEqual({ ok: false, errorCode, outcomeUnknown: true });
      const persisted = JSON.stringify({ type: 'tool_result_compacted', version: 1,
        originalBytes: 100, compactedAt: 1, diagnostics });
      const first = parseToolResultCompactionMarker(persisted);
      expect(first?.diagnostics).toEqual(diagnostics);
      expect(parseToolResultCompactionMarker(JSON.stringify(first))?.diagnostics).toEqual(diagnostics);
    },
  );

  it('drops private and unrecognized fields when reading a marker', () => {
    const marker = { type: 'tool_result_compacted', version: 1, originalBytes: 200, compactedAt: 1 };
    expect(parseToolResultCompactionMarker({ ...marker, diagnostics: {
      ok: false, errorCode: 'PRIVATE_SECRET', afterSnapshotErrorCode: 'PRIVATE_TOKEN', observationErrorCode: 'PRIVATE', effect: 'PRIVATE', input: 'PRIVATE', message: 'PRIVATE',
    } })).toEqual({ ...marker, diagnostics: { ok: false } });
    expect(parseToolResultCompactionMarker({ ...marker, diagnostics: { errorCode: 'PRIVATE' } })).toEqual(marker);
  });

  it('unwraps one MCP text result while preserving the outer error flag', () => {
    expect(extractToolResultDiagnostics({ isError: true, content: [{ type: 'text',
      text: JSON.stringify({ ok: false, errorCode: 'BROWSER_RUNTIME_INVALID_REQUEST' }) }] }))
      .toEqual({ ok: false, isError: true, errorCode: 'BROWSER_RUNTIME_INVALID_REQUEST' });
    expect(extractToolResultDiagnostics({ content: [
      { type: 'text', text: '{"ok":true}' }, { type: 'text', text: '{"ok":false}' },
    ] })).toBeUndefined();
  });

  it('only retains allowed rejection codes before a complete Claude schema reminder', () => {
    const prefix = '{"ok":false,"errorCode":"tool_invocation_failed","data":{"message":"PRIVATE"}}';
    const tail = "\n\nThis tool's input schema was not in your prompt when you called it. The input schema is: "
      + '{"type":"object","properties":{"PRIVATE":{}}}'
      + '\nIf your input does not match this schema, correct it and call the tool again. If it matches, the error above has another cause. If the corrected call fails the same way, call ToolSearch with query "select:mcp__cindy_computer__call_tool" to load the tool, then call it again.';
    const wrap = (text: string) => '<tool_use_error>' + text + '</tool_use_error>';
    const expected = { ok: false, isError: true, errorCode: 'tool_invocation_failed' };
    expect(extractToolResultDiagnostics(JSON.stringify(wrap(prefix + tail)))).toEqual(expected);
    expect(extractToolResultDiagnostics(wrap(prefix.replace('tool_invocation_failed', 'PRIVATE') + tail)))
      .toEqual({ ok: false, isError: true });
    expect(extractToolResultDiagnostics(prefix + tail)).toBeUndefined();
    for (const invalid of [prefix + tail + 'extra', prefix + tail.slice(0, -1), prefix + tail.replace('{"type"', '{!'),
      prefix.replace('false', 'true') + tail, prefix.replace('PRIVATE', 'x'.repeat(1024 * 1024)) + tail]) {
      expect(extractToolResultDiagnostics(wrap(invalid))).toEqual({ isError: true });
    }
  });

  it('handles encoded errors without inventing a code from free text', () => {
    expect(extractToolResultDiagnostics(JSON.stringify('<tool_use_error>{"ok":false,"code":"STALE_SNAPSHOT"}</tool_use_error>')))
      .toEqual({ ok: false, isError: true, errorCode: 'STALE_SNAPSHOT' });
    expect(extractToolResultDiagnostics('<tool_use_error>PRIVATE failure</tool_use_error>')).toEqual({ isError: true });
    expect(extractToolResultDiagnostics('STALE_SNAPSHOT PRIVATE failure')).toBeUndefined();
    expect(extractToolResultDiagnostics({ status: 'unknown' })).toEqual({ verificationStatus: 'unknown' });
    expect(extractToolResultDiagnostics('{"ok":true')).toBeUndefined();
    expect(extractToolResultDiagnostics(JSON.stringify({ ok: true, data: 'x'.repeat(1024 * 1024) }))).toBeUndefined();
  });

  const batchFailure = (step: Record<string, unknown>, root: Record<string, unknown> = {}) => JSON.stringify({
    ok: false, action: 'batch', completed: 1, total: 3, failedStep: 1, hint: 'PRIVATE hint',
    steps: [{ ok: true, action: 'act', data: { error: 'STALE_REF', note: 'PRIVATE' } }, step], ...root,
  });

  it.each([
    ['STALE_REF', {}],
    ['WAIT_TIMEOUT', { errorCode: 'BROWSER_RUNTIME_ACTION_FAILED' }],
  ])('keeps the failed browser batch step code and %s reason through archive compaction', (reason, root) => {
    const text = batchFailure({ ok: false, action: 'act', errorCode: 'BROWSER_RUNTIME_ACTION_FAILED',
      message: `${reason}: PRIVATE page text`, data: { error: reason, execution: 'executed' } }, root);
    const diagnostics = extractToolResultDiagnostics({ isError: true, content: [{ type: 'text', text }] });
    expect(diagnostics).toEqual({ ok: false, isError: true, errorCode: 'BROWSER_RUNTIME_ACTION_FAILED',
      browserError: reason, failedStep: 1, completed: 1, total: 3 });
    const marker = { type: 'tool_result_compacted', version: 1, originalBytes: 100, compactedAt: 1, diagnostics };
    expect(parseToolResultCompactionMarker(JSON.stringify(marker))?.diagnostics).toEqual(diagnostics);
  });

  it('keeps whitelisted failed batch diagnostics when an earlier step returned a screenshot', () => {
    const text = batchFailure({ ok: false, action: 'act', errorCode: 'BROWSER_RUNTIME_ACTION_FAILED', data: { error: 'WAIT_TIMEOUT' } });
    const screenshot = { type: 'image', mimeType: 'image/png', data: 'PRIVATE_IMAGE' };
    expect(extractToolResultDiagnostics({ isError: true, content: [{ type: 'text', text }, screenshot] }))
      .toEqual({ ok: false, isError: true, errorCode: 'BROWSER_RUNTIME_ACTION_FAILED', browserError: 'WAIT_TIMEOUT', failedStep: 1, completed: 1, total: 3 });
  });

  it('does not unwrap multi-block computer results or scan additional text blocks', () => {
    const computer = JSON.stringify({ ok: false, tool: 'click', errorCode: 'STALE_SNAPSHOT' });
    const content = [{ type: 'text', text: computer }, { type: 'image', mimeType: 'image/png', data: 'PRIVATE_IMAGE' }];
    expect(extractToolResultDiagnostics({ isError: true, content })).toEqual({ isError: true });
    const text = batchFailure({ ok: false, data: { error: 'STALE_REF' } });
    expect(extractToolResultDiagnostics({ isError: true, content: [...content, { type: 'text', text }] }))
      .toEqual({ isError: true });
  });

  it.each([
    ['screenshot', 'SCREENSHOT_FRAME_UNVERIFIED'], ['upload', 'UPLOAD_PATH_NOT_ALLOWED'],
    ['upload', 'UPLOAD_TARGET_UNSUPPORTED'], ['open', 'EXTENSION_TIMEOUT'], ['extract', 'CONTENT_NOT_READY'],
  ])('retains fixed %s errors without carrying through arbitrary details', (action, error) => {
    const failure = { action, ok: false, errorCode: 'BROWSER_RUNTIME_ACTION_FAILED',
      data: { error, message: 'PRIVATE', cause: 'PRIVATE', reason: 'PRIVATE' } };
    const diagnostics = extractToolResultDiagnostics(failure);
    expect(diagnostics).toEqual({ ok: false, errorCode: failure.errorCode, browserError: error });
    expect(extractToolResultDiagnostics({ ...failure, ok: true })).toEqual({ ok: true, errorCode: failure.errorCode });
    expect(extractToolResultDiagnostics({ ...failure, tool: 'click' })?.browserError).toBeUndefined();
    expect(extractToolResultDiagnostics({ ...failure, data: { error: 'PRIVATE' } })?.browserError).toBeUndefined();
  });

  it('carries only fixed Chrome causes and document reasons through batch and read compaction', () => {
    expect(extractToolResultDiagnostics(batchFailure({ ok: false, action: 'screenshot',
      data: { error: 'CHROME_OPERATION_FAILED', cause: 'FRAME_NOT_READY', reason: 'PRIVATE' } })))
      .toEqual({ ok: false, browserError: 'CHROME_OPERATION_FAILED', browserCause: 'FRAME_NOT_READY',
        failedStep: 1, completed: 1, total: 3 });
    expect(extractToolResultDiagnostics({ action: 'read', ok: false, pages: [
      { ok: false, error: 'ADDRESS_UNVERIFIED', reason: 'DOCUMENT_UNAVAILABLE', cause: 'PRIVATE' },
    ] })).toEqual({ ok: false, browserError: 'ADDRESS_UNVERIFIED', browserReason: 'DOCUMENT_UNAVAILABLE' });
  });

  it.each(['FILE_EXISTS', 'BROWSER_RENDER_TIMEOUT', 'BROWSER_SCREENSHOT_TOO_LARGE',
    'BROWSER_SCREENSHOT_COMPRESSION_UNAVAILABLE'])('keeps %s when render or screenshot fails', errorCode => {
    expect(extractToolResultDiagnostics({ ok: false, action: 'render', errorCode, path: 'PRIVATE' }))
      .toEqual({ ok: false, errorCode });
  });

  it('keeps a browser act or read failure reason only from its own structured field', () => {
    expect(extractToolResultDiagnostics({ ok: false, action: 'act', errorCode: 'BROWSER_RUNTIME_ACTION_FAILED',
      message: 'PRIVATE', data: { error: 'EVAL_BLOCKED_BY_PAGE' } }))
      .toEqual({ ok: false, errorCode: 'BROWSER_RUNTIME_ACTION_FAILED', browserError: 'EVAL_BLOCKED_BY_PAGE' });
    expect(extractToolResultDiagnostics({ ok: false, action: 'read', pages: [
      { ok: false, requested: 'https://private.test/', errorCode: 'BROWSER_RUNTIME_ACTION_FAILED', error: 'ADDRESS_UNVERIFIED', reason: 'PRIVATE' },
    ] })).toEqual({ ok: false, errorCode: 'BROWSER_RUNTIME_ACTION_FAILED', browserError: 'ADDRESS_UNVERIFIED' });
    expect(extractToolResultDiagnostics({ ok: false, action: 'read', errorCode: 'BROWSER_RUNTIME_ACTION_FAILED',
      data: { error: 'ADDRESS_UNVERIFIED', reason: 'PRIVATE' }, pages: [{ ok: false }] }))
      .toEqual({ ok: false, errorCode: 'BROWSER_RUNTIME_ACTION_FAILED', browserError: 'ADDRESS_UNVERIFIED' });
  });

  it.each([
    ['an unlisted reason', batchFailure({ ok: false, errorCode: 'BROWSER_RUNTIME_ACTION_FAILED', data: { error: 'PRIVATE_SECRET' } }),
      { ok: false, errorCode: 'BROWSER_RUNTIME_ACTION_FAILED', failedStep: 1, completed: 1, total: 3 }],
    ['a reason that only appears in text', batchFailure({ ok: false, message: 'STALE_REF WAIT_TIMEOUT', data: { note: 'STALE_REF' } }),
      { ok: false, failedStep: 1, completed: 1, total: 3 }],
    ['an out-of-range failed step', batchFailure({ ok: false, data: { error: 'STALE_REF' } }, { failedStep: 7 }), { ok: false }],
    ['a fractional failed step', batchFailure({ ok: false, data: { error: 'STALE_REF' } }, { failedStep: 0.5 }), { ok: false }],
    ['a successful batch', batchFailure({ ok: true, data: { error: 'STALE_REF' } }, { ok: true, failedStep: 1 }), { ok: true }],
    ['a batch refused before any step ran', JSON.stringify({ ok: false, action: 'batch', errorCode: 'BROWSER_RUNTIME_INVALID_REQUEST',
      message: 'steps[1] STALE_REF' }), { ok: false, errorCode: 'BROWSER_RUNTIME_INVALID_REQUEST' }],
    ['a non-browser failure carrying the same words', JSON.stringify({ ok: false, tool: 'click', errorCode: 'STALE_SNAPSHOT',
      data: { error: 'STALE_REF' } }), { ok: false, errorCode: 'STALE_SNAPSHOT' }],
  ])('extracts no browser reason from %s', (_name, text, expected) => {
    expect(extractToolResultDiagnostics(text)).toEqual(expected);
  });

  it('preserves canonical reserved media URLs on successful tool results through compaction and strips them on failures', () => {
    const img = 'xdt-image://feishu-media-images/abc123.jpg';
    const video = 'xdt-video://lizi-art-media-videos/clip.mp4';
    const okJson = JSON.stringify({
      ok: true,
      xdt_image_urls: [img, 'xdt-image://sess-1/not-reserved.png', `${img}?v=1`, `${img}.xdt-meta.json`],
      xdt_video_url: video,
    });
    const diagnostics = extractToolResultDiagnostics(okJson);
    expect(diagnostics).toEqual({ ok: true, reservedMediaUrls: [img, video] });
    const marker = { type: 'tool_result_compacted', version: 1, originalBytes: 256, compactedAt: 1, diagnostics };
    expect(parseToolResultCompactionMarker(JSON.stringify(marker))?.diagnostics).toEqual(diagnostics);

    expect(extractToolResultDiagnostics(`saved ${img}`)).toEqual({ reservedMediaUrls: [img] });
    expect(extractToolResultDiagnostics({ ok: false, url: img })).toEqual({ ok: false });
    expect(extractToolResultDiagnostics({ isError: true, url: img })).toEqual({ isError: true });
    expect(extractToolResultDiagnostics(`<tool_use_error>failed ${img}</tool_use_error>`)).toEqual({ isError: true });
    expect(extractToolResultDiagnostics({ status: 'failed', url: img })).toBeUndefined();
  });
});
