/** @vitest-environment jsdom */
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import ts from 'typescript';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { viewportAnchorCorrection } from '../components/chat/messageViewportCompensation';

const source = ts.createSourceFile('MessageStream.tsx', readFileSync(
  resolve(__dirname, '../components/chat/MessageStream.tsx'), 'utf8',
), ts.ScriptTarget.Latest, true, ts.ScriptKind.TSX);
const component = source.statements.find((node): node is ts.FunctionDeclaration =>
  ts.isFunctionDeclaration(node) && node.name?.text === 'MessageStream');
const effect = component?.body?.statements.find((node) =>
  ts.isExpressionStatement(node) && ts.isCallExpression(node.expression) &&
  node.expression.expression.getText(source) === 'useEffect' &&
  node.expression.arguments[0]?.getText(source).includes('const onDisclosureClick'));
if (!effect) throw new Error('Disclosure scroll effect not found');
const code = ts.transpileModule(effect.getText(source), {
  compilerOptions: { target: ts.ScriptTarget.ES2022, module: ts.ModuleKind.None },
}).outputText;

const cleanups: Array<() => void> = [];
function setup({ header = false, nearBottom = false } = {}) {
  const container = document.body.appendChild(document.createElement('div'));
  container.scrollTop = 600;
  container.getBoundingClientRect = () => ({ top: 40 }) as DOMRect;
  const content = container.appendChild(document.createElement('div'));
  const button = content.appendChild(document.createElement('button'));
  button.setAttribute('aria-expanded', 'false');
  if (header) button.setAttribute('data-scroll-disclosure-header', '');
  const icon = button.appendChild(document.createElement('span'));
  let documentTop = 1000;
  button.getBoundingClientRect = () => ({ top: documentTop - container.scrollTop }) as DOMRect;
  let resize!: () => void;
  let now = 0;
  const isNearBottomRef = { current: nearBottom };
  const bindings = {
    useEffect: (callback: () => () => void) => cleanups.push(callback()),
    contentRef: { current: content },
    itemsRef: { current: null },
    scrollRef: { current: container },
    restoringRef: { current: true },
    suppressHeightCompensationUntilRef: { current: 0 },
    disclosureAnchorRef: { current: null },
    isNearBottomRef,
    unpinAutoFollowForUserUpIntent: vi.fn(() => { isNearBottomRef.current = false; }),
    CARD_EXPAND_PIN_SUPPRESS_MS: 500,
    CARD_EXPAND_TOGGLE_EVENT: 'xdt-card-expand-toggle',
    Element: window.Element,
    performance: { now: () => now },
    ResizeObserver: class {
      constructor(callback: () => void) { resize = callback; }
      observe() {}
      disconnect() {}
    },
    viewportAnchorCorrection,
    refreshViewportAnchor: vi.fn(),
    refreshHiddenChildViewportAnchor: vi.fn(),
    applyRestoreRef: { current: vi.fn() },
    beginProgrammaticScroll: vi.fn(() => 1),
    finishProgrammaticScroll: vi.fn(),
    requestAnimationFrame: (callback: () => void) => { callback(); return 1; },
    pinToBottom: vi.fn(),
    compensateMessageHeight: vi.fn(),
  };
  new Function(...Object.keys(bindings), code)(...Object.values(bindings));
  return {
    container, button, icon, resize, bindings,
    moveButton: (delta: number) => { documentTop += delta; },
    expire: () => { now = 501; },
  };
}

afterEach(() => {
  for (const cleanup of cleanups.splice(0)) cleanup();
  document.body.replaceChildren();
});

describe('disclosure height compensation', () => {
  it('pins the visible original paragraph when a message extension fills earlier blocks in batches', () => {
    const view = setup({ nearBottom: false });
    const root = view.button.parentElement!.appendChild(document.createElement('div'));
    root.className = 'msg-markdown';
    const paragraph = root.appendChild(document.createElement('p'));
    paragraph.getBoundingClientRect = view.button.getBoundingClientRect;
    paragraph.dispatchEvent(new CustomEvent('xdt-card-expand-toggle', { bubbles: true }));
    view.moveButton(145);
    view.resize();
    expect(view.container.scrollTop).toBe(745);
    view.moveButton(80);
    view.resize();
    expect(view.container.scrollTop).toBe(825);
  });

  it.each([false, true])('does not chase a long-message footer after expanding (near bottom: %s)', (nearBottom) => {
    const view = setup({ nearBottom });
    view.icon.click();
    view.moveButton(900);
    view.resize();
    expect(view.container.scrollTop).toBe(600);
    expect(view.bindings.beginProgrammaticScroll).not.toHaveBeenCalled();
    expect(view.bindings.pinToBottom).not.toHaveBeenCalled();
    expect(view.bindings.applyRestoreRef.current).not.toHaveBeenCalled();
    view.expire();
    view.resize();
    expect(nearBottom ? view.bindings.pinToBottom : view.bindings.compensateMessageHeight).toHaveBeenCalledOnce();
  });

  it.each(['click', 'xdt-card-expand-toggle'])('preserves an opted-in header through %s without double compensation', (eventType) => {
    const view = setup({ header: eventType === 'click' });
    if (eventType === 'click') view.icon.click();
    else view.button.dispatchEvent(new CustomEvent(eventType, { bubbles: true }));
    view.container.scrollTop += 250;
    view.resize();
    expect(view.container.scrollTop).toBe(600);
    view.resize();
    expect(view.container.scrollTop).toBe(600);
    expect(view.bindings.beginProgrammaticScroll).toHaveBeenCalledOnce();
  });
});
