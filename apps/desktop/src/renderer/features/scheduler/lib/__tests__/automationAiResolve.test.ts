// @vitest-environment jsdom
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { createInstance, type TFunction } from 'i18next';
import { NEW_MAKER_DRAFT_KEY } from '@/features/cc-agent/newMakerDraftKeys';
import zhCN from '@/i18n/locales/zh-CN/common.json';
import {
  clearDraft,
  getDraft,
  plainTextToTiptapDoc,
  saveDraft,
} from '@/lib/composerDraftStore';
import {
  buildAutomationResolvePrompt,
  openAutomationAiResolve,
  type AutomationFailureContext,
} from '../automationAiResolve';
import {
  MAX_SESSION_REFERENCES,
  reconcileSessionRefsForText,
} from '../../../../../shared/agentInputQueue';

function makeFailures(count: number, sessionIdForIndex?: (index: number) => string | undefined): AutomationFailureContext[] {
  return Array.from({ length: count }, (_, index) => ({
    scheduleId: `sched-${index + 1}`,
    scheduleName: `Automation #${index + 1}`,
    runId: `run-${index + 1}`,
    sessionId: sessionIdForIndex ? sessionIdForIndex(index) : `sess-${index + 1}`,
    reasonCategory: 'precheck',
    errorMsg: 'pre-run hook failed with exit code 127: /bin/sh: node: command not found',
  }));
}

const fakeT = ((key: string, opts?: Record<string, unknown>) => {
  if (!opts) return key;
  return `${key}:${JSON.stringify(opts)}`;
}) as unknown as TFunction;

describe('buildAutomationResolvePrompt', () => {
  it('formats single and multi failure entries with redacted secrets and reset time', () => {
    const single: AutomationFailureContext = {
      scheduleId: 'sched-1',
      scheduleName: 'PR #9838',
      runId: 'run-1',
      firedAt: Date.UTC(2026, 11, 1, 10, 0, 0),
      sessionId: 'sess-1',
      reasonCategory: 'subscription-limited',
      resetAtMs: Date.UTC(2026, 11, 4, 7, 0, 0),
      errorMsg: '[SUBSCRIPTION_ACCOUNT_LIMITED] token: fixture-only',
    };
    const singlePrompt = buildAutomationResolvePrompt(fakeT, [single], 'en');
    expect(singlePrompt).toContain('scheduler.aiResolve.singlePrompt');
    expect(singlePrompt).toContain('sched-1');
    expect(singlePrompt).toContain('cindy://session/sess-1');
    expect(singlePrompt).toContain('token: [REDACTED]');
    expect(singlePrompt).not.toContain('fixture-only');

    const multiPrompt = buildAutomationResolvePrompt(
      fakeT,
      [single, { scheduleId: 'sched-2', scheduleName: 'Drift Check', runId: 'run-2', reasonCategory: 'precheck' }],
      'zh-CN',
    );
    expect(multiPrompt).toContain('scheduler.aiResolve.multiPrompt');
    expect(multiPrompt).toContain('"count":2');
    expect(multiPrompt).toContain('Drift Check');
  });

  it('keeps session deep links up to MAX_SESSION_REFERENCES distinct sessions and falls back to plain sessionId when exceeded', () => {
    const atLimit = buildAutomationResolvePrompt(fakeT, makeFailures(MAX_SESSION_REFERENCES), 'zh-CN');
    expect(reconcileSessionRefsForText(atLimit, undefined)).toHaveLength(MAX_SESSION_REFERENCES);
    expect(atLimit).toContain('cindy://session/sess-1');
    expect(atLimit).toContain(`cindy://session/sess-${MAX_SESSION_REFERENCES}`);

    const overLimit = buildAutomationResolvePrompt(
      fakeT,
      makeFailures(MAX_SESSION_REFERENCES + 2, (i) => (i === 0 ? undefined : `sess-${i}`)),
      'zh-CN',
    );
    expect(reconcileSessionRefsForText(overLimit, undefined)).toHaveLength(0);
    expect(overLimit).not.toContain('cindy://session/');
    expect(overLimit).toContain('sessionId: sess-1');
    expect(overLimit).toContain(`sessionId: sess-${MAX_SESSION_REFERENCES + 1}`);
  });

  it('keeps session deep links when many failures share at most MAX_SESSION_REFERENCES distinct sessions', () => {
    const sharedSessions = makeFailures(MAX_SESSION_REFERENCES + 4, (i) => `shared-${i % 3}`);
    const prompt = buildAutomationResolvePrompt(fakeT, sharedSessions, 'zh-CN');
    expect(reconcileSessionRefsForText(prompt, undefined)).toHaveLength(3);
    expect(prompt).toContain('cindy://session/shared-0');
  });
});

describe('openAutomationAiResolve', () => {
  beforeEach(() => {
    localStorage.clear();
    clearDraft(NEW_MAKER_DRAFT_KEY);
  });

  afterEach(() => {
    clearDraft(NEW_MAKER_DRAFT_KEY);
  });

  const sampleFailure: AutomationFailureContext = {
    scheduleId: 'sched-1',
    scheduleName: 'PR #9838',
    runId: 'run-1',
    reasonCategory: 'subscription-limited',
    errorMsg: '[SUBSCRIPTION_ACCOUNT_LIMITED] reached 7d limit',
  };

  it('prefills the new-task composer draft and navigates to /cc-agent/new without auto-sending', () => {
    const navigate = vi.fn();
    const opened = openAutomationAiResolve({
      failures: [sampleFailure],
      t: fakeT,
      locale: 'zh-CN',
      navigate,
    });
    expect(opened).toBe(true);
    expect(navigate).toHaveBeenCalledWith('/cc-agent/new');

    const draft = getDraft(NEW_MAKER_DRAFT_KEY);
    const json = JSON.stringify(draft?.text);
    expect(json).toContain('scheduler.aiResolve.singlePrompt');
    expect(json).toContain('PR #9838');
  });

  it('does not duplicate the localized prompt with list items when clicked again', async () => {
    const i18n = createInstance();
    const t = await i18n.init({
      lng: 'zh-CN',
      resources: { 'zh-CN': { translation: zhCN } },
      interpolation: { escapeValue: false },
    });
    const navigate = vi.fn();
    openAutomationAiResolve({ failures: [sampleFailure], t, locale: 'zh-CN', navigate });
    const firstSnapshot = JSON.stringify(getDraft(NEW_MAKER_DRAFT_KEY)?.text);
    expect(firstSnapshot).toContain('bulletList');

    openAutomationAiResolve({ failures: [sampleFailure], t, locale: 'zh-CN', navigate });
    const secondSnapshot = JSON.stringify(getDraft(NEW_MAKER_DRAFT_KEY)?.text);
    expect(secondSnapshot).toBe(firstSnapshot);
    expect(navigate).toHaveBeenCalledTimes(2);
  });

  it('preserves an existing unrelated draft in /cc-agent/new and appends the resolve prompt', () => {
    saveDraft(NEW_MAKER_DRAFT_KEY, {
      text: plainTextToTiptapDoc('Keep my existing notes'),
      attachments: [],
    });
    const navigate = vi.fn();
    openAutomationAiResolve({ failures: [sampleFailure], t: fakeT, locale: 'zh-CN', navigate });

    const json = JSON.stringify(getDraft(NEW_MAKER_DRAFT_KEY)?.text);
    expect(json).toContain('Keep my existing notes');
    expect(json).toContain('PR #9838');
    expect(navigate).toHaveBeenCalledWith('/cc-agent/new');
  });

  it('falls back to plain sessionId when appending to a draft with existing session chips would exceed MAX_SESSION_REFERENCES', () => {
    const existingChips = Array.from({ length: 5 }, (_, index) => ({
      type: 'mentionChip',
      attrs: {
        kind: 'session',
        path: `cindy://session/existing-${index + 1}`,
        label: `Existing #${index + 1}`,
      },
    }));
    saveDraft(NEW_MAKER_DRAFT_KEY, {
      text: {
        type: 'doc',
        content: [{ type: 'paragraph', content: existingChips }],
      },
      attachments: [],
    });

    const navigate = vi.fn();
    const failures = makeFailures(4, (index) => `new-${index + 1}`);
    openAutomationAiResolve({ failures, t: fakeT, locale: 'zh-CN', navigate });

    const firstSnapshot = JSON.stringify(getDraft(NEW_MAKER_DRAFT_KEY)?.text);
    expect(firstSnapshot).toContain('cindy://session/existing-1');
    expect(firstSnapshot).not.toContain('cindy://session/new-1');
    expect(firstSnapshot).toContain('sessionId: new-1');
    expect(firstSnapshot).toContain('sessionId: new-4');

    // Re-clicking with the same failures does not append a duplicate block.
    openAutomationAiResolve({ failures, t: fakeT, locale: 'zh-CN', navigate });
    expect(JSON.stringify(getDraft(NEW_MAKER_DRAFT_KEY)?.text)).toBe(firstSnapshot);
  });

  it.each([
    { addedCount: MAX_SESSION_REFERENCES - 2, keepDeepLinks: true },
    { addedCount: MAX_SESSION_REFERENCES - 1, keepDeepLinks: false },
  ])('counts both links around a hard break before appending $addedCount failures', ({ addedCount, keepDeepLinks }) => {
    const existingParagraph = {
      type: 'paragraph',
      content: [
        { type: 'text', text: 'cindy://session/existing-1' },
        { type: 'hardBreak' },
        { type: 'text', text: 'cindy://session/existing-2' },
      ],
    };
    saveDraft(NEW_MAKER_DRAFT_KEY, {
      text: { type: 'doc', content: [existingParagraph] },
      attachments: [],
    });

    const failures = makeFailures(addedCount, (index) => `new-${index + 1}`);
    openAutomationAiResolve({ failures, t: fakeT, navigate: vi.fn() });

    const content = getDraft(NEW_MAKER_DRAFT_KEY)?.text?.content;
    expect(content?.[0]).toEqual(existingParagraph);
    const appended = JSON.stringify(content?.slice(1));
    if (keepDeepLinks) {
      expect(appended).toContain('cindy://session/new-1');
      expect(appended).not.toContain('sessionId: new-1');
    } else {
      expect(appended).not.toContain('cindy://session/new-1');
      expect(appended).toContain('sessionId: new-1');
    }
  });

  it('returns false and skips navigation when no failures are provided', () => {
    const navigate = vi.fn();
    expect(openAutomationAiResolve({ failures: [], t: fakeT, navigate })).toBe(false);
    expect(navigate).not.toHaveBeenCalled();
  });
});
