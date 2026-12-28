import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { ComposerDraft } from '@/lib/composerDraftStore';
import type { RegionScreenshotComposeRequest } from '../../../../shared/regionScreenshot';

vi.mock('@/i18n', async () => {
  const { createInstance } = await import('i18next');
  const { default: en } = await import('@/i18n/locales/en/common.json');
  const instance = createInstance();
  await instance.init({ lng: 'en', fallbackLng: 'en', resources: { en: { translation: en } } });
  return { default: instance };
});
import i18n from '@/i18n';
import { getDraft, saveDraft, clearDraft, discardDraft, plainTextToTiptapDoc, setComposerDraftOwner } from '@/lib/composerDraftStore';
import { setDataOwnerGeneration } from '@/contexts/dataOwnerGeneration';
const drafts = {
  get current() { return getDraft(NEW_MAKER_DRAFT_KEY); },
  set current(value: ComposerDraft | undefined) {
    if (value) saveDraft(NEW_MAKER_DRAFT_KEY, value);
    else clearDraft(NEW_MAKER_DRAFT_KEY);
  },
};
import { applyScreenshotComposeRequest } from '../screenshotTaskHandoff';
import { registerComposerTarget } from '../composerScreenshot';
import { resolveScreenshotTranslationLanguage } from '../../../../shared/screenshotTranslation';
import { NEW_MAKER_DRAFT_KEY, remoteNewMakerDraftKey } from '@/features/cc-agent/newMakerDraftKeys';
import { peekComposerSubmitRequest, takeComposerSubmitRequest } from '@/lib/composerActionsBus';
import {
  beginPendingCreatedTaskWorkspace,
  endPendingCreatedTaskWorkspace,
  resetPendingCreatedTaskWorkspacesForTests,
} from '@/state/lastCreatedTaskWorkspace';

const original: ComposerDraft = {
  text: {
    type: 'doc',
    content: [{ type: 'paragraph', content: [{ type: 'text', text: 'my original draft' }] }],
  },
  attachments: [],
};
const request = (id: string, action = 'translate'): RegionScreenshotComposeRequest => ({
  id,
  ownerStamp: { dataOwnerId: 'owner-a', ownerGeneration: 1 },
  action: action as RegionScreenshotComposeRequest['action'],
  url: `image:${id}`,
  filename: `${id}.png`,
  bytes: 16,
  width: 2,
  height: 2,
});

interface FakeElement {
  nodeType: 1;
  isConnected: true;
  style: { overflowX: string; overflowY: string };
  parentElement: FakeElement | null;
  checkVisibility: () => boolean;
  getBoundingClientRect: () => { left: number; top: number; right: number; bottom: number };
  contains: (node: FakeElement) => boolean;
}
function fakeElement(options: {
  visible?: boolean;
  width?: number;
  overflow?: string;
  parent?: FakeElement | null;
}): FakeElement {
  const element: FakeElement = {
    nodeType: 1,
    isConnected: true,
    style: { overflowX: options.overflow ?? 'visible', overflowY: options.overflow ?? 'visible' },
    parentElement: options.parent ?? null,
    checkVisibility: () => options.visible ?? true,
    getBoundingClientRect: () => ({ left: 0, top: 0, right: options.width ?? 600, bottom: 120 }),
    contains: (node) => {
      for (let current: FakeElement | null = node; current; current = current.parentElement) {
        if (current === element) return true;
      }
      return false;
    },
  };
  return element;
}
let focusin: ((event: FocusEvent) => void) | undefined;
const composerCleanup: Array<() => void> = [];
const register = (draftKey: string, element: () => HTMLElement | null, isLocked?: () => boolean) => {
  const dispose = registerComposerTarget(draftKey, element, isLocked);
  composerCleanup.push(dispose, () => clearDraft(draftKey));
  return dispose;
};

describe('screenshot draft restoration', () => {
  beforeEach(() => {
    vi.stubGlobal('window', {
      electronAPI: { cindyMediaStorage: { reportDraftUrls: vi.fn() } },
      innerWidth: 1280,
      innerHeight: 800,
    });
    vi.stubGlobal('document', {
      activeElement: null,
      addEventListener: (type: string, handler: (event: FocusEvent) => void) => {
        if (type === 'focusin') focusin = handler;
      },
    });
    vi.stubGlobal('getComputedStyle', (element: FakeElement) => element.style);
    setDataOwnerGeneration('owner-a', 1);
    setComposerDraftOwner('owner-a');
    vi.useFakeTimers();
  });
  afterEach(async () => {
    composerCleanup.splice(0).forEach((cleanup) => cleanup());
    await vi.runAllTimersAsync();
    takeComposerSubmitRequest(NEW_MAKER_DRAFT_KEY);
    vi.useRealTimers();
    drafts.current = undefined;
    setComposerDraftOwner('owner-a');
    clearDraft(NEW_MAKER_DRAFT_KEY);
    vi.unstubAllGlobals();
  });
  it('keeps the original draft and returns a replaced quick action to it', async () => {
    vi.useFakeTimers();
    drafts.current = original;
    applyScreenshotComposeRequest(request('a'), vi.fn(), '/');
    expect(drafts.current).toEqual(original);
    expect(peekComposerSubmitRequest(NEW_MAKER_DRAFT_KEY)?.payload?.attachments.map((file) => file.url)).toEqual(['image:a']);
    applyScreenshotComposeRequest(request('b'), vi.fn(), '/');
    await vi.advanceTimersByTimeAsync(500);
    expect(JSON.stringify(drafts.current?.text)).toContain('my original draft');
    expect(drafts.current?.attachments.map((file) => file.url)).toEqual(['image:a']);
    const submit = takeComposerSubmitRequest(NEW_MAKER_DRAFT_KEY);
    expect(submit?.payload?.attachments.map((file) => file.url)).toEqual(['image:b']);
  });
  it('adds an expired quick action to the latest draft without restoring stale content', async () => {
    vi.useFakeTimers();
    drafts.current = original;
    applyScreenshotComposeRequest(request('c'), vi.fn(), '/');
    const edited: ComposerDraft = {
      text: {
        type: 'doc',
        content: [{ type: 'paragraph', content: [{ type: 'text', text: 'new typing' }] }],
      },
      attachments: [],
    };
    drafts.current = edited;
    await vi.advanceTimersByTimeAsync(10_000);
    expect(drafts.current).toEqual(edited);
    await vi.advanceTimersByTimeAsync(20_000);
    const text = JSON.stringify(drafts.current?.text);
    expect(text).toContain('new typing');
    expect(text).toContain('Detect the languages in this screenshot');
    expect(drafts.current?.attachments.map((file) => file.url)).toEqual(['image:c']);
    expect(JSON.stringify(drafts.current)).not.toContain('my original draft');
  });
  it('preserves ask attachments alongside an outstanding automatic action', async () => {
    vi.useFakeTimers();
    drafts.current = original;
    applyScreenshotComposeRequest(request('d'), vi.fn(), '/');
    applyScreenshotComposeRequest(request('e', 'ask'), vi.fn(), '/');
    await vi.advanceTimersByTimeAsync(30_000);
    expect(JSON.stringify(drafts.current)).toContain('my original draft');
    expect(drafts.current?.attachments.map((file) => file.url)).toEqual(['image:d', 'image:e']);
    expect(takeComposerSubmitRequest(NEW_MAKER_DRAFT_KEY)).toBeNull();
  });
  it('keeps the creator skill intent and pending plugin when a screenshot is added for a question', () => {
    const intent = { name: 'cindy-theme-creator', commandName: 'cindy:cindy-theme-creator' };
    const text = plainTextToTiptapDoc('/cindy:cindy-theme-creator make it warmer');
    drafts.current = { text, attachments: [], builtInSkillIntent: intent, pendingGhostId: 'plugin-1' };
    applyScreenshotComposeRequest(request('ask-intent', 'ask'), vi.fn(), '/');
    expect(drafts.current).toMatchObject({ text, builtInSkillIntent: intent, pendingGhostId: 'plugin-1', focusAtEnd: true });
    expect(drafts.current?.attachments.map((file) => file.url)).toEqual(['image:ask-intent']);
  });
  it.each(['generation', 'account', 'discard'] as const)('preserves owner and discard boundaries after %s', async (change) => {
    drafts.current = original;
    applyScreenshotComposeRequest(request('recovery'), vi.fn(), '/');
    if (change === 'account') {
      setDataOwnerGeneration('owner-b', 2);
      setComposerDraftOwner('owner-b');
      drafts.current = { text: null, attachments: [] };
    } else if (change === 'discard') discardDraft(NEW_MAKER_DRAFT_KEY);
    else {
      setDataOwnerGeneration('owner-a', 2);
    }
    await vi.advanceTimersByTimeAsync(500);
    if (change === 'account') {
      expect(peekComposerSubmitRequest(NEW_MAKER_DRAFT_KEY)).toBeNull();
      expect(drafts.current).toEqual({ text: null, attachments: [] });
      clearDraft(NEW_MAKER_DRAFT_KEY);
      setComposerDraftOwner('owner-a');
    } else if (change === 'generation') {
      expect(peekComposerSubmitRequest(NEW_MAKER_DRAFT_KEY)).toBeNull();
    }
    if (change === 'discard') {
      await vi.advanceTimersByTimeAsync(30_000);
      expect(drafts.current).toBeUndefined();
    } else {
      expect(JSON.stringify(drafts.current)).toContain('my original draft');
      expect(drafts.current?.attachments.map((file) => file.url)).toEqual(['image:recovery']);
    }
  });
  it('drops a taken screenshot delivered after the renderer owner changes', () => {
    drafts.current = original;
    setDataOwnerGeneration('owner-b', 2);
    const navigate = vi.fn();
    applyScreenshotComposeRequest(request('stale'), navigate, '/');
    expect(drafts.current).toEqual(original);
    expect(navigate).not.toHaveBeenCalled();
    expect(takeComposerSubmitRequest(NEW_MAKER_DRAFT_KEY)).toBeNull();
  });
  it.each([
    ['ja', undefined],
    ['ko', 'fr'],
    ['en', 'zh-TW'],
  ] as const)('sends the selected target with UI %s and override %s', async (locale, target) => {
    await i18n.changeLanguage(locale);
    i18n.resolvedLanguage = locale;
    applyScreenshotComposeRequest({ ...request('language'), translationLanguage: target }, vi.fn(), '/');
    const submit = takeComposerSubmitRequest(NEW_MAKER_DRAFT_KEY);
    const text = submit?.payload?.text;
    const tag = target === 'zh-TW' ? 'zh-Hant' : target ?? locale;
    expect(text).toContain(new Intl.DisplayNames([locale], { type: 'language' }).of(tag));
    expect(text).toContain('mixed-language');
    expect(text).not.toContain('{{language}}');
    expect(submit?.payload?.attachments[0].url).toBe('image:language');
    expect(drafts.current).toBeUndefined();
    await i18n.changeLanguage('en');
  });
  it.each([
    ['pt-BR', 'pt-BR'], ['pt-PT', 'pt-PT'], ['de', 'de'],
    ['zh-Hans-x-lzh', 'zh-CN'], ['zh-Hant-x-lzh', 'zh-TW'],
  ] as const)('resolves the screenshot target for UI %s', async (locale, expected) => {
    expect(resolveScreenshotTranslationLanguage('ui', locale)).toBe(expected);
    await i18n.changeLanguage(locale);
    i18n.resolvedLanguage = locale;
    applyScreenshotComposeRequest(request('expanded-language'), vi.fn(), '/');
    const submit = takeComposerSubmitRequest(NEW_MAKER_DRAFT_KEY);
    expect(submit?.payload?.text).toBeTruthy();
    expect(submit?.payload?.text).not.toContain('{{language}}');
    expect(submit?.payload.attachments.map((file) => file.url)).toEqual(['image:expanded-language']);
    expect(drafts.current).toBeUndefined();
    await i18n.changeLanguage('en');
  });

  const composer = (visible: boolean, parent: FakeElement | null = null) => {
    const element = fakeElement({ visible, parent });
    return () => element as unknown as HTMLElement;
  };
  it.each([
    ['composer target', { draftKey: 'task-a' }, [], '/settings', 'task-a', null],
    ['queue edit', undefined, [['task-b', false], ['queue-edit:task-b:c1', true]], '/cc-agent/task-b', 'queue-edit:task-b:c1', null],
    ['buddy task', undefined, [['task-c', true]], '/bots/bot-1/session/task-c', 'task-c', null],
    ['no visible', undefined, [['task-hidden', false]], '/settings', NEW_MAKER_DRAFT_KEY, '/cc-agent/new'],
  ] as const)('adds the screenshot to the %s input box', (_case, target, composers, pathname, draftKey, route) => {
    for (const [key, visible] of composers) register(key, composer(visible));
    saveDraft(draftKey, original);
    const navigate = vi.fn();
    applyScreenshotComposeRequest({ ...request('attach', 'attach'), ...(target ? { target } : {}) }, navigate, pathname);
    const draft = getDraft(draftKey);
    expect(JSON.stringify(draft?.text)).toContain('my original draft');
    expect(draft?.attachments.map((file) => file.url)).toEqual(['image:attach']);
    expect(takeComposerSubmitRequest(draftKey)).toBeNull();
    for (const [key] of composers) if (key !== draftKey) expect(getDraft(key)).toBeUndefined();
    if (route) expect(navigate).toHaveBeenCalledWith(route, { state: { workspacePrompt: 'generic' } });
    else expect(navigate).not.toHaveBeenCalled();
    clearDraft(draftKey);
  });

  it('skips a composer clipped away by a zero-width layout container', () => {
    const clipped = fakeElement({ width: 0, overflow: 'hidden' });
    register('side-chat', composer(true));
    register('task-main', composer(true, clipped));
    const navigate = vi.fn();
    applyScreenshotComposeRequest(request('clip', 'attach'), navigate, '/cc-agent/task-main');
    expect(getDraft('side-chat')?.attachments.map((file) => file.url)).toEqual(['image:clip']);
    expect(getDraft('task-main')).toBeUndefined();
    expect(navigate).not.toHaveBeenCalled();
  });

  it('prefers the composer the user actually focused over a later registration', () => {
    const paneA = composer(true);
    register('task-a', paneA);
    focusin?.({ target: fakeElement({ parent: paneA() as unknown as FakeElement }) } as unknown as FocusEvent);
    const paneB = composer(true);
    register('task-b', paneB);
    applyScreenshotComposeRequest(request('focus-a', 'attach'), vi.fn(), '/cc-agent/task-a');
    expect(getDraft('task-a')?.attachments.map((file) => file.url)).toEqual(['image:focus-a']);
    expect(getDraft('task-b')).toBeUndefined();
    focusin?.({ target: paneB() } as unknown as FocusEvent);
    applyScreenshotComposeRequest(request('focus-b', 'attach'), vi.fn(), '/cc-agent/task-b');
    expect(getDraft('task-b')?.attachments.map((file) => file.url)).toEqual(['image:focus-b']);
  });

  it('cancels a pending quick-action send before adding a screenshot', () => {
    applyScreenshotComposeRequest(request('pending'), vi.fn(), '/cc-agent/new');
    applyScreenshotComposeRequest(request('added', 'attach'), vi.fn(), '/cc-agent/new');
    expect(takeComposerSubmitRequest(NEW_MAKER_DRAFT_KEY)).toBeNull();
    expect(drafts.current?.attachments.map((file) => file.url)).toEqual(['image:pending', 'image:added']);
  });

  it('credits focus a composer already holds when it registers', () => {
    const paneA = composer(true);
    register('task-a', paneA);
    focusin?.({ target: paneA() } as unknown as FocusEvent);
    const paneB = composer(true);
    (document as unknown as { activeElement: unknown }).activeElement = fakeElement({ parent: paneB() as unknown as FakeElement });
    register('task-b', paneB);
    applyScreenshotComposeRequest(request('held', 'attach'), vi.fn(), '/cc-agent/task-b');
    expect(getDraft('task-b')?.attachments.map((file) => file.url)).toEqual(['image:held']);
    expect(getDraft('task-a')).toBeUndefined();
  });

  it('holds a screenshot while the new-task composer hands off its first message', async () => {
    const disposeNew = register(NEW_MAKER_DRAFT_KEY, composer(true), () => true);
    saveDraft(NEW_MAKER_DRAFT_KEY, original);
    const navigate = vi.fn();
    applyScreenshotComposeRequest(request('handoff', 'attach'), navigate, '/cc-agent/new');
    expect(drafts.current?.attachments).toEqual([]);
    clearDraft(NEW_MAKER_DRAFT_KEY);
    disposeNew();
    register('task-new', composer(true));
    await vi.advanceTimersByTimeAsync(1_000);
    expect(getDraft('task-new')?.attachments.map((file) => file.url)).toEqual(['image:handoff']);
    expect(drafts.current).toBeUndefined();
    expect(navigate).not.toHaveBeenCalled();
  });

  it('adds the held screenshot to the same composer once its send lock releases', async () => {
    let locked = true;
    register('task-a', composer(true), () => locked);
    applyScreenshotComposeRequest(request('unlock', 'attach'), vi.fn(), '/cc-agent/task-a');
    await vi.advanceTimersByTimeAsync(1_000);
    expect(getDraft('task-a')).toBeUndefined();
    locked = false;
    await vi.advanceTimersByTimeAsync(1_000);
    expect(getDraft('task-a')?.attachments.map((file) => file.url)).toEqual(['image:unlock']);
  });

  it('writes to the remote new-task draft key and passes restore state when last created workspace is remote', () => {
    const remoteKey = remoteNewMakerDraftKey('remote-dev-9');
    const token = beginPendingCreatedTaskWorkspace('owner-a', {
      deviceId: 'remote-dev-9',
      deviceName: 'Remote Dev 9',
      remoteHostId: null,
      workingDir: '/srv/work',
    });
    const navigate = vi.fn();
    try {
      applyScreenshotComposeRequest(request('remote-shot', 'translate'), navigate, '/settings');
      expect(getDraft(remoteKey)).toBeUndefined();
      const submit = takeComposerSubmitRequest(remoteKey);
      expect(submit?.payload?.attachments.map((file) => file.url)).toEqual(['image:remote-shot']);
      expect(navigate).toHaveBeenCalledWith('/cc-agent/new', {
        state: { workspacePrompt: 'generic', restoreLastCreatedWorkspace: true },
      });
    } finally {
      endPendingCreatedTaskWorkspace(token);
      resetPendingCreatedTaskWorkspacesForTests();
      clearDraft(remoteKey);
    }
  });
});
