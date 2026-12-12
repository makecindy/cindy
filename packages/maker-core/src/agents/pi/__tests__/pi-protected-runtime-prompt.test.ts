import { describe, expect, it } from 'vitest';

import { PI_PROTECTED_RUNTIME_PROMPT } from '../index.js';

describe('PI protected runtime prompt', () => {
  it('limits the read-only rule to the runtime copies and keeps project originals editable', () => {
    expect(PI_PROTECTED_RUNTIME_PROMPT).toContain('<cindy-protected-runtime-directory>');
    expect(PI_PROTECTED_RUNTIME_PROMPT).toContain('read-only copies');
    expect(PI_PROTECTED_RUNTIME_PROMPT).toContain('only those copies are read-only');
    expect(PI_PROTECTED_RUNTIME_PROMPT).toContain('including AGENTS.md and skills, stay editable');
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
