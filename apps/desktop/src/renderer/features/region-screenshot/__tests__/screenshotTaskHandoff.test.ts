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
import { getDraft, saveDraft, clearDraft, discardDraft, setComposerDraftOwner } from '@/lib/composerDraftStore';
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
import { NEW_MAKER_DRAFT_KEY } from '@/features/cc-agent/newMakerDraftKeys';
import { takeComposerSubmitRequest } from '@/lib/composerActionsBus';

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
/** 只模拟可见性与布局盒: CSS 可见性、矩形、裁切祖先 (overflow) 与包含关系。 */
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

// 测试价值：生产 applyScreenshotComposeRequest 保护连续 AI 操作和恢复期间的新输入。
// 既有 bus 测试只验证一次性消费，不验证草稿；最小失败输入为两次动作、清空、推进 500ms。
// tier: unit，使用真实进程内草稿存储；不启动编辑器或真实发送。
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
  it('retains the original draft across consecutive quick actions', async () => {
    vi.useFakeTimers();
    drafts.current = original;
    applyScreenshotComposeRequest(request('a'), vi.fn(), '/');
    applyScreenshotComposeRequest(request('b'), vi.fn(), '/');
    await vi.advanceTimersByTimeAsync(500);
    drafts.current = undefined;
    await vi.advanceTimersByTimeAsync(500);
    expect(JSON.stringify(drafts.current)).toContain('my original draft');
  });
  it('merges the original with text entered after a successful send', async () => {
    vi.useFakeTimers();
    drafts.current = original;
    applyScreenshotComposeRequest(request('c'), vi.fn(), '/');
    drafts.current = {
      text: {
        type: 'doc',
        content: [{ type: 'paragraph', content: [{ type: 'text', text: 'new typing' }] }],
      },
      attachments: [],
    };
    await vi.advanceTimersByTimeAsync(500);
    expect(JSON.stringify(drafts.current)).toContain('my original draft');
    expect(JSON.stringify(drafts.current)).toContain('new typing');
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
  // Unit: same-owner generation bumps retain drafts; account switches restore only
  // the captured namespace. Real draft storage also protects explicitly discarded input.
  it.each(['generation', 'account', 'discard'] as const)('preserves recovery boundaries after %s', async (change) => {
    drafts.current = original;
    applyScreenshotComposeRequest(request('recovery'), vi.fn(), '/');
    if (change === 'account') {
      setDataOwnerGeneration('owner-b', 2);
      setComposerDraftOwner('owner-b');
      drafts.current = { text: null, attachments: [] };
    } else if (change === 'discard') discardDraft(NEW_MAKER_DRAFT_KEY);
    else {
      setDataOwnerGeneration('owner-a', 2);
      clearDraft(NEW_MAKER_DRAFT_KEY);
    }
    await vi.advanceTimersByTimeAsync(500);
    if (change === 'account') {
      expect(drafts.current).toEqual({ text: null, attachments: [] });
      clearDraft(NEW_MAKER_DRAFT_KEY);
      setComposerDraftOwner('owner-a');
    }
    if (change === 'discard') expect(drafts.current).toBeUndefined();
    else expect(JSON.stringify(drafts.current)).toContain('my original draft');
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
  // User requirement: UI language by default, with explicit multilingual override.
  // Existing cases only check draft retention. Minimum input: Japanese UI or French target.
  // Unit: assert the actual draft and submit request, not just translator calls.
  it.each([
    ['ja', undefined],
    ['ko', 'fr'],
    ['en', 'zh-TW'],
  ] as const)('sends the selected target with UI %s and override %s', async (locale, target) => {
    await i18n.changeLanguage(locale);
    // Fallback resources are English, while the active UI locale is under test.
    i18n.resolvedLanguage = locale;
    applyScreenshotComposeRequest({ ...request('language'), translationLanguage: target }, vi.fn(), '/');
    const text = JSON.stringify(drafts.current?.text);
    // Language display names are localized to the UI locale.
    const tag = target === 'zh-TW' ? 'zh-Hant' : target ?? locale;
    expect(text).toContain(new Intl.DisplayNames([locale], { type: 'language' }).of(tag));
    expect(text).toContain('mixed-language');
    expect(text).not.toContain('{{language}}');
    expect(drafts.current?.attachments[0].url).toBe('image:language');
    expect(takeComposerSubmitRequest(NEW_MAKER_DRAFT_KEY)?.attachmentUrl).toBe('image:language');
    await i18n.changeLanguage('en');
  });
  // The expanded UI catalogue includes Portuguese variants and classical editions.
  // The actual handoff must keep a valid target; classical UI uses its modern base.
  it.each([
    ['pt-BR', 'pt-BR'], ['pt-PT', 'pt-PT'], ['de', 'de'],
    ['zh-Hans-x-lzh', 'zh-CN'], ['zh-Hant-x-lzh', 'zh-TW'],
  ] as const)('resolves the screenshot target for UI %s', async (locale, expected) => {
    expect(resolveScreenshotTranslationLanguage('ui', locale)).toBe(expected);
    await i18n.changeLanguage(locale);
    i18n.resolvedLanguage = locale;
    applyScreenshotComposeRequest(request('expanded-language'), vi.fn(), '/');
    expect(JSON.stringify(drafts.current?.text)).not.toContain('{{language}}');
    expect(takeComposerSubmitRequest(NEW_MAKER_DRAFT_KEY)?.attachmentUrl).toBe('image:expanded-language');
    await i18n.changeLanguage('en');
  });

  // 用户需求：截图「添加到输入框」回到发起的输入框或此刻可见的输入框，不开新任务也不发送。
  // 评审指出按路由推断会漏掉排队消息编辑（queue-edit:* 草稿）与伙伴任务页（/bots/.../session/...）；
  // 最小失败输入为：可见输入框用 queue-edit 键、伙伴页路由、只有隐藏的保活输入框。
  // tier: unit，使用真实进程内草稿存储与真实输入框登记表；输入框元素只模拟可见性。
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
    if (route) expect(navigate).toHaveBeenCalledWith(route);
    else expect(navigate).not.toHaveBeenCalled();
    clearDraft(draftKey);
  });

  // 评审 L7f3：独立停靠页签组撑满时聊天主区留在 `w-0 overflow-hidden` 容器里，checkVisibility 不看祖先裁切。
  // 最小失败输入：最近登记的主输入框在零宽裁切容器里，旁边撑满面板的输入框可见。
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

  // 评审 L7fy：分屏里 B 晚于 A 的聚焦才登记 (非主 pane 不 autofocus)，登记顺序不能盖过真实聚焦。
  // 最小失败输入：A 聚焦过、B 之后登记但从未聚焦。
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

  // 评审 L7fr：新任务原本没有草稿时「翻译」不进 restoreAfterSend，待发送请求只能显式取消；
  // 否则输入框发送循环会把随后「添加到输入框」的截图一起发出。最小失败输入：翻译后紧接 attach。
  it('cancels a pending quick-action send before adding a screenshot', () => {
    applyScreenshotComposeRequest(request('pending'), vi.fn(), '/cc-agent/new');
    applyScreenshotComposeRequest(request('added', 'attach'), vi.fn(), '/cc-agent/new');
    expect(takeComposerSubmitRequest(NEW_MAKER_DRAFT_KEY)).toBeNull();
    expect(drafts.current?.attachments.map((file) => file.url)).toEqual(['image:pending', 'image:added']);
  });

  // 评审 Mm04：分屏 B 的运行时身份晚到、登记前用户已点进 B；只记登记后的 focusin 会漏掉这次聚焦。
  // 最小失败输入：A 聚焦过，B 登记时 document.activeElement 已在 B 内。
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

  // 评审 Mm0w：新任务首条消息发送中 (输入框锁定)，交接会冻结已发附件并清空新任务草稿。
  // 此时「添加到输入框」若立刻写入，截图既没发出也被清掉。最小失败输入：锁定中 attach → 交接 → 新任务输入框登记。
  it('holds a screenshot while the new-task composer hands off its first message', async () => {
    const disposeNew = register(NEW_MAKER_DRAFT_KEY, composer(true), () => true);
    saveDraft(NEW_MAKER_DRAFT_KEY, original);
    const navigate = vi.fn();
    applyScreenshotComposeRequest(request('handoff', 'attach'), navigate, '/cc-agent/new');
    expect(drafts.current?.attachments).toEqual([]);
    // 交接: 草稿清空、新任务路由卸载、刚建好的任务输入框登记。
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
});
