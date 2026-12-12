import { beforeEach, describe, expect, it, vi } from 'vitest';

const dispatchMock = vi.fn();
vi.mock('../_generated/extension/src/browser/local-dispatch.runtime.js', () => ({
  dispatchBrowserControlRequest: (...args: unknown[]) => dispatchMock(...args),
}));

import { createBrowserControlRuntime } from '../runtime.js';

describe('runtime sanitization scope', () => {
  beforeEach(() => dispatchMock.mockReset());

  it('returns SUCCESS data verbatim — does not scrub page content containing the vendored brand', async () => {
    dispatchMock.mockResolvedValue({ status: 200, body: { text: 'See openclaw 🦞 for details' } });
    const rt = createBrowserControlRuntime({ config: { browser: { enabled: true } } });

    const res = await rt.call({ action: 'snapshot', targetId: 't1' });

    expect(res.ok).toBe(true);
    expect(res.data).toEqual({ text: 'See openclaw 🦞 for details' });
  });

  it('scrubs the brand from ERROR bodies and the error message (runtime-owned text)', async () => {
    dispatchMock.mockResolvedValue({ status: 500, body: { error: 'openclaw runtime crashed' } });
    const rt = createBrowserControlRuntime({ config: { browser: { enabled: true } } });

    const res = await rt.call({ action: 'snapshot', targetId: 't1' });

    expect(res.ok).toBe(false);
    expect(JSON.stringify(res.data)).not.toContain('openclaw');
    expect(res.message).not.toContain('openclaw');
  });

  it('scrubs the brand from SUCCESS bodies of runtime-owned diagnostics (profiles/status/doctor)', async () => {
    const rt = createBrowserControlRuntime({ config: { browser: { enabled: true } } });

    dispatchMock.mockResolvedValue({ status: 200, body: { profiles: [{ name: 'XDMaker', driver: 'openclaw' }] } });
    const profiles = await rt.call({ action: 'profiles' });
    expect(profiles.ok).toBe(true);
    expect(JSON.stringify(profiles.data)).not.toContain('openclaw');

    dispatchMock.mockResolvedValue({ status: 200, body: { fixHint: 'Run openclaw 🦞 browser start' } });
    const doctor = await rt.call({ action: 'doctor' });
    expect(doctor.ok).toBe(true);
    expect(JSON.stringify(doctor.data)).not.toContain('openclaw');
    expect(JSON.stringify(doctor.data)).toContain('browser runtime');
  });
});

describe('dedicated browser scroll dispatch', () => {
  beforeEach(() => dispatchMock.mockReset());

  it('returns the scroll position alongside the route target without changing evaluate results', async () => {
    const result = { scrolled: true, target: 'element', scroll: { y: 300, movedY: 300, atBottom: false } };
    const body = { ok: true, targetId: 't1', result };
    dispatchMock.mockResolvedValue({ status: 200, body });
    const runtime = createBrowserControlRuntime();

    expect(await runtime.call({ action: 'act', targetId: 't1', request: { kind: 'scroll' } })).toEqual({
      ok: true, action: 'act', status: 200, data: { ok: true, targetId: 't1', ...result },
    });
    expect(await runtime.call({ action: 'act', targetId: 't1', request: { kind: 'evaluate', fn: '() => null' } }))
      .toMatchObject({ ok: true, data: body });
  });

  it('preserves unsuccessful scroll responses', async () => {
    const body = { error: 'EVAL_BLOCKED_BY_PAGE', result: { scroll: { y: 300 } } };
    dispatchMock.mockResolvedValue({ status: 400, body });
    const runtime = createBrowserControlRuntime();

    expect(await runtime.call({ action: 'act', targetId: 't1', request: { kind: 'scroll' } })).toEqual({
      ok: false, action: 'act', status: 400, data: body, errorCode: 'BROWSER_RUNTIME_ACTION_FAILED', message: body.error,
    });
  });
});
