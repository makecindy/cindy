// @vitest-environment jsdom
import { act, cleanup, fireEvent, render, screen } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { createElement, useRef } from 'react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

vi.mock('react-i18next', async (original) => ({
  ...await original<typeof import('react-i18next')>(),
  useTranslation: () => ({ t: (key: string) => key }),
}));

import { MermaidSourceEditorHost } from '@/components/markdown/MermaidSourceEditor';
import { MERMAID_EDIT_EVENT } from '@/components/markdown/markdownMermaidLivePreview';
import { AskUserQuestionPrompt } from '@/components/new-chat/AskUserQuestionPrompt';
import { PermissionPrompt } from '@/components/new-chat/PermissionPrompt';
import { PlanActionCard } from '@/components/new-chat/PlanActionCard';
import { editableTargetConsumesKey, shouldCardShortcutYield } from '@/lib/editableKeyboardTarget';
import type { PendingPermission } from '@/lib/makerChatStore';

afterEach(cleanup);

function Elsewhere() {
  return createElement(
    'div',
    null,
    createElement('input', {'aria-label': 'sidebar-search'}),
    createElement('div', {role: 'menu'}, createElement('div', {role: 'menuitem', tabIndex: -1}, 'Rename')),
    createElement('button', {type: 'button'}, 'toolbar'),
  );
}

function keyOn(target: Element, key: string, init: KeyboardEventInit = {}) {
  fireEvent.keyDown(target, {key, ...init});
}

describe('shouldCardShortcutYield', () => {
  let owner: HTMLDivElement;
  let ownButton: HTMLButtonElement;
  beforeEach(() => {
    document.body.innerHTML = '';
    owner = document.createElement('div');
    ownButton = document.createElement('button');
    owner.append(ownButton);
    document.body.append(owner);
  });
  const event = (target: EventTarget, init: KeyboardEventInit = {}) => {
    const e = new KeyboardEvent('keydown', {key: 'Enter', bubbles: true, cancelable: true, ...init});
    Object.defineProperty(e, 'target', {value: target});
    return e;
  };

  it('无人认领的按键不让位', () => {
    expect(shouldCardShortcutYield(event(document.body), 'activate', owner)).toBe(false);
    expect(shouldCardShortcutYield(event(document.body, {key: 'Escape'}), 'dismiss', owner)).toBe(false);
  });

  it('已被处理或输入法组字中的按键让位', () => {
    const handled = event(document.body);
    handled.preventDefault();
    expect(shouldCardShortcutYield(handled, 'activate', owner)).toBe(true);
    expect(shouldCardShortcutYield(event(document.body, {isComposing: true}), 'activate', owner)).toBe(true);
  });

  it('卡片自己的按钮：普通回车让给按钮激活，带修饰键的回车仍归卡片', () => {
    expect(shouldCardShortcutYield(event(ownButton), 'activate', owner)).toBe(true);
    expect(shouldCardShortcutYield(event(ownButton), 'modifiedActivate', owner)).toBe(false);
    expect(shouldCardShortcutYield(event(ownButton, {key: 'Escape'}), 'dismiss', owner)).toBe(false);
    expect(shouldCardShortcutYield(event(ownButton, {key: '1'}), 'character', owner)).toBe(false);
  });

  it('卡片外的控件与浮层一律让位', () => {
    const menu = document.createElement('div');
    menu.setAttribute('role', 'menu');
    const plain = document.createElement('div');
    menu.append(plain);
    const outsideButton = document.createElement('button');
    document.body.append(menu, outsideButton);
    expect(shouldCardShortcutYield(event(plain, {key: 'Escape'}), 'dismiss', owner)).toBe(true);
    expect(shouldCardShortcutYield(event(outsideButton, {key: 'Escape'}), 'dismiss', owner)).toBe(true);
    expect(shouldCardShortcutYield(event(outsideButton, {key: '1'}), 'character', owner)).toBe(true);
  });
});

describe('editableTargetConsumesKey', () => {
  const input = (type: string) => Object.assign(document.createElement('input'), {type});
  it.each([
    ['text input', input('text'), ['a', 'Escape', 'PageUp', ' ', 'ArrowUp'], []],
    ['textarea', document.createElement('textarea'), ['Escape', 'Home'], []],
    ['checkbox', input('checkbox'), [' '], ['Escape', 'a', 'PageUp', 'ArrowUp', 'Home', 'End']],
    ['radio', input('radio'), [' ', 'ArrowUp', 'ArrowDown'], ['Escape', 'PageUp', 'Home']],
    ['button', document.createElement('button'), [], [' ', 'Escape', 'PageUp']],
  ] as const)('%s', (_name, target, consumed, released) => {
    for (const key of consumed) expect(editableTargetConsumesKey(target, key), key).toBe(true);
    for (const key of released) expect(editableTargetConsumesKey(target, key), key).toBe(false);
  });
});

function permission(suggestions?: unknown[]): PendingPermission {
  return {
    requestId: 'req-1',
    toolName: 'Bash',
    input: {command: 'ls'},
    ...(suggestions ? {suggestions} : {}),
  };
}

describe('PermissionPrompt 快捷键不替用户误批', () => {
  it.each([
    ['Enter', {}], ['Enter', { ctrlKey: true }], ['Enter', { metaKey: true }], ['Escape', {}],
  ] as const)('换卡后按住 %s %j 不会继续处理下一项', (key, modifiers) => {
    const onRespond = vi.fn();
    const card = (requestId: string) => createElement(PermissionPrompt, {
      permission: { ...permission([{ destination: 'session' }]), requestId }, onRespond,
    });
    const { rerender } = render(card('b'));
    keyOn(document.body, key, modifiers);
    expect(onRespond).toHaveBeenCalledTimes(1);
    rerender(card('a'));
    keyOn(document.body, key, { ...modifiers, repeat: true });
    expect(onRespond).toHaveBeenCalledTimes(1);
    keyOn(document.body, key, modifiers);
    expect(onRespond).toHaveBeenCalledTimes(2);
  });

  it.each(['deny', 'allowOnce'])('鼠标按下后换卡，松开时不会点击下一项的 %s 按钮', async (name) => {
    const user = userEvent.setup();
    const onRespond = vi.fn();
    const card = (requestId: string) => createElement(PermissionPrompt, {
      permission: { ...permission(), requestId }, onRespond,
    });
    const { rerender } = render(card('b'));
    const action = () => screen.getByRole('button', { name: new RegExp(name) });
    const before = action();
    await user.pointer({ target: before, keys: '[MouseLeft>]' });
    rerender(card('a'));
    expect(action()).not.toBe(before);
    await user.pointer({ target: action(), keys: '[/MouseLeft]' });
    expect(onRespond).not.toHaveBeenCalled();
    await user.click(action());
    expect(onRespond).toHaveBeenCalledOnce();
  });

  it.each(['Bash', 'mcp_url'])('焦点留在拒绝按钮时，切到 %s 后按回车仍然拒绝新请求', async (toolName) => {
    const user = userEvent.setup();
    const respond = vi.fn();
    const card = (requestId: string) => createElement(PermissionPrompt, {
      permission: { ...permission(), requestId, ...(requestId === 'b' ? { toolName, input: { url: 'https://example.org' } } : {}) },
      onRespond: (result) => respond(requestId, result),
    });
    const { rerender } = render(card('a'));
    const deny = screen.getByRole('button', { name: /agentIsland\.native\.deny/ });
    deny.focus();
    rerender(card('b'));
    expect(document.activeElement).toBe(deny);
    await user.keyboard('{Enter}');
    expect(respond).toHaveBeenCalledExactlyOnceWith('b', expect.objectContaining({ behavior: 'deny' }));
  });

  it('按住空格时换卡，松开时不会激活新请求', async () => {
    const user = userEvent.setup();
    const onRespond = vi.fn();
    const card = (requestId: string) => createElement(PermissionPrompt, {
      permission: { ...permission(), requestId }, onRespond,
    });
    const { rerender } = render(card('a'));
    const allow = () => screen.getByRole('button', { name: /agentIsland\.native\.allowOnce/ });
    allow().focus();
    await user.keyboard('[Space>]');
    rerender(card('b'));
    await user.keyboard('[/Space]');
    expect(onRespond).not.toHaveBeenCalled();
    allow().focus();
    await user.keyboard('[Space]');
    expect(onRespond).toHaveBeenCalledExactlyOnceWith({ behavior: 'allow' });
  });

  it('拖出卡片松开鼠标后，切换请求保留重新选中的拒绝按钮', async () => {
    const user = userEvent.setup();
    const onRespond = vi.fn();
    const card = (requestId: string) => createElement(PermissionPrompt, {
      permission: { ...permission(), requestId }, onRespond,
    });
    const { rerender } = render(card('a'));
    const allow = screen.getByRole('button', { name: /agentIsland\.native\.allowOnce/ });
    await user.pointer([{ target: allow, keys: '[MouseLeft>]' }, { target: document.body, keys: '[/MouseLeft]' }]);
    const deny = screen.getByRole('button', { name: /agentIsland\.native\.deny/ });
    deny.focus();
    rerender(card('b'));
    expect(document.activeElement).toBe(deny);
    await user.keyboard('{Enter}');
    expect(onRespond).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ behavior: 'deny' }));
  });

  it('焦点在「拒绝」上按回车，由按钮原生激活并执行拒绝', async () => {
    const user = userEvent.setup();
    const onRespond = vi.fn();
    render(createElement(PermissionPrompt, {permission: permission(), onRespond}));
    const deny = screen.getByRole('button', {name: /agentIsland\.native\.deny/});
    deny.focus();
    await user.keyboard('{Enter}');
    expect(onRespond).toHaveBeenCalledWith({
      behavior: 'deny',
      message: 'User denied',
      decisionClassification: 'user_reject',
    });
  });

  it('焦点在卡片按钮上按 Ctrl/⌘+Enter，仍执行本对话都允许', () => {
    const onRespond = vi.fn();
    render(
      createElement(PermissionPrompt, {
        permission: permission([
          {
            type: 'addRules',
            rules: [{ toolName: 'Bash', ruleContent: 'curl:*' }],
            behavior: 'allow',
            destination: 'session',
          },
        ]),
        onRespond,
      }),
    );
    const deny = screen.getByRole('button', { name: /agentIsland\.native\.deny/ });
    const allowOnce = screen.getByRole('button', { name: /agentIsland\.native\.allowOnce/ });

    deny.focus();
    keyOn(deny, 'Enter', { ctrlKey: true });
    expect(onRespond).toHaveBeenLastCalledWith(
      expect.objectContaining({ decisionClassification: 'user_permanent' }),
    );

    onRespond.mockClear();
    allowOnce.focus();
    keyOn(allowOnce, 'Enter', { metaKey: true });
    expect(onRespond).toHaveBeenLastCalledWith(
      expect.objectContaining({ decisionClassification: 'user_permanent' }),
    );
  });

  it('在卡片外的菜单里按 Esc 关菜单，不会顺带拒绝', () => {
    const onRespond = vi.fn();
    render(createElement('div', null, createElement(Elsewhere), createElement(PermissionPrompt, {permission: permission(), onRespond})));
    keyOn(screen.getByRole('menuitem'), 'Escape');
    keyOn(screen.getByRole('menuitem'), 'Enter');
    expect(onRespond).not.toHaveBeenCalled();
  });

  it('焦点不在任何控件上时，回车仍是「允许一次」、Esc 仍是拒绝', () => {
    const onRespond = vi.fn();
    render(createElement(PermissionPrompt, {permission: permission(), onRespond}));
    keyOn(document.body, 'Enter');
    expect(onRespond).toHaveBeenLastCalledWith({behavior: 'allow'});
    keyOn(document.body, 'Escape');
    expect(onRespond).toHaveBeenLastCalledWith(expect.objectContaining({behavior: 'deny'}));
  });
});

describe('PlanActionCard 快捷键不跟着菜单一起触发', () => {
  it('在菜单里用回车选项、用 Esc 关菜单，不会批准或取消计划', () => {
    const onRespond = vi.fn();
    const onCancel = vi.fn();
    render(createElement('div', null, createElement(Elsewhere), createElement(PlanActionCard, {requestId: 'p1', onRespond, onCancel})));
    keyOn(screen.getByRole('menuitem'), 'Enter');
    keyOn(screen.getByRole('menuitem'), 'Escape');
    keyOn(screen.getByText('toolbar'), 'Escape');
    expect(onRespond).not.toHaveBeenCalled();
    expect(onCancel).not.toHaveBeenCalled();
  });

  it('焦点不在任何控件上时，回车仍批准计划', () => {
    const onRespond = vi.fn();
    render(createElement(PlanActionCard, {requestId: 'p2', onRespond, onCancel: vi.fn()}));
    keyOn(document.body, 'Enter');
    expect(onRespond).toHaveBeenCalledWith('p2', true);
  });

  it.each(['Enter', 'Escape'])('处理完权限确认后仍按住 %s，不会处理随后出现的计划，松开再按才生效', (key) => {
    const onPermission = vi.fn();
    const onRespond = vi.fn();
    const onCancel = vi.fn();
    const { rerender } = render(createElement(PermissionPrompt, {permission: permission(), onRespond: onPermission}));
    keyOn(document.body, key);
    expect(onPermission).toHaveBeenCalledOnce();
    rerender(createElement(PlanActionCard, {requestId: 'p3', onRespond, onCancel}));
    keyOn(document.body, key, {repeat: true});
    expect(onRespond).not.toHaveBeenCalled();
    expect(onCancel).not.toHaveBeenCalled();
    keyOn(document.body, key);
    if (key === 'Enter') expect(onRespond).toHaveBeenCalledExactlyOnceWith('p3', true);
    else expect(onCancel).toHaveBeenCalledExactlyOnceWith('p3');
  });

  const feedbackInput = () => screen.queryByRole('textbox') as HTMLTextAreaElement | null;
  const openFeedback = () => fireEvent.click(screen.getByText('newChat.planReview.feedbackPlaceholder'));

  it('按住 Esc 退出反馈框后，不会接着取消计划', () => {
    const onCancel = vi.fn();
    render(createElement(PlanActionCard, {requestId: 'p4', onRespond: vi.fn(), onCancel}));
    openFeedback();
    keyOn(feedbackInput()!, 'Escape');
    expect(feedbackInput()).toBeNull();
    keyOn(document.body, 'Escape', {repeat: true});
    expect(onCancel).not.toHaveBeenCalled();
    keyOn(document.body, 'Escape');
    expect(onCancel).toHaveBeenCalledExactlyOnceWith('p4');
  });

  it('按住回车打开反馈框时，不会直接发出已有批注', () => {
    const onRespond = vi.fn();
    render(createElement(PlanActionCard, {
      requestId: 'p5', onRespond, onCancel: vi.fn(),
      annotations: [{id: 'a1', quote: 'step', comment: 'why'}],
    }));
    openFeedback();
    expect(fireEvent.keyDown(feedbackInput()!, {key: 'Enter', repeat: true})).toBe(false);
    expect(onRespond).not.toHaveBeenCalled();
    keyOn(feedbackInput()!, 'Enter');
    expect(onRespond).toHaveBeenCalledExactlyOnceWith('p5', false, expect.stringContaining('why'));
  });

  it('反馈框忽略按住 Esc 的重复按键，保留已写内容', () => {
    render(createElement(PlanActionCard, {requestId: 'p6', onRespond: vi.fn(), onCancel: vi.fn()}));
    openFeedback();
    fireEvent.change(feedbackInput()!, {target: {value: 'draft'}});
    keyOn(feedbackInput()!, 'Escape', {repeat: true});
    expect(feedbackInput()?.value).toBe('draft');
    keyOn(feedbackInput()!, 'Escape');
    expect(feedbackInput()).toBeNull();
  });
});

describe('AskUserQuestionPrompt 数字键只在无人认领时作答', () => {
  function renderAsk(onAnswer = vi.fn(), multiSelect = false) {
    render(createElement('div', null, createElement(Elsewhere), createElement(AskUserQuestionPrompt, {
      sessionId: 's1',
      pending: {requestId: 'q1', questions: [{question: 'Which?', multiSelect, options: [{label: 'A'}, {label: 'B'}]}]},
      onAnswer,
      viewerState: 'expanded',
      onViewerStateChange: () => {},
      draft: null,
      onDraftChange: () => {},
    })));
    return onAnswer;
  }

  it('在别处的输入框里打数字、在菜单里按 Esc，不会作答或跳过', () => {
    const onAnswer = renderAsk();
    keyOn(screen.getByLabelText('sidebar-search'), '1');
    keyOn(screen.getByRole('menuitem'), 'Escape');
    expect(onAnswer).not.toHaveBeenCalled();
  });

  it('焦点不在任何控件上时，数字键仍选中对应选项', () => {
    const onAnswer = renderAsk();
    keyOn(document.body, '2');
    expect(onAnswer).toHaveBeenCalledWith('q1', {'Which?': 'B'});
  });

  it('多选项是原生复选框：焦点停在选项上时，数字键仍切换选项、Esc 仍跳过', () => {
    const onAnswer = renderAsk(vi.fn(), true);
    const [first, second] = screen.getAllByRole('checkbox') as HTMLInputElement[];
    first.focus();
    keyOn(first, '2');
    expect(second.checked).toBe(true);
    keyOn(first, 'Escape');
    expect(onAnswer).toHaveBeenCalled();
  });
});

describe('MermaidSourceEditor 点遮罩不丢草稿', () => {
  it('点遮罩不关闭，取消按钮仍可关闭', () => {
    vi.useFakeTimers();
    try {
      const applyEdit = vi.fn(() => 'applied' as const);
      function ScopedEditorHost() {
        const root = useRef<HTMLDivElement>(null);
        return createElement('div', {ref: root, 'data-testid': 'mermaid-file-body'},
          createElement(MermaidSourceEditorHost, {scopeRef: root}));
      }
      render(createElement(ScopedEditorHost));
      act(() => {
        screen.getByTestId('mermaid-file-body').dispatchEvent(new CustomEvent(MERMAID_EDIT_EVENT, {
          detail: {source: 'graph TD', applyEdit}, bubbles: true,
        }));
      });
      const textarea = screen.getByRole('dialog').querySelector('textarea')!;
      fireEvent.change(textarea, {target: {value: 'graph LR'}});
      const scrim = screen.getByRole('dialog').previousElementSibling as HTMLElement;
      fireEvent.click(scrim);
      act(() => { vi.advanceTimersByTime(500); });
      expect(screen.getByRole('dialog').querySelector('textarea')!.value).toBe('graph LR');

      fireEvent.click(screen.getByText('ccAgent.workdirBrowse.mermaidEditor.cancel'));
      act(() => { vi.advanceTimersByTime(500); });
      expect(screen.queryByRole('dialog')).toBeNull();
      expect(applyEdit).not.toHaveBeenCalled();
    } finally {
      vi.useRealTimers();
    }
  });
});
