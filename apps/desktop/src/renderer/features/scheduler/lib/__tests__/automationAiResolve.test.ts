// @vitest-environment jsdom
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { createInstance, type TFunction } from 'i18next';
import { NEW_MAKER_DRAFT_KEY, remoteNewMakerDraftKey } from '@/features/cc-agent/newMakerDraftKeys';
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
});

describe('openAutomationAiResolve', () => {
  beforeEach(() => {
    localStorage.clear();
    clearDraft(NEW_MAKER_DRAFT_KEY);
  });

  afterEach(() => {
    clearDraft(NEW_MAKER_DRAFT_KEY);
    clearDraft(remoteNewMakerDraftKey('remote-dev-1'));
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
    expect(navigate).toHaveBeenCalledWith('/cc-agent/new', {
      state: expect.objectContaining({
        workspacePrompt: 'dialogue',
        workspaceTargetRequest: expect.objectContaining({
          deviceId: null,
          workingDir: null,
          explicitNoProject: true,
        }),
      }),
    });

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
    expect(navigate).toHaveBeenCalledWith('/cc-agent/new', {
      state: expect.objectContaining({
        workspacePrompt: 'dialogue',
        workspaceTargetRequest: expect.objectContaining({
          deviceId: null,
          workingDir: null,
          explicitNoProject: true,
          preserveWorkspaceIfSameDevice: true,
        }),
      }),
    });
  });

  it('routes remote automation failure resolution to the failing device in dialogue mode', () => {
    const navigate = vi.fn();
    const opened = openAutomationAiResolve({
      failures: [{ ...sampleFailure, deviceId: 'remote-dev-1', deviceName: 'Remote Box' }],
      t: fakeT,
      locale: 'zh-CN',
      navigate,
    });
    expect(opened).toBe(true);
    const remoteDraft = getDraft(remoteNewMakerDraftKey('remote-dev-1'));
    expect(JSON.stringify(remoteDraft?.text)).toContain('PR #9838');
    expect(getDraft(NEW_MAKER_DRAFT_KEY)).toBeUndefined();
    expect(navigate).toHaveBeenCalledWith('/cc-agent/new', {
      state: expect.objectContaining({
        workspacePrompt: 'dialogue',
        workspaceTargetRequest: expect.objectContaining({
          deviceId: 'remote-dev-1',
          deviceName: 'Remote Box',
          workingDir: null,
          explicitNoProject: true,
        }),
      }),
    });
  });

  it('returns false and skips navigation when no failures are provided', () => {
    const navigate = vi.fn();
    expect(openAutomationAiResolve({ failures: [], t: fakeT, navigate })).toBe(false);
    expect(navigate).not.toHaveBeenCalled();
  });
});
