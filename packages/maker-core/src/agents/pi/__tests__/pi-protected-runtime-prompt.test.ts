import { describe, expect, it } from 'vitest';

import { PI_PROTECTED_RUNTIME_PROMPT } from '../index.js';

describe('PI protected runtime prompt', () => {
  it('declares the runtime copies read-only and names a writable alternative', () => {
    expect(PI_PROTECTED_RUNTIME_PROMPT).toContain('<cindy-protected-runtime-directory>');
    expect(PI_PROTECTED_RUNTIME_PROMPT).toContain('read-only copies');
    expect(PI_PROTECTED_RUNTIME_PROMPT).toContain('Do not create or modify files there');
    expect(PI_PROTECTED_RUNTIME_PROMPT).toContain(
      'task working directory or a system temporary directory',
    );
    expect(PI_PROTECTED_RUNTIME_PROMPT.endsWith('</cindy-protected-runtime-directory>')).toBe(true);
  });

  it('carries no per-session path so the cached system prefix stays stable', () => {
    expect(PI_PROTECTED_RUNTIME_PROMPT).not.toContain('run-tmp');
    expect(PI_PROTECTED_RUNTIME_PROMPT.replace(/<\/?cindy-protected-runtime-directory>/g, ''))
      .not.toMatch(/[\\/]|[A-Za-z]:/);
    expect(PI_PROTECTED_RUNTIME_PROMPT.split('\n').filter((line) => line.startsWith('Cindy '))).toHaveLength(1);
  });

  it('stays identical across calls so each session builds the same section', () => {
    expect(PI_PROTECTED_RUNTIME_PROMPT).toBe(PI_PROTECTED_RUNTIME_PROMPT);
    expect(PI_PROTECTED_RUNTIME_PROMPT.length).toBeLessThan(600);
  });
});
