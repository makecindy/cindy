// @vitest-environment jsdom
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { describe, expect, it } from 'vitest';

import {
  isComposerBlankPointerTarget,
  isInteractiveFocusedElement,
  resolveComposerBlankFocusIntent,
  type ComposerFocusSnapshot,
} from '../composerBlankPointerFocus';

function buildCard() {
  const outside = document.createElement('div');
  const card = document.createElement('div');

  const thumbnails = document.createElement('div');
  const thumbnail = document.createElement('img');
  thumbnail.draggable = true;
  thumbnails.append(thumbnail);

  const editorHost = document.createElement('div');
  const editor = document.createElement('div');
  editor.className = 'ProseMirror';
  const editorText = document.createElement('p');
  editorText.textContent = 'hello';
  editor.append(editorText);
  editorHost.append(editor);

  const blank = document.createElement('div');

  const toolbar = document.createElement('div');
  const button = document.createElement('button');
  const buttonIcon = document.createElement('span');
  button.append(buttonIcon);
  const roleButton = document.createElement('div');
  roleButton.setAttribute('role', 'button');
  const tabbable = document.createElement('div');
  tabbable.tabIndex = 0;
  const toolbarGap = document.createElement('div');
  toolbar.append(button, roleButton, tabbable, toolbarGap);

  const overlay = document.createElement('div');
  const overlayText = document.createElement('span');
  overlayText.textContent = 'comment preview';
  overlay.append(overlayText);

  card.append(overlay, thumbnails, editorHost, blank, toolbar);
  document.body.append(outside, card);

  card.getBoundingClientRect = () =>
    ({
      x: 0,
      y: 0,
      left: 0,
      top: 0,
      right: 420,
      bottom: 86,
      width: 420,
      height: 86,
      toJSON: () => ({}),
    }) as DOMRect;

  return {
    card,
    editor,
    editorText,
    editorHost,
    blank,
    toolbar,
    toolbarGap,
    button,
    buttonIcon,
    roleButton,
    tabbable,
    thumbnail,
    overlay,
    overlayText,
    outside,
  };
}

const INSIDE = { clientX: 210, clientY: 40 };
const ABOVE_CARD = { clientX: 210, clientY: -30 };

describe('isComposerBlankPointerTarget', () => {
  it('把卡片空白、编辑器外壳与工具栏空档判为空白', () => {
    const dom = buildCard();

    expect(isComposerBlankPointerTarget(dom.card, dom.card, dom.editor, INSIDE)).toBe(true);
    expect(isComposerBlankPointerTarget(dom.blank, dom.card, dom.editor, INSIDE)).toBe(true);
    expect(isComposerBlankPointerTarget(dom.toolbar, dom.card, dom.editor, INSIDE)).toBe(true);
    expect(isComposerBlankPointerTarget(dom.toolbarGap, dom.card, dom.editor, INSIDE)).toBe(true);
    expect(isComposerBlankPointerTarget(dom.editorHost, dom.card, dom.editor, INSIDE)).toBe(true);
  });

  it('放过编辑器自身与其内部节点,让 ProseMirror 自己定位光标', () => {
    const dom = buildCard();

    expect(isComposerBlankPointerTarget(dom.editor, dom.card, dom.editor, INSIDE)).toBe(false);
    expect(isComposerBlankPointerTarget(dom.editorText, dom.card, dom.editor, INSIDE)).toBe(false);
  });

  it('放过交互控件及其内部图标,不夺按钮的 mousedown', () => {
    const dom = buildCard();

    expect(isComposerBlankPointerTarget(dom.button, dom.card, dom.editor, INSIDE)).toBe(false);
    expect(isComposerBlankPointerTarget(dom.buttonIcon, dom.card, dom.editor, INSIDE)).toBe(false);
    expect(isComposerBlankPointerTarget(dom.roleButton, dom.card, dom.editor, INSIDE)).toBe(false);
    expect(isComposerBlankPointerTarget(dom.tabbable, dom.card, dom.editor, INSIDE)).toBe(false);
  });

  it('放过可拖拽元素,附件缩略图仍能拖动换位', () => {
    const dom = buildCard();

    expect(isComposerBlankPointerTarget(dom.thumbnail, dom.card, dom.editor, INSIDE)).toBe(false);
  });

  it('放过卡片矩形之外的悬浮预览,那里的文字仍可拖选', () => {
    const dom = buildCard();

    expect(isComposerBlankPointerTarget(dom.overlay, dom.card, dom.editor, ABOVE_CARD)).toBe(false);
    expect(isComposerBlankPointerTarget(dom.overlayText, dom.card, dom.editor, ABOVE_CARD)).toBe(
      false,
    );
    expect(isComposerBlankPointerTarget(dom.overlay, dom.card, dom.editor, INSIDE)).toBe(true);
  });

  it('卡片矩形四边之外的落点一律不算空白', () => {
    const dom = buildCard();

    expect(isComposerBlankPointerTarget(dom.blank, dom.card, dom.editor, ABOVE_CARD)).toBe(false);
    expect(
      isComposerBlankPointerTarget(dom.blank, dom.card, dom.editor, { clientX: 210, clientY: 120 }),
    ).toBe(false);
    expect(
      isComposerBlankPointerTarget(dom.blank, dom.card, dom.editor, { clientX: -5, clientY: 40 }),
    ).toBe(false);
    expect(
      isComposerBlankPointerTarget(dom.blank, dom.card, dom.editor, { clientX: 500, clientY: 40 }),
    ).toBe(false);
    expect(
      isComposerBlankPointerTarget(dom.blank, dom.card, dom.editor, { clientX: 0, clientY: 86 }),
    ).toBe(true);
  });

  it('卡片外的落点与非 Element 目标一律不算空白', () => {
    const dom = buildCard();

    expect(isComposerBlankPointerTarget(dom.outside, dom.card, dom.editor, INSIDE)).toBe(false);
    expect(isComposerBlankPointerTarget(null, dom.card, dom.editor, INSIDE)).toBe(false);
    expect(isComposerBlankPointerTarget(document, dom.card, dom.editor, INSIDE)).toBe(false);
    expect(isComposerBlankPointerTarget(window, dom.card, dom.editor, INSIDE)).toBe(false);
  });

  it('编辑器还没挂载(editorDom 为 null)时,空白判定依旧生效', () => {
    const dom = buildCard();

    expect(isComposerBlankPointerTarget(dom.blank, dom.card, null, INSIDE)).toBe(true);
    expect(isComposerBlankPointerTarget(dom.button, dom.card, null, INSIDE)).toBe(false);
  });
});

describe('isInteractiveFocusedElement', () => {
  it('认按钮 / 表单控件 / 带 href 的链接 / 可聚焦项 / ARIA 控件', () => {
    const button = document.createElement('button');
    const input = document.createElement('input');
    const select = document.createElement('select');
    const textarea = document.createElement('textarea');
    const linkWithHref = document.createElement('a');
    linkWithHref.setAttribute('href', '#');
    const tabbable = document.createElement('div');
    tabbable.tabIndex = 0;
    const switchRole = document.createElement('div');
    switchRole.setAttribute('role', 'switch');

    for (const element of [button, input, select, textarea, linkWithHref, tabbable, switchRole]) {
      expect(isInteractiveFocusedElement(element)).toBe(true);
    }
  });

  it('不认纯装饰节点、负 tabIndex 与非元素', () => {
    const plain = document.createElement('div');
    const negativeTab = document.createElement('div');
    negativeTab.tabIndex = -1;

    expect(isInteractiveFocusedElement(plain)).toBe(false);
    expect(isInteractiveFocusedElement(negativeTab)).toBe(false);
    expect(isInteractiveFocusedElement(null)).toBe(false);
    expect(isInteractiveFocusedElement(document.createTextNode('x') as unknown as Element)).toBe(
      false,
    );
  });
});

describe('resolveComposerBlankFocusIntent', () => {
  const snapshot = (patch: Partial<ComposerFocusSnapshot> = {}): ComposerFocusSnapshot => ({
    isDestroyed: false,
    isEditable: true,
    isFocused: false,
    caretAtDocStart: false,
    ...patch,
  });

  it('没焦点且光标停过位置 → 补 focus 并保留光标', () => {
    expect(resolveComposerBlankFocusIntent(snapshot())).toBe('keep-caret');
  });

  it('没焦点且光标还在文档起点(没人动过)→ 补 focus 并落到文末', () => {
    expect(resolveComposerBlankFocusIntent(snapshot({ caretAtDocStart: true }))).toBe('doc-end');
  });

  it('已经有焦点 → 什么都不做(preventDefault 已经保住光标)', () => {
    expect(resolveComposerBlankFocusIntent(snapshot({ isFocused: true }))).toBe('none');
    expect(
      resolveComposerBlankFocusIntent(snapshot({ isFocused: true, caretAtDocStart: true })),
    ).toBe('none');
  });

  it('只读态(disabled / 语音听写占用)与已销毁、未挂载 → 不抢焦点', () => {
    expect(resolveComposerBlankFocusIntent(snapshot({ isEditable: false }))).toBe('none');
    expect(
      resolveComposerBlankFocusIntent(snapshot({ isEditable: false, caretAtDocStart: true })),
    ).toBe('none');
    expect(resolveComposerBlankFocusIntent(snapshot({ isDestroyed: true }))).toBe('none');
    expect(resolveComposerBlankFocusIntent(null)).toBe('none');
  });
});

describe('ChatInput 空白区守卫接线', () => {
  const chatInputSource = readFileSync(resolve(__dirname, '..', 'ChatInput.tsx'), 'utf8').replace(
    /\r\n?/g,
    '\n',
  );

  it('输入卡片用 isComposerBlankPointerTarget 守卫 mousedown 并按 intent 补 focus', () => {
    const start = chatInputSource.indexOf('onMouseDown={(event) => {');
    expect(start).toBeGreaterThan(0);
    const end = chatInputSource.indexOf('onDragEnter={(e) => {', start);
    expect(end).toBeGreaterThan(start);
    const guardBlock = chatInputSource.slice(start, end);

    expect(guardBlock).toContain('if (event.button !== 0) return;');
    expect(guardBlock).toContain('isComposerBlankPointerTarget(');
    expect(guardBlock).toContain('event.currentTarget');
    expect(guardBlock).toContain('editor && !editor.isDestroyed ? editor.view.dom : null,');
    expect(guardBlock).toContain('event.preventDefault();');
    expect(guardBlock).toContain('resolveComposerBlankFocusIntent({');
    expect(guardBlock).toContain('isEditable: editor.isEditable,');
    expect(guardBlock).toContain('isFocused: editor.isFocused,');
    expect(guardBlock).toContain(
      'selection.empty && selection.from === Selection.atStart(doc).from',
    );
    expect(guardBlock).toContain("if (intent === 'keep-caret') editor.commands.focus();");
    expect(guardBlock).toContain("else if (intent === 'doc-end') editor.commands.focus('end');");
    expect(guardBlock).not.toContain('posAtCoords');
    expect(guardBlock).not.toContain('setTextSelection');
  });
});
