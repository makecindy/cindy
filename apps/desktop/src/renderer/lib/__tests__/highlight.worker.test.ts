import hljs from 'highlight.js';
import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  attachHighlightWorkerScope,
  processHighlightRequest,
  type HighlightWorkerRequest,
} from '../highlight.worker';

describe('highlight.worker protocol and unknown-language guards', () => {
  afterEach(() => {
    vi.restoreAllMocks();
  });

  it('preserves backward-compatible single-line highlight protocol', () => {
    const response = processHighlightRequest({
      id: 'single-1',
      code: 'export const count: number = 42;',
      lang: 'typescript',
    });

    expect(response).not.toBeNull();
    expect(response?.ok).toBe(true);
    if (!response || !response.ok || !('html' in response)) {
      throw new Error('Expected single-line highlight response');
    }
    expect(response.html).toContain('hljs-keyword');
    expect(response.html).toContain('42');
  });

  it('highlights batch lines with identical output to single-line mode', () => {
    const lines = [
      'export interface User { id: string; }',
      'const value = items.filter((item) => item.id !== "");',
    ];
    const batch = processHighlightRequest({
      id: 'batch-ts',
      lang: 'typescript',
      lines,
    });

    expect(batch).not.toBeNull();
    expect(batch?.ok).toBe(true);
    if (!batch || !batch.ok || !('results' in batch)) {
      throw new Error('Expected batch highlight response');
    }
    expect(batch.results).toHaveLength(lines.length);
    for (let i = 0; i < lines.length; i += 1) {
      const single = processHighlightRequest({
        id: `single-${i}`,
        code: lines[i],
        lang: 'typescript',
      });
      expect(single && single.ok && 'html' in single ? single.html : null).toBe(batch.results[i]);
    }
  });

  it('does not invoke highlightAuto for toml, log, lock, env, prisma, or zig extensions', () => {
    const autoSpy = vi.spyOn(hljs, 'highlightAuto');

    const tomlLines = [
      '[package]',
      'name = "cindy"',
      'version = "1.0.0"',
    ];
    const tomlResp = processHighlightRequest({
      id: 'batch-toml',
      lang: 'toml',
      lines: tomlLines,
    });
    expect(tomlResp?.ok).toBe(true);
    if (!tomlResp || !tomlResp.ok || !('results' in tomlResp)) {
      throw new Error('Expected toml batch response');
    }
    expect(tomlResp.results).toHaveLength(tomlLines.length);
    expect(tomlResp.results[0]).toContain('hljs-section');

    for (const unknownLang of ['log', 'lock', 'env', 'prisma', 'zig', 'astro', 'tf', 'plaintext']) {
      const lines = [
        '2026-12-12T10:00:00Z [INFO] <script>alert("x")</script> & \'quoted\'',
        'key = "value"',
      ];
      const batchResp = processHighlightRequest({
        id: `batch-${unknownLang}`,
        lang: unknownLang,
        lines,
      });
      expect(batchResp?.ok).toBe(true);
      if (!batchResp || !batchResp.ok || !('results' in batchResp)) {
        throw new Error(`Expected batch response for ${unknownLang}`);
      }
      expect(batchResp.results).toEqual([
        '2026-12-12T10:00:00Z [INFO] &lt;script&gt;alert(&quot;x&quot;)&lt;/script&gt; &amp; &#x27;quoted&#x27;',
        'key = &quot;value&quot;',
      ]);

      const singleResp = processHighlightRequest({
        id: `single-${unknownLang}`,
        lang: unknownLang,
        code: '<tag>&"x"\'</tag>',
      });
      expect(singleResp).toEqual({
        id: `single-${unknownLang}`,
        ok: true,
        html: '&lt;tag&gt;&amp;&quot;x&quot;&#x27;&lt;/tag&gt;',
      });
    }

    expect(autoSpy).not.toHaveBeenCalled();
  });

  it('probes at most once with a bounded sample when batch lang is empty', () => {
    const autoSpy = vi.spyOn(hljs, 'highlightAuto');
    const tsLines = Array.from(
      { length: 200 },
      (_, i) => `export async function handleItem${i}(id: string): Promise<number> { return id.length + ${i}; }`,
    );

    const detectedResp = processHighlightRequest({
      id: 'batch-empty-ts',
      lang: '',
      lines: tsLines,
    });
    expect(detectedResp?.ok).toBe(true);
    if (!detectedResp || !detectedResp.ok || !('results' in detectedResp)) {
      throw new Error('Expected batch response for empty lang');
    }
    expect(detectedResp.results).toHaveLength(tsLines.length);
    expect(detectedResp.results[0]).toContain('hljs-keyword');
    expect(autoSpy).toHaveBeenCalledTimes(1);
    expect(autoSpy.mock.calls[0][0].length).toBeLessThanOrEqual(2048);
    expect(Array.isArray(autoSpy.mock.calls[0][1])).toBe(true);

    autoSpy.mockClear();
    const lowConfidenceLines = ['hello <world>', 'simple note line'];
    const fallbackResp = processHighlightRequest({
      id: 'batch-empty-plain',
      lang: '',
      lines: lowConfidenceLines,
    });
    expect(fallbackResp).toEqual({
      id: 'batch-empty-plain',
      ok: true,
      results: ['hello &lt;world&gt;', 'simple note line'],
    });
    expect(autoSpy).toHaveBeenCalledTimes(1);

    autoSpy.mockClear();
    const singleEmpty = processHighlightRequest({
      id: 'single-empty',
      lang: '',
      code: 'const x = a < b;',
    });
    expect(singleEmpty).toEqual({
      id: 'single-empty',
      ok: true,
      html: 'const x = a &lt; b;',
    });
    expect(autoSpy).not.toHaveBeenCalled();
  });

  it('ignores requests without an id and reports thrown errors cleanly', () => {
    expect(processHighlightRequest(null)).toBeNull();
    expect(processHighlightRequest({ id: '', code: 'x', lang: 'typescript' })).toBeNull();

    vi.spyOn(hljs, 'highlight').mockImplementation(() => {
      throw new Error('forced highlight failure');
    });
    const failed = processHighlightRequest({
      id: 'err-1',
      lang: 'typescript',
      lines: ['const x = 1;'],
    });
    expect(failed).toEqual({
      id: 'err-1',
      ok: false,
      error: 'forced highlight failure',
    });
  });

  it('wires worker message listener for both single-line and batch messages', () => {
    const listeners: Array<(event: MessageEvent<HighlightWorkerRequest>) => void> = [];
    const postMessage = vi.fn();
    attachHighlightWorkerScope({
      addEventListener: (_type, listener) => {
        listeners.push(listener);
      },
      postMessage,
    });
    expect(listeners).toHaveLength(1);

    listeners[0]({
      data: { id: 'w-single', code: 'const a = 1;', lang: 'typescript' },
    } as MessageEvent<HighlightWorkerRequest>);
    expect(postMessage).toHaveBeenCalledTimes(1);
    expect(postMessage.mock.calls[0][0]).toMatchObject({
      id: 'w-single',
      ok: true,
    });
    expect(typeof postMessage.mock.calls[0][0].html).toBe('string');

    listeners[0]({
      data: { id: 'w-batch', lines: ['const a = 1;', 'const b = 2;'], lang: 'typescript' },
    } as MessageEvent<HighlightWorkerRequest>);
    expect(postMessage).toHaveBeenCalledTimes(2);
    expect(postMessage.mock.calls[1][0]).toMatchObject({
      id: 'w-batch',
      ok: true,
    });
    expect(postMessage.mock.calls[1][0].results).toHaveLength(2);
  });
});
