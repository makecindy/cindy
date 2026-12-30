// @vitest-environment jsdom

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import {
  BROWSER_COMMENT_COMMAND_RESULT_CHANNEL,
  BROWSER_COMMENT_CANCEL_PENDING_CHANNEL,
  BROWSER_COMMENT_COMMIT_PENDING_CHANNEL,
  BROWSER_COMMENT_DESIGN_PREVIEW_CHANNEL,
  BROWSER_COMMENT_DESIGN_RESET_CHANNEL,
  BROWSER_COMMENT_ELEMENT_SELECTED_CHANNEL,
  BROWSER_COMMENT_ENTER_MODE_CHANNEL,
  BROWSER_COMMENT_EXIT_MODE_CHANNEL,
  BROWSER_COMMENT_MODE_EXITED_CHANNEL,
  BROWSER_COMMENT_PREPARE_SCREENSHOT_CHANNEL,
  type BrowserCommentCommandEnvelope,
  type BrowserCommentCommandResult,
} from '../../shared/browserComment';

import '../browserCommentPreload';

type IpcHandler = (event: unknown, payload: unknown) => void;

const ipcMocks = vi.hoisted(() => ({
  listeners: new Map<string, IpcHandler>(),
  sendToHost: vi.fn(),
}));

let latestOverlayShadow: ShadowRoot | null = null;
const originalElementsFromPoint = Object.getOwnPropertyDescriptor(document, 'elementsFromPoint');

vi.mock('electron', () => ({
  ipcRenderer: {
    on: vi.fn((channel: string, handler: IpcHandler) => {
      ipcMocks.listeners.set(channel, handler);
    }),
    sendToHost: ipcMocks.sendToHost,
  },
}));

function dispatchCommand(command: string, envelope: BrowserCommentCommandEnvelope): void {
  const handler = ipcMocks.listeners.get(command);
  if (!handler) throw new Error(`missing preload handler: ${command}`);
  handler({}, envelope);
}

function dispatchNotification(channel: string, payload?: unknown): void {
  const handler = ipcMocks.listeners.get(channel);
  if (!handler) throw new Error(`missing preload handler: ${channel}`);
  handler({}, payload);
}

async function expectCommandResult(
  requestId: string,
  ok: boolean,
): Promise<BrowserCommentCommandResult> {
  await vi.waitFor(() => {
    expect(ipcMocks.sendToHost).toHaveBeenCalledWith(
      BROWSER_COMMENT_COMMAND_RESULT_CHANNEL,
      expect.objectContaining({ requestId, ok }),
    );
  });
  const match = ipcMocks.sendToHost.mock.calls.find(
    ([channel, result]) =>
      channel === BROWSER_COMMENT_COMMAND_RESULT_CHANNEL &&
      (result as BrowserCommentCommandResult).requestId === requestId,
  );
  return match?.[1] as BrowserCommentCommandResult;
}

describe('browserCommentPreload command protocol', () => {
  beforeEach(() => {
    document.body.replaceChildren();
    ipcMocks.sendToHost.mockReset();
    latestOverlayShadow = null;
    window.getSelection()?.removeAllRanges();
    const attachShadow = Element.prototype.attachShadow;
    vi.spyOn(Element.prototype, 'attachShadow').mockImplementation(function (
      this: Element,
      init: ShadowRootInit,
    ) {
      const shadow = attachShadow.call(this, init);
      latestOverlayShadow = shadow;
      return shadow;
    });
  });

  afterEach(async () => {
    dispatchCommand(BROWSER_COMMENT_EXIT_MODE_CHANNEL, { requestId: 'cleanup-mode' });
    await expectCommandResult('cleanup-mode', true);
    expect(latestOverlayShadow?.host.isConnected ?? false).toBe(false);
    document.body.replaceChildren();
    if (originalElementsFromPoint) {
      Object.defineProperty(document, 'elementsFromPoint', originalElementsFromPoint);
    } else {
      Reflect.deleteProperty(document, 'elementsFromPoint');
    }
    vi.restoreAllMocks();
  });

  it('acknowledges enter and exit only after the guest command succeeds', async () => {
    dispatchCommand(BROWSER_COMMENT_ENTER_MODE_CHANNEL, {
      requestId: 'enter-1',
      payload: { markerNumber: 1 },
    });
    expect(await expectCommandResult('enter-1', true)).toMatchObject({
      command: BROWSER_COMMENT_ENTER_MODE_CHANNEL,
    });

    dispatchCommand(BROWSER_COMMENT_EXIT_MODE_CHANNEL, {
      requestId: 'exit-1',
    });
    expect(await expectCommandResult('exit-1', true)).toMatchObject({
      command: BROWSER_COMMENT_EXIT_MODE_CHANNEL,
    });
  });

  it('rejects malformed enter commands instead of silently entering a divergent state', async () => {
    dispatchCommand(BROWSER_COMMENT_ENTER_MODE_CHANNEL, {
      requestId: 'enter-invalid',
      payload: { markerNumber: 0 },
    });

    expect(await expectCommandResult('enter-invalid', false)).toMatchObject({
      command: BROWSER_COMMENT_ENTER_MODE_CHANNEL,
    });
  });

  it('rejects screenshot preparation when there is no pending marker', async () => {
    dispatchCommand(BROWSER_COMMENT_PREPARE_SCREENSHOT_CHANNEL, {
      requestId: 'prepare-without-pending',
      payload: { validMarkerNumbers: [] },
    });

    expect(await expectCommandResult('prepare-without-pending', false)).toMatchObject({
      command: BROWSER_COMMENT_PREPARE_SCREENSHOT_CHANNEL,
    });
  });

  it('keeps the transparent input blocker active while preparing a pending screenshot', async () => {
    const target = document.createElement('button');
    target.textContent = 'Save';
    document.body.appendChild(target);
    Object.defineProperty(document, 'elementsFromPoint', {
      configurable: true,
      value: vi.fn(() => [target]),
    });
    dispatchCommand(BROWSER_COMMENT_ENTER_MODE_CHANNEL, {
      requestId: 'enter-for-prepare',
      payload: { markerNumber: 1 },
    });
    await expectCommandResult('enter-for-prepare', true);

    const blocker = latestOverlayShadow?.querySelector<HTMLElement>('.blocker');
    expect(blocker).not.toBeNull();
    blocker?.dispatchEvent(
      new MouseEvent('click', { bubbles: true, clientX: 20, clientY: 30 }),
    );
    await vi.waitFor(() => {
      expect(ipcMocks.sendToHost).toHaveBeenCalledWith(
        BROWSER_COMMENT_ELEMENT_SELECTED_CHANNEL,
        expect.objectContaining({ markerNumber: 1 }),
      );
    });

    dispatchCommand(BROWSER_COMMENT_PREPARE_SCREENSHOT_CHANNEL, {
      requestId: 'prepare-pending',
      payload: { validMarkerNumbers: [] },
    });
    await expectCommandResult('prepare-pending', true);

    expect(blocker?.style.display).not.toBe('none');
    expect(latestOverlayShadow?.querySelector<HTMLElement>('.highlight')?.style.display).toBe(
      'none',
    );
    expect(latestOverlayShadow?.querySelector<HTMLElement>('.drag-rect')?.style.display).toBe(
      'none',
    );
  });

  it('keeps selection and cancellation usable without an inline stylesheet', async () => {
    const target = document.createElement('button');
    target.textContent = 'Save';
    document.body.appendChild(target);
    Object.defineProperty(document, 'elementsFromPoint', {
      configurable: true,
      value: vi.fn(() => [target]),
    });
    dispatchCommand(BROWSER_COMMENT_ENTER_MODE_CHANNEL, {
      requestId: 'enter-without-stylesheet', payload: { markerNumber: 1 },
    });
    await expectCommandResult('enter-without-stylesheet', true);
    latestOverlayShadow?.querySelectorAll('style').forEach((style) => style.remove());
    const blocker = latestOverlayShadow!.querySelector<HTMLElement>('.blocker')!;
    expect(getComputedStyle(blocker).position).toBe('fixed');
    expect(getComputedStyle(blocker).pointerEvents).toBe('auto');

    blocker.dispatchEvent(new MouseEvent('click', { clientX: 20, clientY: 30 }));
    expect(ipcMocks.sendToHost).toHaveBeenCalledWith(
      BROWSER_COMMENT_ELEMENT_SELECTED_CHANNEL,
      expect.objectContaining({ kind: 'element', targetLabel: 'Save' }),
    );
    const marker = latestOverlayShadow!.querySelector<HTMLElement>('.marker')!;
    expect(getComputedStyle(marker).position).toBe('absolute');
    expect(getComputedStyle(marker).width).toBe('22px');
    dispatchCommand(BROWSER_COMMENT_CANCEL_PENDING_CHANNEL, { requestId: 'cancel-without-stylesheet' });
    await expectCommandResult('cancel-without-stylesheet', true);
    expect(marker.isConnected).toBe(false);
    expect(getComputedStyle(blocker).cursor).toBe('crosshair');
    blocker.dispatchEvent(new MouseEvent('mousedown', { shiftKey: true, clientX: 20, clientY: 30 }));
    blocker.dispatchEvent(new MouseEvent('mousemove', { shiftKey: true, clientX: 80, clientY: 90 }));
    blocker.dispatchEvent(new MouseEvent('mouseup', { shiftKey: true, clientX: 80, clientY: 90 }));
    const box = latestOverlayShadow!.querySelector<HTMLElement>('.region-box')!;
    expect(getComputedStyle(box).position).toBe('absolute');
    expect(getComputedStyle(box).width).toBe('60px');
    expect(ipcMocks.sendToHost).toHaveBeenCalledWith(
      BROWSER_COMMENT_ELEMENT_SELECTED_CHANNEL,
      expect.objectContaining({ kind: 'region', region: { x: 20, y: 30, width: 60, height: 60 } }),
    );
  });

  it('exits guest selection on plain Escape while ignoring modified, repeated, composing, or pending Escape', async () => {
    const target = document.createElement('button');
    target.textContent = 'Save';
    document.body.appendChild(target);
    Object.defineProperty(document, 'elementsFromPoint', {
      configurable: true,
      value: vi.fn(() => [target]),
    });
    dispatchCommand(BROWSER_COMMENT_ENTER_MODE_CHANNEL, {
      requestId: 'enter-for-escape',
      payload: { markerNumber: 1 },
    });
    await expectCommandResult('enter-for-escape', true);

    for (const init of [
      { ctrlKey: true },
      { shiftKey: true },
      { altKey: true },
      { metaKey: true },
      { repeat: true },
      { isComposing: true },
      { keyCode: 229 },
    ]) {
      const ignored = new KeyboardEvent('keydown', {
        key: 'Escape',
        bubbles: true,
        cancelable: true,
        ...init,
      });
      window.dispatchEvent(ignored);
      expect(ignored.defaultPrevented).toBe(false);
    }
    expect(ipcMocks.sendToHost).not.toHaveBeenCalledWith(BROWSER_COMMENT_MODE_EXITED_CHANNEL);

    const blocker = latestOverlayShadow!.querySelector<HTMLElement>('.blocker')!;
    blocker.dispatchEvent(new MouseEvent('click', { clientX: 20, clientY: 30 }));
    const pendingEsc = new KeyboardEvent('keydown', {
      key: 'Escape',
      bubbles: true,
      cancelable: true,
    });
    window.dispatchEvent(pendingEsc);
    expect(pendingEsc.defaultPrevented).toBe(false);
    expect(ipcMocks.sendToHost).not.toHaveBeenCalledWith(BROWSER_COMMENT_MODE_EXITED_CHANNEL);

    dispatchCommand(BROWSER_COMMENT_CANCEL_PENDING_CHANNEL, { requestId: 'cancel-before-escape' });
    await expectCommandResult('cancel-before-escape', true);

    const exitEsc = new KeyboardEvent('keydown', {
      key: 'Escape',
      bubbles: true,
      cancelable: true,
    });
    window.dispatchEvent(exitEsc);
    expect(exitEsc.defaultPrevented).toBe(true);
    expect(latestOverlayShadow?.host.isConnected ?? false).toBe(false);
    expect(ipcMocks.sendToHost).toHaveBeenCalledWith(BROWSER_COMMENT_MODE_EXITED_CHANNEL);
  });

  it('restores original longhand inline styles and !important priorities when reverting shorthand previews', async () => {
    const target = document.createElement('div');
    target.textContent = 'Card';
    target.style.setProperty('padding-top', '12px', 'important');
    target.style.setProperty('padding-bottom', '6px');
    target.style.setProperty('border-top-left-radius', '8px', 'important');
    target.style.setProperty('color', 'rgb(10, 20, 30)', 'important');
    document.body.appendChild(target);
    Object.defineProperty(document, 'elementsFromPoint', {
      configurable: true,
      value: vi.fn(() => [target]),
    });

    dispatchCommand(BROWSER_COMMENT_ENTER_MODE_CHANNEL, {
      requestId: 'enter-style-revert',
      payload: { markerNumber: 1 },
    });
    await expectCommandResult('enter-style-revert', true);

    const blocker = latestOverlayShadow!.querySelector<HTMLElement>('.blocker')!;
    blocker.dispatchEvent(new MouseEvent('click', { clientX: 20, clientY: 30 }));

    dispatchNotification(BROWSER_COMMENT_DESIGN_PREVIEW_CHANNEL, {
      styles: {
        padding: '24px',
        'border-radius': '16px',
        color: 'rgb(255, 0, 0)',
        'background-color': 'rgb(0, 0, 255)',
      },
      text: null,
    });
    expect(target.style.getPropertyValue('padding-top')).toBe('24px');
    expect(target.style.getPropertyValue('background-color')).toBe('rgb(0, 0, 255)');

    dispatchNotification(BROWSER_COMMENT_DESIGN_RESET_CHANNEL);
    expect(target.style.getPropertyValue('padding-top')).toBe('12px');
    expect(target.style.getPropertyPriority('padding-top')).toBe('important');
    expect(target.style.getPropertyValue('padding-bottom')).toBe('6px');
    expect(target.style.getPropertyPriority('padding-bottom')).toBe('');
    expect(target.style.getPropertyValue('padding-left')).toBe('');
    expect(target.style.getPropertyValue('padding-right')).toBe('');
    expect(target.style.getPropertyValue('border-top-left-radius')).toBe('8px');
    expect(target.style.getPropertyPriority('border-top-left-radius')).toBe('important');
    expect(target.style.getPropertyValue('border-bottom-right-radius')).toBe('');
    expect(target.style.getPropertyValue('color')).toBe('rgb(10, 20, 30)');
    expect(target.style.getPropertyPriority('color')).toBe('important');
    expect(target.style.getPropertyValue('background-color')).toBe('');
  });

  it('preserves mixed-priority shorthand styles and var() shorthands across preview edits and committed marker pruning', async () => {
    const target = document.createElement('div');
    target.textContent = 'Box';
    target.setAttribute('style', 'padding: 10px; padding-left: 4px !important; background: var(--card-bg);');
    document.body.appendChild(target);
    Object.defineProperty(document, 'elementsFromPoint', {
      configurable: true,
      value: vi.fn(() => [target]),
    });

    dispatchCommand(BROWSER_COMMENT_ENTER_MODE_CHANNEL, {
      requestId: 'enter-style-commit',
      payload: { markerNumber: 1 },
    });
    await expectCommandResult('enter-style-commit', true);

    const blocker = latestOverlayShadow!.querySelector<HTMLElement>('.blocker')!;
    blocker.dispatchEvent(new MouseEvent('click', { clientX: 20, clientY: 30 }));
    dispatchNotification(BROWSER_COMMENT_DESIGN_PREVIEW_CHANNEL, {
      styles: { padding: '20px', 'background-color': 'rgb(1, 2, 3)' },
      text: null,
    });
    dispatchCommand(BROWSER_COMMENT_COMMIT_PENDING_CHANNEL, {
      requestId: 'commit-1',
      payload: { nextMarkerNumber: 2 },
    });
    await expectCommandResult('commit-1', true);

    blocker.dispatchEvent(new MouseEvent('click', { clientX: 20, clientY: 30 }));
    dispatchNotification(BROWSER_COMMENT_DESIGN_PREVIEW_CHANNEL, {
      styles: { padding: '30px' },
      text: null,
    });
    dispatchCommand(BROWSER_COMMENT_PREPARE_SCREENSHOT_CHANNEL, {
      requestId: 'prune-1',
      payload: { validMarkerNumbers: [] },
    });
    await expectCommandResult('prune-1', true);

    dispatchCommand(BROWSER_COMMENT_CANCEL_PENDING_CHANNEL, { requestId: 'cancel-2' });
    await expectCommandResult('cancel-2', true);

    expect(target.style.getPropertyValue('padding-top')).toBe('10px');
    expect(target.style.getPropertyPriority('padding-top')).toBe('');
    expect(target.style.getPropertyValue('padding-left')).toBe('4px');
    expect(target.style.getPropertyPriority('padding-left')).toBe('important');
    expect(target.style.getPropertyValue('background')).toBe('var(--card-bg)');
    expect(target.style.getPropertyValue('background-color')).toBe('');
  });

  it('restores shared font var() shorthand across repeated previews and partial or full reverts', async () => {
    const target = document.createElement('p');
    target.textContent = 'Body';
    target.setAttribute('style', 'font: var(--body-font); color: rgb(1, 2, 3);');
    const origSetProperty = target.style.setProperty.bind(target.style);
    const origRemoveProperty = target.style.removeProperty.bind(target.style);
    const setProperty = vi.spyOn(target.style, 'setProperty').mockImplementation((prop, val, priority) => {
      if (prop === 'font-size' || prop === 'font-weight') {
        origRemoveProperty('font');
      } else if (prop === 'font') {
        origRemoveProperty('font-size');
        origRemoveProperty('font-weight');
      }
      origSetProperty(prop, val, priority);
    });
    vi.spyOn(target.style, 'removeProperty').mockImplementation((prop) => {
      if (prop === 'font-size' || prop === 'font-weight') {
        origRemoveProperty('font');
      }
      return origRemoveProperty(prop);
    });
    document.body.appendChild(target);
    Object.defineProperty(document, 'elementsFromPoint', {
      configurable: true,
      value: vi.fn(() => [target]),
    });

    dispatchCommand(BROWSER_COMMENT_ENTER_MODE_CHANNEL, {
      requestId: 'enter-font-var',
      payload: { markerNumber: 1 },
    });
    await expectCommandResult('enter-font-var', true);

    const blocker = latestOverlayShadow!.querySelector<HTMLElement>('.blocker')!;
    blocker.dispatchEvent(new MouseEvent('click', { clientX: 20, clientY: 30 }));

    dispatchNotification(BROWSER_COMMENT_DESIGN_PREVIEW_CHANNEL, {
      styles: { 'font-size': '18px', 'font-weight': '600', color: 'rgb(10, 10, 10)' },
      text: null,
    });
    dispatchNotification(BROWSER_COMMENT_DESIGN_PREVIEW_CHANNEL, {
      styles: { 'font-size': '22px', 'font-weight': '700', color: 'rgb(20, 20, 20)' },
      text: null,
    });
    dispatchNotification(BROWSER_COMMENT_DESIGN_RESET_CHANNEL);
    expect(target.style.getPropertyValue('font')).toBe('var(--body-font)');
    expect(target.style.getPropertyValue('font-size')).toBe('');
    expect(target.style.getPropertyValue('font-weight')).toBe('');
    expect(target.style.getPropertyValue('color')).toBe('rgb(1, 2, 3)');

    dispatchNotification(BROWSER_COMMENT_DESIGN_PREVIEW_CHANNEL, {
      styles: { 'font-size': '20px', 'font-weight': '700' },
      text: null,
    });
    setProperty.mockClear();
    dispatchNotification(BROWSER_COMMENT_DESIGN_PREVIEW_CHANNEL, {
      styles: { 'font-weight': '700' },
      text: null,
    });
    expect(target.style.getPropertyValue('font-size')).toBe('');
    expect(target.style.getPropertyValue('font-weight')).toBe('700');
    expect(setProperty.mock.calls.slice(0, 2)).toEqual([
      ['font', 'var(--body-font)', ''],
      ['font-weight', '700', 'important'],
    ]);

    dispatchNotification(BROWSER_COMMENT_DESIGN_PREVIEW_CHANNEL, {
      styles: {},
      text: null,
    });
    expect(target.style.getPropertyValue('font')).toBe('var(--body-font)');
    expect(target.style.getPropertyValue('font-size')).toBe('');
    expect(target.style.getPropertyValue('font-weight')).toBe('');
  });

  it('keeps the original declaration order when reverting a shorthand preview next to logical longhands', async () => {
    const target = document.createElement('div');
    target.textContent = 'Card';
    target.setAttribute('style', 'padding-top: 12px; padding-block-start: 24px;');
    document.body.appendChild(target);
    Object.defineProperty(document, 'elementsFromPoint', {
      configurable: true,
      value: vi.fn(() => [target]),
    });

    dispatchCommand(BROWSER_COMMENT_ENTER_MODE_CHANNEL, {
      requestId: 'enter-logical-order',
      payload: { markerNumber: 1 },
    });
    await expectCommandResult('enter-logical-order', true);

    const blocker = latestOverlayShadow!.querySelector<HTMLElement>('.blocker')!;
    blocker.dispatchEvent(new MouseEvent('click', { clientX: 20, clientY: 30 }));
    dispatchNotification(BROWSER_COMMENT_DESIGN_PREVIEW_CHANNEL, {
      styles: { padding: '20px' },
      text: null,
    });
    expect(target.style.getPropertyValue('padding-top')).toBe('20px');

    dispatchNotification(BROWSER_COMMENT_DESIGN_RESET_CHANNEL);
    expect(Array.from(target.style)).toEqual(['padding-top', 'padding-block-start']);
    expect(target.style.getPropertyValue('padding-top')).toBe('12px');
    expect(target.style.getPropertyPriority('padding-top')).toBe('');
    expect(target.style.getPropertyValue('padding-block-start')).toBe('24px');
  });

  it('restores padding order when writing the shorthand moves a physical longhand past its logical counterpart', async () => {
    const target = document.createElement('div');
    target.setAttribute('style', 'padding-top: 12px; padding-block-start: 24px;');
    document.body.appendChild(target);
    Object.defineProperty(document, 'elementsFromPoint', {
      configurable: true,
      value: vi.fn(() => [target]),
    });
    dispatchCommand(BROWSER_COMMENT_ENTER_MODE_CHANNEL, {
      requestId: 'enter-shorthand-order',
      payload: { markerNumber: 1 },
    });
    await expectCommandResult('enter-shorthand-order', true);
    latestOverlayShadow!.querySelector<HTMLElement>('.blocker')!
      .dispatchEvent(new MouseEvent('click', { clientX: 20, clientY: 30 }));

    const setProperty = CSSStyleDeclaration.prototype.setProperty;
    vi.spyOn(CSSStyleDeclaration.prototype, 'setProperty').mockImplementation(function (
      this: CSSStyleDeclaration, property, value, priority,
    ) {
      if (property === 'padding' && this.getPropertyValue('padding-block-start')) {
        this.removeProperty('padding-top');
      }
      setProperty.call(this, property, value, priority);
    });
    dispatchNotification(BROWSER_COMMENT_DESIGN_PREVIEW_CHANNEL, {
      styles: { padding: '20px' },
      text: null,
    });
    expect(target.style.item(0)).toBe('padding-block-start');
    expect(target.style.paddingTop).toBe('20px');
    dispatchNotification(BROWSER_COMMENT_DESIGN_RESET_CHANNEL);
    expect(Array.from(target.style)).toEqual(['padding-top', 'padding-block-start']);
    expect(target.style.paddingTop).toBe('12px');
    expect(target.style.getPropertyValue('padding-block-start')).toBe('24px');
  });

  it('keeps page style changes made during a preview while restoring the affected properties', async () => {
    const target = document.createElement('div');
    target.textContent = 'Card';
    target.setAttribute('style', 'padding-top: 12px; padding-block-start: 24px;');
    document.body.appendChild(target);
    Object.defineProperty(document, 'elementsFromPoint', {
      configurable: true,
      value: vi.fn(() => [target]),
    });

    dispatchCommand(BROWSER_COMMENT_ENTER_MODE_CHANNEL, {
      requestId: 'enter-page-change',
      payload: { markerNumber: 1 },
    });
    await expectCommandResult('enter-page-change', true);

    const blocker = latestOverlayShadow!.querySelector<HTMLElement>('.blocker')!;
    blocker.dispatchEvent(new MouseEvent('click', { clientX: 20, clientY: 30 }));
    dispatchNotification(BROWSER_COMMENT_DESIGN_PREVIEW_CHANNEL, {
      styles: { padding: '20px' },
      text: null,
    });
    target.style.setProperty('color', 'rgb(9, 8, 7)');
    dispatchNotification(BROWSER_COMMENT_DESIGN_PREVIEW_CHANNEL, {
      styles: { padding: '28px' },
      text: null,
    });
    dispatchNotification(BROWSER_COMMENT_DESIGN_RESET_CHANNEL);
    expect(target.style.getPropertyValue('color')).toBe('rgb(9, 8, 7)');
    expect(target.style.getPropertyValue('padding-top')).toBe('12px');
    expect(target.style.getPropertyValue('padding-block-start')).toBe('24px');
    expect(target.style.getPropertyValue('padding-left')).toBe('');
  });

  it('does not drop font pending substitutions when clearing an unsuccessful font weight preview', async () => {
    const target = document.createElement('p');
    target.textContent = 'Body';
    target.setAttribute('style', 'font: var(--body-font); color: rgb(1, 2, 3);');
    const origSetProperty = target.style.setProperty.bind(target.style);
    const origRemoveProperty = target.style.removeProperty.bind(target.style);
    const origGetPropertyValue = target.style.getPropertyValue.bind(target.style);
    let fontWeightPending = true;
    vi.spyOn(target.style, 'getPropertyValue').mockImplementation((prop) => {
      if (prop === 'font-weight' && fontWeightPending) return '';
      return origGetPropertyValue(prop);
    });
    vi.spyOn(target.style, 'setProperty').mockImplementation((prop, val, priority) => {
      if (prop === 'font-weight') {
        if (val === '') {
          origRemoveProperty('font');
          fontWeightPending = false;
          return;
        }
        if (val === 'bo') return;
        fontWeightPending = false;
        origSetProperty(prop, val, priority);
        return;
      }
      if (prop === 'font-size') {
        if (origGetPropertyValue('font') !== '') origRemoveProperty('font');
        origSetProperty(prop, val, priority);
        return;
      }
      if (prop === 'font') {
        origRemoveProperty('font-size');
        origRemoveProperty('font-weight');
        origSetProperty(prop, val, priority);
        if (String(val).includes('var(')) fontWeightPending = true;
        return;
      }
      origSetProperty(prop, val, priority);
    });
    vi.spyOn(target.style, 'removeProperty').mockImplementation((prop) => {
      if (prop === 'font-weight' && fontWeightPending) {
        fontWeightPending = false;
        return '';
      }
      if (prop === 'font-size' && origGetPropertyValue('font') !== '') origRemoveProperty('font');
      return origRemoveProperty(prop);
    });
    document.body.appendChild(target);
    Object.defineProperty(document, 'elementsFromPoint', {
      configurable: true,
      value: vi.fn(() => [target]),
    });

    dispatchCommand(BROWSER_COMMENT_ENTER_MODE_CHANNEL, {
      requestId: 'enter-font-pending',
      payload: { markerNumber: 1 },
    });
    await expectCommandResult('enter-font-pending', true);

    const blocker = latestOverlayShadow!.querySelector<HTMLElement>('.blocker')!;
    blocker.dispatchEvent(new MouseEvent('click', { clientX: 20, clientY: 30 }));
    dispatchNotification(BROWSER_COMMENT_DESIGN_PREVIEW_CHANNEL, {
      styles: { 'font-size': '20px', 'font-weight': 'bo' },
      text: null,
    });

    dispatchNotification(BROWSER_COMMENT_DESIGN_PREVIEW_CHANNEL, {
      styles: { 'font-weight': 'bo' },
      text: null,
    });
    expect(target.style.getPropertyValue('font-size')).toBe('');
    expect(fontWeightPending).toBe(true);
  });

  it('removes every preview when the page changes the inline style before another property is previewed', async () => {
    const target = document.createElement('div');
    target.textContent = 'Card';
    target.setAttribute('style', 'color: red;');
    document.body.appendChild(target);
    Object.defineProperty(document, 'elementsFromPoint', {
      configurable: true,
      value: vi.fn(() => [target]),
    });

    dispatchCommand(BROWSER_COMMENT_ENTER_MODE_CHANNEL, {
      requestId: 'enter-page-change-new-prop',
      payload: { markerNumber: 1 },
    });
    await expectCommandResult('enter-page-change-new-prop', true);

    const blocker = latestOverlayShadow!.querySelector<HTMLElement>('.blocker')!;
    blocker.dispatchEvent(new MouseEvent('click', { clientX: 20, clientY: 30 }));
    dispatchNotification(BROWSER_COMMENT_DESIGN_PREVIEW_CHANNEL, {
      styles: { 'font-size': '30px' },
      text: null,
    });
    target.style.setProperty('margin-top', '3px');
    dispatchNotification(BROWSER_COMMENT_DESIGN_PREVIEW_CHANNEL, {
      styles: { 'font-size': '30px', color: 'blue' },
      text: null,
    });
    dispatchNotification(BROWSER_COMMENT_DESIGN_RESET_CHANNEL);
    expect(target.style.getPropertyValue('font-size')).toBe('');
    expect(target.style.getPropertyValue('color')).toBe('red');
    expect(target.style.getPropertyValue('margin-top')).toBe('3px');
  });

  it('reverts per-property records on cancel when the page changed the inline style before another preview', async () => {
    const target = document.createElement('div');
    target.textContent = 'Card';
    target.setAttribute('style', 'color: red;');
    document.body.appendChild(target);
    Object.defineProperty(document, 'elementsFromPoint', {
      configurable: true,
      value: vi.fn(() => [target]),
    });

    dispatchCommand(BROWSER_COMMENT_ENTER_MODE_CHANNEL, {
      requestId: 'enter-page-change-cancel',
      payload: { markerNumber: 1 },
    });
    await expectCommandResult('enter-page-change-cancel', true);

    const blocker = latestOverlayShadow!.querySelector<HTMLElement>('.blocker')!;
    blocker.dispatchEvent(new MouseEvent('click', { clientX: 20, clientY: 30 }));
    dispatchNotification(BROWSER_COMMENT_DESIGN_PREVIEW_CHANNEL, {
      styles: { 'font-size': '30px' },
      text: null,
    });
    target.style.setProperty('margin-top', '3px');
    dispatchNotification(BROWSER_COMMENT_DESIGN_PREVIEW_CHANNEL, {
      styles: { 'font-size': '30px', color: 'blue' },
      text: null,
    });
    dispatchCommand(BROWSER_COMMENT_CANCEL_PENDING_CHANNEL, { requestId: 'cancel-page-change' });
    await expectCommandResult('cancel-page-change', true);
    expect(target.style.getPropertyValue('font-size')).toBe('');
    expect(target.style.getPropertyValue('color')).toBe('red');
    expect(target.style.getPropertyValue('margin-top')).toBe('3px');
  });

  it('reverts per-property records on exit when the page changed the inline style before another preview', async () => {
    const target = document.createElement('div');
    target.textContent = 'Card';
    target.setAttribute('style', 'color: red;');
    document.body.appendChild(target);
    Object.defineProperty(document, 'elementsFromPoint', {
      configurable: true,
      value: vi.fn(() => [target]),
    });

    dispatchCommand(BROWSER_COMMENT_ENTER_MODE_CHANNEL, {
      requestId: 'enter-page-change-exit',
      payload: { markerNumber: 1 },
    });
    await expectCommandResult('enter-page-change-exit', true);

    const blocker = latestOverlayShadow!.querySelector<HTMLElement>('.blocker')!;
    blocker.dispatchEvent(new MouseEvent('click', { clientX: 20, clientY: 30 }));
    dispatchNotification(BROWSER_COMMENT_DESIGN_PREVIEW_CHANNEL, {
      styles: { 'font-size': '30px' },
      text: null,
    });
    target.style.setProperty('margin-top', '3px');
    dispatchNotification(BROWSER_COMMENT_DESIGN_PREVIEW_CHANNEL, {
      styles: { 'font-size': '30px', color: 'blue' },
      text: null,
    });
    dispatchCommand(BROWSER_COMMENT_EXIT_MODE_CHANNEL, { requestId: 'exit-page-change' });
    await expectCommandResult('exit-page-change', true);
    expect(target.style.getPropertyValue('font-size')).toBe('');
    expect(target.style.getPropertyValue('color')).toBe('red');
    expect(target.style.getPropertyValue('margin-top')).toBe('3px');
  });

  it('reverts committed and second-annotation previews per property after a page style change', async () => {
    const target = document.createElement('div');
    target.textContent = 'Card';
    target.setAttribute('style', 'color: red;');
    document.body.appendChild(target);
    Object.defineProperty(document, 'elementsFromPoint', {
      configurable: true,
      value: vi.fn(() => [target]),
    });

    dispatchCommand(BROWSER_COMMENT_ENTER_MODE_CHANNEL, {
      requestId: 'enter-page-change-commit',
      payload: { markerNumber: 1 },
    });
    await expectCommandResult('enter-page-change-commit', true);

    const blocker = latestOverlayShadow!.querySelector<HTMLElement>('.blocker')!;
    blocker.dispatchEvent(new MouseEvent('click', { clientX: 20, clientY: 30 }));
    dispatchNotification(BROWSER_COMMENT_DESIGN_PREVIEW_CHANNEL, {
      styles: { 'font-size': '30px' },
      text: null,
    });
    target.style.setProperty('margin-top', '3px');
    dispatchNotification(BROWSER_COMMENT_DESIGN_PREVIEW_CHANNEL, {
      styles: { 'font-size': '30px', color: 'blue' },
      text: null,
    });
    dispatchCommand(BROWSER_COMMENT_COMMIT_PENDING_CHANNEL, {
      requestId: 'commit-page-change',
      payload: { nextMarkerNumber: 2 },
    });
    await expectCommandResult('commit-page-change', true);
    expect(target.style.getPropertyValue('font-size')).toBe('30px');
    expect(target.style.getPropertyValue('color')).toBe('blue');

    blocker.dispatchEvent(new MouseEvent('click', { clientX: 20, clientY: 30 }));
    dispatchNotification(BROWSER_COMMENT_DESIGN_PREVIEW_CHANNEL, {
      styles: { 'font-size': '40px' },
      text: null,
    });
    dispatchCommand(BROWSER_COMMENT_CANCEL_PENDING_CHANNEL, { requestId: 'cancel-second-annotation' });
    await expectCommandResult('cancel-second-annotation', true);
    expect(target.style.getPropertyValue('font-size')).toBe('30px');
    expect(target.style.getPropertyValue('color')).toBe('blue');
    expect(target.style.getPropertyValue('margin-top')).toBe('3px');

    dispatchCommand(BROWSER_COMMENT_EXIT_MODE_CHANNEL, { requestId: 'exit-committed-page-change' });
    await expectCommandResult('exit-committed-page-change', true);
    expect(target.style.getPropertyValue('font-size')).toBe('');
    expect(target.style.getPropertyValue('color')).toBe('red');
    expect(target.style.getPropertyValue('margin-top')).toBe('3px');
  });

  it('preserves page changes to non-target background longhands when restoring a var() shorthand', async () => {
    const target = document.createElement('div');
    target.textContent = 'Card';
    target.setAttribute('style', 'background: var(--card-bg); color: rgb(1, 2, 3);');
    document.body.appendChild(target);
    Object.defineProperty(document, 'elementsFromPoint', {
      configurable: true,
      value: vi.fn(() => [target]),
    });

    dispatchCommand(BROWSER_COMMENT_ENTER_MODE_CHANNEL, {
      requestId: 'enter-background-parent',
      payload: { markerNumber: 1 },
    });
    await expectCommandResult('enter-background-parent', true);

    const blocker = latestOverlayShadow!.querySelector<HTMLElement>('.blocker')!;
    blocker.dispatchEvent(new MouseEvent('click', { clientX: 20, clientY: 30 }));
    dispatchNotification(BROWSER_COMMENT_DESIGN_PREVIEW_CHANNEL, {
      styles: { 'background-color': 'rgb(0, 0, 255)' },
      text: null,
    });
    target.style.setProperty('background-size', 'cover');
    target.style.setProperty('background-position', 'center');
    target.style.setProperty('background-repeat', 'no-repeat', 'important');

    dispatchNotification(BROWSER_COMMENT_DESIGN_RESET_CHANNEL);
    expect(target.style.getPropertyValue('background')).toBe('var(--card-bg)');
    expect(target.style.getPropertyValue('background-color')).toBe('');
    expect(target.style.getPropertyValue('background-size')).toBe('cover');
    expect(target.style.getPropertyValue('background-position')).toBe('center center');
    expect(target.style.getPropertyValue('background-repeat')).toBe('no-repeat');
    expect(target.style.getPropertyPriority('background-repeat')).toBe('important');
    expect(target.style.getPropertyValue('color')).toBe('rgb(1, 2, 3)');
  });

  it('preserves page changes to non-target font longhands when restoring a var() shorthand', async () => {
    const target = document.createElement('p');
    target.textContent = 'Body';
    target.setAttribute('style', 'font: var(--body-font); color: rgb(1, 2, 3);');
    document.body.appendChild(target);
    Object.defineProperty(document, 'elementsFromPoint', {
      configurable: true,
      value: vi.fn(() => [target]),
    });

    dispatchCommand(BROWSER_COMMENT_ENTER_MODE_CHANNEL, {
      requestId: 'enter-font-parent',
      payload: { markerNumber: 1 },
    });
    await expectCommandResult('enter-font-parent', true);

    const blocker = latestOverlayShadow!.querySelector<HTMLElement>('.blocker')!;
    blocker.dispatchEvent(new MouseEvent('click', { clientX: 20, clientY: 30 }));
    dispatchNotification(BROWSER_COMMENT_DESIGN_PREVIEW_CHANNEL, {
      styles: { 'font-size': '20px' },
      text: null,
    });
    target.style.setProperty('line-height', '1.5');
    target.style.setProperty('font-style', 'italic');
    target.style.setProperty('font-family', 'Georgia, serif');

    dispatchNotification(BROWSER_COMMENT_DESIGN_RESET_CHANNEL);
    expect(target.style.getPropertyValue('font')).toBe('var(--body-font)');
    expect(target.style.getPropertyValue('font-size')).toBe('');
    expect(target.style.getPropertyValue('line-height')).toBe('1.5');
    expect(target.style.getPropertyValue('font-style')).toBe('italic');
    expect(target.style.getPropertyValue('font-family')).toBe('Georgia, serif');
    expect(target.style.getPropertyValue('color')).toBe('rgb(1, 2, 3)');
  });

  it('retains the last accepted preview value when replaying after an invalid edit', async () => {
    const target = document.createElement('div');
    target.textContent = 'Text';
    target.setAttribute('style', 'font-size: 16px;');
    document.body.appendChild(target);
    Object.defineProperty(document, 'elementsFromPoint', {
      configurable: true,
      value: vi.fn(() => [target]),
    });

    dispatchCommand(BROWSER_COMMENT_ENTER_MODE_CHANNEL, {
      requestId: 'enter-invalid-replay',
      payload: { markerNumber: 1 },
    });
    await expectCommandResult('enter-invalid-replay', true);

    const blocker = latestOverlayShadow!.querySelector<HTMLElement>('.blocker')!;
    blocker.dispatchEvent(new MouseEvent('click', { clientX: 20, clientY: 30 }));
    dispatchNotification(BROWSER_COMMENT_DESIGN_PREVIEW_CHANNEL, {
      styles: { 'font-size': '20px', 'font-weight': '700' },
      text: null,
    });
    expect(target.style.getPropertyValue('font-size')).toBe('20px');
    expect(target.style.getPropertyValue('font-weight')).toBe('700');

    dispatchNotification(BROWSER_COMMENT_DESIGN_PREVIEW_CHANNEL, {
      styles: { 'font-size': '20p', 'font-weight': '700' },
      text: null,
    });
    expect(target.style.getPropertyValue('font-size')).toBe('20px');

    dispatchNotification(BROWSER_COMMENT_DESIGN_PREVIEW_CHANNEL, {
      styles: { 'font-size': '20p' },
      text: null,
    });
    expect(target.style.getPropertyValue('font-size')).toBe('20px');
    expect(target.style.getPropertyPriority('font-size')).toBe('important');
    expect(target.style.getPropertyValue('font-weight')).toBe('');

    dispatchNotification(BROWSER_COMMENT_DESIGN_RESET_CHANNEL);
    expect(target.style.getPropertyValue('font-size')).toBe('16px');
    expect(target.style.getPropertyPriority('font-size')).toBe('');
    expect(target.style.getPropertyValue('font-weight')).toBe('');
  });

  it('preserves margin and border declarations while reverting padding and border-radius previews', async () => {
    const target = document.createElement('div');
    target.textContent = 'Card';
    target.setAttribute('style', 'padding: 10px; border: 1px solid rgb(1, 2, 3);');
    document.body.appendChild(target);
    Object.defineProperty(document, 'elementsFromPoint', {
      configurable: true,
      value: vi.fn(() => [target]),
    });

    dispatchCommand(BROWSER_COMMENT_ENTER_MODE_CHANNEL, {
      requestId: 'enter-other-shorthands',
      payload: { markerNumber: 1 },
    });
    await expectCommandResult('enter-other-shorthands', true);

    const blocker = latestOverlayShadow!.querySelector<HTMLElement>('.blocker')!;
    blocker.dispatchEvent(new MouseEvent('click', { clientX: 20, clientY: 30 }));
    dispatchNotification(BROWSER_COMMENT_DESIGN_PREVIEW_CHANNEL, {
      styles: { padding: '20px', 'border-radius': '12px' },
      text: null,
    });
    target.style.setProperty('margin-top', '4px');
    target.style.setProperty('border-top-width', '3px');

    dispatchNotification(BROWSER_COMMENT_DESIGN_RESET_CHANNEL);
    expect(target.style.getPropertyValue('padding-top')).toBe('10px');
    expect(target.style.getPropertyValue('padding-left')).toBe('10px');
    expect(target.style.getPropertyValue('border-top-left-radius')).toBe('');
    expect(target.style.getPropertyValue('border-bottom-right-radius')).toBe('');
    expect(target.style.getPropertyValue('margin-top')).toBe('4px');
    expect(target.style.getPropertyValue('border-top-width')).toBe('3px');
  });

  it('preserves a separate longhand next to a font var() shorthand when reverting a partial preview', async () => {
    const target = document.createElement('p');
    target.textContent = 'Body';
    target.setAttribute('style', 'font: var(--body-font); font-weight: 300;');
    document.body.appendChild(target);
    Object.defineProperty(document, 'elementsFromPoint', {
      configurable: true,
      value: vi.fn(() => [target]),
    });

    dispatchCommand(BROWSER_COMMENT_ENTER_MODE_CHANNEL, {
      requestId: 'enter-font-longhand',
      payload: { markerNumber: 1 },
    });
    await expectCommandResult('enter-font-longhand', true);

    const blocker = latestOverlayShadow!.querySelector<HTMLElement>('.blocker')!;
    blocker.dispatchEvent(new MouseEvent('click', { clientX: 20, clientY: 30 }));
    dispatchNotification(BROWSER_COMMENT_DESIGN_PREVIEW_CHANNEL, {
      styles: { color: 'rgb(255, 0, 0)' },
      text: null,
    });
    dispatchCommand(BROWSER_COMMENT_COMMIT_PENDING_CHANNEL, {
      requestId: 'commit-font-longhand',
      payload: { nextMarkerNumber: 2 },
    });
    await expectCommandResult('commit-font-longhand', true);

    blocker.dispatchEvent(new MouseEvent('click', { clientX: 20, clientY: 30 }));
    dispatchNotification(BROWSER_COMMENT_DESIGN_PREVIEW_CHANNEL, {
      styles: { 'font-size': '24px' },
      text: null,
    });
    dispatchNotification(BROWSER_COMMENT_DESIGN_PREVIEW_CHANNEL, {
      styles: {},
      text: null,
    });

    expect(target.style.getPropertyValue('font')).toBe('var(--body-font)');
    expect(target.style.getPropertyValue('font-size')).toBe('');
    expect(target.style.getPropertyValue('font-weight')).toBe('300');
    expect(target.style.getPropertyValue('color')).toBe('rgb(255, 0, 0)');
    expect(target.style.getPropertyPriority('color')).toBe('important');
  });

  it('keeps a page font-weight change made while previewing only font-size', async () => {
    const target = document.createElement('p');
    target.textContent = 'Body';
    target.setAttribute('style', 'font: var(--body-font); color: rgb(1, 2, 3);');
    document.body.appendChild(target);
    Object.defineProperty(document, 'elementsFromPoint', {
      configurable: true,
      value: vi.fn(() => [target]),
    });

    dispatchCommand(BROWSER_COMMENT_ENTER_MODE_CHANNEL, {
      requestId: 'enter-page-weight',
      payload: { markerNumber: 1 },
    });
    await expectCommandResult('enter-page-weight', true);

    const blocker = latestOverlayShadow!.querySelector<HTMLElement>('.blocker')!;
    blocker.dispatchEvent(new MouseEvent('click', { clientX: 20, clientY: 30 }));
    dispatchNotification(BROWSER_COMMENT_DESIGN_PREVIEW_CHANNEL, {
      styles: { 'font-size': '20px' },
      text: null,
    });
    target.style.setProperty('font-weight', '300');
    dispatchNotification(BROWSER_COMMENT_DESIGN_RESET_CHANNEL);

    expect(target.style.getPropertyValue('font')).toBe('var(--body-font)');
    expect(target.style.getPropertyValue('font-size')).toBe('');
    expect(target.style.getPropertyValue('font-weight')).toBe('300');
    expect(target.style.getPropertyValue('color')).toBe('rgb(1, 2, 3)');
  });

  it('restores the original background when the page replaces the whole background during a preview', async () => {
    const target = document.createElement('div');
    target.textContent = 'Card';
    target.setAttribute('style', 'background: var(--grad);');
    document.body.appendChild(target);
    Object.defineProperty(document, 'elementsFromPoint', {
      configurable: true,
      value: vi.fn(() => [target]),
    });

    dispatchCommand(BROWSER_COMMENT_ENTER_MODE_CHANNEL, {
      requestId: 'enter-page-background',
      payload: { markerNumber: 1 },
    });
    await expectCommandResult('enter-page-background', true);

    const blocker = latestOverlayShadow!.querySelector<HTMLElement>('.blocker')!;
    blocker.dispatchEvent(new MouseEvent('click', { clientX: 20, clientY: 30 }));
    dispatchNotification(BROWSER_COMMENT_DESIGN_PREVIEW_CHANNEL, {
      styles: { 'background-color': 'rgb(0, 0, 255)' },
      text: null,
    });
    target.style.setProperty('background', 'green');
    dispatchNotification(BROWSER_COMMENT_DESIGN_RESET_CHANNEL);

    expect(target.style.getPropertyValue('background')).toBe('var(--grad)');
    expect(target.style.getPropertyValue('background-color')).toBe('');
  });

  it('keeps a same-value second annotation after deleting the first marker and clearing another preview', async () => {
    const target = document.createElement('div');
    target.textContent = 'Text';
    target.setAttribute('style', 'font-size: 16px;');
    document.body.appendChild(target);
    Object.defineProperty(document, 'elementsFromPoint', {
      configurable: true,
      value: vi.fn(() => [target]),
    });

    dispatchCommand(BROWSER_COMMENT_ENTER_MODE_CHANNEL, {
      requestId: 'enter-same-value',
      payload: { markerNumber: 1 },
    });
    await expectCommandResult('enter-same-value', true);

    const blocker = latestOverlayShadow!.querySelector<HTMLElement>('.blocker')!;
    blocker.dispatchEvent(new MouseEvent('click', { clientX: 20, clientY: 30 }));
    dispatchNotification(BROWSER_COMMENT_DESIGN_PREVIEW_CHANNEL, {
      styles: { 'font-size': '20px' },
      text: null,
    });
    dispatchCommand(BROWSER_COMMENT_COMMIT_PENDING_CHANNEL, {
      requestId: 'commit-same-value-1',
      payload: { nextMarkerNumber: 2 },
    });
    await expectCommandResult('commit-same-value-1', true);

    blocker.dispatchEvent(new MouseEvent('click', { clientX: 20, clientY: 30 }));
    dispatchNotification(BROWSER_COMMENT_DESIGN_PREVIEW_CHANNEL, {
      styles: { 'font-size': '20px' },
      text: null,
    });
    dispatchCommand(BROWSER_COMMENT_PREPARE_SCREENSHOT_CHANNEL, {
      requestId: 'prune-same-value',
      payload: { validMarkerNumbers: [] },
    });
    await expectCommandResult('prune-same-value', true);
    dispatchCommand(BROWSER_COMMENT_COMMIT_PENDING_CHANNEL, {
      requestId: 'commit-same-value-2',
      payload: { nextMarkerNumber: 3 },
    });
    await expectCommandResult('commit-same-value-2', true);

    blocker.dispatchEvent(new MouseEvent('click', { clientX: 20, clientY: 30 }));
    dispatchNotification(BROWSER_COMMENT_DESIGN_PREVIEW_CHANNEL, {
      styles: { 'font-weight': '700' },
      text: null,
    });
    dispatchNotification(BROWSER_COMMENT_DESIGN_PREVIEW_CHANNEL, {
      styles: {},
      text: null,
    });

    expect(target.style.getPropertyValue('font-size')).toBe('20px');
    expect(target.style.getPropertyPriority('font-size')).toBe('important');
    expect(target.style.getPropertyValue('font-weight')).toBe('');
  });

  it('keeps previews on two elements independent across partial reset and exit', async () => {
    const first = document.createElement('div');
    first.textContent = 'First';
    first.setAttribute('style', 'color: rgb(1, 2, 3); padding: 4px;');
    const second = document.createElement('div');
    second.textContent = 'Second';
    second.setAttribute('style', 'background-color: rgb(255, 0, 0);');
    document.body.append(first, second);
    let pointTarget: HTMLElement = first;
    Object.defineProperty(document, 'elementsFromPoint', {
      configurable: true,
      value: vi.fn(() => [pointTarget]),
    });

    dispatchCommand(BROWSER_COMMENT_ENTER_MODE_CHANNEL, {
      requestId: 'enter-two-elements',
      payload: { markerNumber: 1 },
    });
    await expectCommandResult('enter-two-elements', true);

    const blocker = latestOverlayShadow!.querySelector<HTMLElement>('.blocker')!;
    blocker.dispatchEvent(new MouseEvent('click', { clientX: 20, clientY: 30 }));
    dispatchNotification(BROWSER_COMMENT_DESIGN_PREVIEW_CHANNEL, {
      styles: { color: 'rgb(0, 0, 255)', padding: '20px' },
      text: null,
    });
    dispatchCommand(BROWSER_COMMENT_COMMIT_PENDING_CHANNEL, {
      requestId: 'commit-first-element',
      payload: { nextMarkerNumber: 2 },
    });
    await expectCommandResult('commit-first-element', true);

    pointTarget = second;
    blocker.dispatchEvent(new MouseEvent('click', { clientX: 20, clientY: 30 }));
    dispatchNotification(BROWSER_COMMENT_DESIGN_PREVIEW_CHANNEL, {
      styles: { 'background-color': 'rgb(0, 255, 0)' },
      text: null,
    });
    expect(first.style.getPropertyValue('color')).toBe('rgb(0, 0, 255)');
    expect(first.style.getPropertyPriority('color')).toBe('important');
    expect(first.style.getPropertyValue('padding-top')).toBe('20px');

    dispatchNotification(BROWSER_COMMENT_DESIGN_RESET_CHANNEL);
    expect(first.style.getPropertyValue('color')).toBe('rgb(0, 0, 255)');
    expect(first.style.getPropertyPriority('color')).toBe('important');
    expect(first.style.getPropertyValue('padding-top')).toBe('20px');
    expect(second.style.getPropertyValue('background-color')).toBe('rgb(255, 0, 0)');
    expect(second.style.getPropertyValue('color')).toBe('');
    dispatchCommand(BROWSER_COMMENT_CANCEL_PENDING_CHANNEL, { requestId: 'cancel-second-element' });
    await expectCommandResult('cancel-second-element', true);

    dispatchCommand(BROWSER_COMMENT_EXIT_MODE_CHANNEL, { requestId: 'exit-two-elements' });
    await expectCommandResult('exit-two-elements', true);
    expect(first.style.getPropertyValue('color')).toBe('rgb(1, 2, 3)');
    expect(first.style.getPropertyValue('padding-top')).toBe('4px');
    expect(second.style.getPropertyValue('background-color')).toBe('rgb(255, 0, 0)');
  });

  it('does not leave an empty style attribute after resetting a preview on an element without style', async () => {
    const target = document.createElement('div');
    target.textContent = 'Plain';
    document.body.appendChild(target);
    expect(target.hasAttribute('style')).toBe(false);
    Object.defineProperty(document, 'elementsFromPoint', {
      configurable: true,
      value: vi.fn(() => [target]),
    });

    dispatchCommand(BROWSER_COMMENT_ENTER_MODE_CHANNEL, {
      requestId: 'enter-no-style',
      payload: { markerNumber: 1 },
    });
    await expectCommandResult('enter-no-style', true);

    const blocker = latestOverlayShadow!.querySelector<HTMLElement>('.blocker')!;
    blocker.dispatchEvent(new MouseEvent('click', { clientX: 20, clientY: 30 }));
    dispatchNotification(BROWSER_COMMENT_DESIGN_PREVIEW_CHANNEL, {
      styles: { color: 'rgb(255, 0, 0)' },
      text: null,
    });
    expect(target.style.getPropertyValue('color')).toBe('rgb(255, 0, 0)');

    dispatchNotification(BROWSER_COMMENT_DESIGN_RESET_CHANNEL);
    expect(target.hasAttribute('style')).toBe(false);
    expect(target.getAttribute('style')).toBeNull();
    expect(target.style.getPropertyValue('color')).toBe('');
  });

  it('restores the original inline style after three rounds of preview and reset', async () => {
    const target = document.createElement('div');
    target.textContent = 'Card';
    target.setAttribute(
      'style',
      'font: var(--body-font); font-weight: 300; background: var(--grad); background-repeat: no-repeat; padding: 5px 7px; border-radius: 6px; color: rgb(1, 2, 3);',
    );
    document.body.appendChild(target);
    Object.defineProperty(document, 'elementsFromPoint', {
      configurable: true,
      value: vi.fn(() => [target]),
    });
    const initialCssText = target.style.cssText;
    const initialOrder = Array.from(target.style);

    dispatchCommand(BROWSER_COMMENT_ENTER_MODE_CHANNEL, {
      requestId: 'enter-three-rounds',
      payload: { markerNumber: 1 },
    });
    await expectCommandResult('enter-three-rounds', true);

    const blocker = latestOverlayShadow!.querySelector<HTMLElement>('.blocker')!;
    blocker.dispatchEvent(new MouseEvent('click', { clientX: 20, clientY: 30 }));
    for (const styles of [
      { 'font-size': '20px', 'background-color': 'rgb(0, 0, 255)' },
      { padding: '20px', 'border-radius': '9px', 'font-size': '20p' },
      { color: 'rgb(255, 0, 0)', 'font-weight': '700', padding: '1px 2px 3px 4px' },
    ]) {
      dispatchNotification(BROWSER_COMMENT_DESIGN_PREVIEW_CHANNEL, { styles, text: null });
      dispatchNotification(BROWSER_COMMENT_DESIGN_RESET_CHANNEL);
      expect(target.style.cssText).toBe(initialCssText);
      expect(Array.from(target.style)).toEqual(initialOrder);
      expect(target.style.getPropertyValue('font')).toBe('var(--body-font)');
      expect(target.style.getPropertyValue('background')).toBe('var(--grad)');
      expect(target.style.getPropertyValue('font-weight')).toBe('300');
      expect(target.style.getPropertyValue('background-repeat')).toBe('no-repeat');
      expect(target.style.getPropertyValue('padding-top')).toBe('5px');
      expect(target.style.getPropertyValue('padding-left')).toBe('7px');
      expect(target.style.getPropertyValue('border-radius')).toBe('6px');
      expect(target.style.getPropertyValue('color')).toBe('rgb(1, 2, 3)');
    }
  });

  it('keeps the reordered margin declarations when resetting a color preview', async () => {
    const tag = 'cindy-style-reordered-margins';
    if (!customElements.get(tag)) {
      customElements.define(tag, class extends HTMLElement {
        static observedAttributes = ['style'];
        reordered = false;
        attributeChangedCallback() {
          if (this.reordered || !this.style.color) return;
          this.reordered = true;
          const left = this.style.removeProperty('margin-left');
          this.style.setProperty('margin-left', left);
        }
      });
    }
    const target = document.createElement(tag);
    target.textContent = 'Custom';
    target.setAttribute('style', 'margin-left: 8px; margin-inline-start: 16px;');
    document.body.appendChild(target);
    Object.defineProperty(document, 'elementsFromPoint', {
      configurable: true,
      value: vi.fn(() => [target]),
    });
    dispatchCommand(BROWSER_COMMENT_ENTER_MODE_CHANNEL, {
      requestId: 'enter-reordered-margins',
      payload: { markerNumber: 1 },
    });
    await expectCommandResult('enter-reordered-margins', true);

    const blocker = latestOverlayShadow!.querySelector<HTMLElement>('.blocker')!;
    blocker.dispatchEvent(new MouseEvent('click', { clientX: 20, clientY: 30 }));
    dispatchNotification(BROWSER_COMMENT_DESIGN_PREVIEW_CHANNEL, {
      styles: { color: 'rgb(255, 0, 0)' },
      text: null,
    });
    expect(Array.from(target.style)).toEqual(['margin-inline-start', 'color', 'margin-left']);

    dispatchNotification(BROWSER_COMMENT_DESIGN_RESET_CHANNEL);
    expect(Array.from(target.style)).toEqual(['margin-inline-start', 'margin-left']);
    expect(target.style.marginLeft).toBe('8px');
    expect(target.style.getPropertyValue('margin-inline-start')).toBe('16px');
  });

  it('keeps styles appended by a custom element attributeChangedCallback during preview', async () => {
    const tag = 'cindy-style-sync-preview';
    if (!customElements.get(tag)) {
      class StyleSyncPreviewElement extends HTMLElement {
        static observedAttributes = ['style'];
        attributeChangedCallback(name: string) {
          if (name === 'style' && this.style.getPropertyValue('font-size') === '20px' && !this.style.getPropertyValue('opacity')) {
            this.style.setProperty('opacity', '0.5');
          }
        }
      }
      customElements.define(tag, StyleSyncPreviewElement);
    }
    const target = document.createElement(tag);
    target.textContent = 'Custom';
    target.setAttribute('style', 'color: rgb(1, 2, 3);');
    document.body.appendChild(target);
    Object.defineProperty(document, 'elementsFromPoint', {
      configurable: true,
      value: vi.fn(() => [target]),
    });

    dispatchCommand(BROWSER_COMMENT_ENTER_MODE_CHANNEL, {
      requestId: 'enter-ce-preview',
      payload: { markerNumber: 1 },
    });
    await expectCommandResult('enter-ce-preview', true);

    const blocker = latestOverlayShadow!.querySelector<HTMLElement>('.blocker')!;
    blocker.dispatchEvent(new MouseEvent('click', { clientX: 20, clientY: 30 }));
    dispatchNotification(BROWSER_COMMENT_DESIGN_PREVIEW_CHANNEL, {
      styles: { 'font-size': '20px' },
      text: null,
    });
    expect(target.style.getPropertyValue('opacity')).toBe('0.5');

    dispatchNotification(BROWSER_COMMENT_DESIGN_RESET_CHANNEL);
    expect(target.style.getPropertyValue('font-size')).toBe('');
    expect(target.style.getPropertyValue('color')).toBe('rgb(1, 2, 3)');
    expect(target.style.getPropertyValue('opacity')).toBe('0.5');
  });

  it('preserves a page write during per-property color restoration beside a font preview', async () => {
    const tag = 'cindy-style-per-property-revert';
    if (!customElements.get(tag)) {
      customElements.define(tag, class extends HTMLElement {
        static observedAttributes = ['style'];
        previewed = false;
        attributeChangedCallback() {
          if (this.style.color === 'blue') this.previewed = true;
          if (this.previewed && this.style.color === 'red') {
            this.previewed = false;
            this.style.opacity = '0.5';
          }
        }
      });
    }
    const target = document.createElement(tag);
    target.setAttribute('style', 'font: var(--body-font); color: red;');
    document.body.appendChild(target);
    Object.defineProperty(document, 'elementsFromPoint', {
      configurable: true,
      value: () => [target],
    });
    dispatchCommand(BROWSER_COMMENT_ENTER_MODE_CHANNEL, {
      requestId: 'enter-property-revert',
      payload: { markerNumber: 1 },
    });
    await expectCommandResult('enter-property-revert', true);
    const blocker = latestOverlayShadow!.querySelector<HTMLElement>('.blocker')!;
    blocker.dispatchEvent(new MouseEvent('click', { clientX: 20, clientY: 30 }));
    dispatchNotification(BROWSER_COMMENT_DESIGN_PREVIEW_CHANNEL, {
      styles: { 'font-size': '20px', color: 'blue' }, text: null,
    });
    expect(target.style.color).toBe('blue');
    dispatchNotification(BROWSER_COMMENT_DESIGN_PREVIEW_CHANNEL, {
      styles: { 'font-size': '20px' }, text: null,
    });
    expect(target.style.color).toBe('red');
    expect(target.style.fontSize).toBe('20px');
    expect(target.style.opacity).toBe('0.5');
    dispatchNotification(BROWSER_COMMENT_DESIGN_RESET_CHANNEL);
    expect(target.style.opacity).toBe('0.5');
    expect(target.style.fontSize).toBe('');
    expect(target.style.getPropertyValue('font')).toBe('var(--body-font)');
  });

  it('keeps styles appended by a custom element attributeChangedCallback during partial preview revert', async () => {
    const tag = 'cindy-style-sync-partial-revert';
    if (!customElements.get(tag)) {
      class StyleSyncPartialRevertElement extends HTMLElement {
        static observedAttributes = ['style'];
        seenWeight = false;
        appended = false;
        attributeChangedCallback(name: string) {
          if (name !== 'style') return;
          if (this.style.getPropertyValue('font-weight') === '700') {
            this.seenWeight = true;
            return;
          }
          if (this.seenWeight && !this.appended) {
            this.appended = true;
            this.style.setProperty('opacity', '0.5');
          }
        }
      }
      customElements.define(tag, StyleSyncPartialRevertElement);
    }
    const target = document.createElement(tag);
    target.textContent = 'Custom';
    target.setAttribute('style', 'color: rgb(1, 2, 3);');
    document.body.appendChild(target);
    Object.defineProperty(document, 'elementsFromPoint', {
      configurable: true,
      value: vi.fn(() => [target]),
    });

    dispatchCommand(BROWSER_COMMENT_ENTER_MODE_CHANNEL, {
      requestId: 'enter-ce-partial',
      payload: { markerNumber: 1 },
    });
    await expectCommandResult('enter-ce-partial', true);

    const blocker = latestOverlayShadow!.querySelector<HTMLElement>('.blocker')!;
    blocker.dispatchEvent(new MouseEvent('click', { clientX: 20, clientY: 30 }));
    dispatchNotification(BROWSER_COMMENT_DESIGN_PREVIEW_CHANNEL, {
      styles: { 'font-size': '20px', 'font-weight': '700' },
      text: null,
    });
    dispatchNotification(BROWSER_COMMENT_DESIGN_PREVIEW_CHANNEL, {
      styles: { 'font-size': '20px' },
      text: null,
    });
    expect(target.style.getPropertyValue('opacity')).toBe('0.5');

    dispatchNotification(BROWSER_COMMENT_DESIGN_RESET_CHANNEL);
    expect(target.style.getPropertyValue('font-size')).toBe('');
    expect(target.style.getPropertyValue('font-weight')).toBe('');
    expect(target.style.getPropertyValue('color')).toBe('rgb(1, 2, 3)');
    expect(target.style.getPropertyValue('opacity')).toBe('0.5');
  });

  it('keeps logical padding order when a font preview survives clearing a padding preview', async () => {
    const target = document.createElement('div');
    target.textContent = 'Card';
    target.setAttribute('style', 'padding-top: 12px; padding-block-start: 24px; font: var(--body-font);');
    document.body.appendChild(target);
    Object.defineProperty(document, 'elementsFromPoint', {
      configurable: true,
      value: vi.fn(() => [target]),
    });

    dispatchCommand(BROWSER_COMMENT_ENTER_MODE_CHANNEL, {
      requestId: 'enter-logical-font-order',
      payload: { markerNumber: 1 },
    });
    await expectCommandResult('enter-logical-font-order', true);

    const blocker = latestOverlayShadow!.querySelector<HTMLElement>('.blocker')!;
    blocker.dispatchEvent(new MouseEvent('click', { clientX: 20, clientY: 30 }));
    dispatchNotification(BROWSER_COMMENT_DESIGN_PREVIEW_CHANNEL, {
      styles: { padding: '20px', 'font-size': '20px' },
      text: null,
    });
    dispatchNotification(BROWSER_COMMENT_DESIGN_PREVIEW_CHANNEL, {
      styles: { 'font-size': '20px' },
      text: null,
    });
    expect(Array.from(target.style).slice(0, 2)).toEqual(['padding-top', 'padding-block-start']);
    expect(target.style.getPropertyValue('padding-top')).toBe('12px');
    expect(target.style.getPropertyValue('padding-block-start')).toBe('24px');
  });

  it('keeps declarations written during raw style attribute restoration', async () => {
    const tag = 'cindy-style-raw-restore';
    const raw = 'font: var(--body-font); line-height: 2; color: rgb(1, 2, 3);';
    let armed = false;
    if (!customElements.get(tag)) {
      class StyleRawRestoreElement extends HTMLElement {
        static observedAttributes = ['style'];
        attributeChangedCallback(name: string) {
          if (name !== 'style' || !armed || this.getAttribute('style') !== raw) return;
          armed = false;
          this.style.setProperty('opacity', '0.5');
        }
      }
      customElements.define(tag, StyleRawRestoreElement);
    }
    const target = document.createElement(tag);
    target.textContent = 'Custom';
    target.setAttribute('style', raw);
    document.body.appendChild(target);
    Object.defineProperty(document, 'elementsFromPoint', {
      configurable: true,
      value: vi.fn(() => [target]),
    });

    dispatchCommand(BROWSER_COMMENT_ENTER_MODE_CHANNEL, {
      requestId: 'enter-raw-restore',
      payload: { markerNumber: 1 },
    });
    await expectCommandResult('enter-raw-restore', true);

    const blocker = latestOverlayShadow!.querySelector<HTMLElement>('.blocker')!;
    blocker.dispatchEvent(new MouseEvent('click', { clientX: 20, clientY: 30 }));
    dispatchNotification(BROWSER_COMMENT_DESIGN_PREVIEW_CHANNEL, {
      styles: { color: 'rgb(255, 0, 0)' },
      text: null,
    });
    armed = true;
    dispatchNotification(BROWSER_COMMENT_DESIGN_RESET_CHANNEL);
    expect(target.style.getPropertyValue('opacity')).toBe('0.5');
    expect(target.style.getPropertyValue('color')).toBe('rgb(1, 2, 3)');
  });

  it.each([false, true])('keeps a font replaced during undo (write throws: %s)', async (throwsAfterWrite) => {
    let armed = false;
    const tag = `cindy-font-written-on-undo-${Number(throwsAfterWrite)}`;
    customElements.define(tag, class extends HTMLElement {
      static observedAttributes = ['style'];

      attributeChangedCallback() {
        if (!armed || this.style.color === 'purple') return;
        armed = false;
        this.style.setProperty('font', 'var(--page-font)');
        this.style.setProperty('line-height', '2');
      }
    });
    const target = document.createElement(tag);
    target.setAttribute('style', 'font: var(--saved-font); line-height: 2;');
    document.body.appendChild(target);
    Object.defineProperty(document, 'elementsFromPoint', { configurable: true, value: () => [target] });
    const { get, set } = Object.getOwnPropertyDescriptor(CSSStyleDeclaration.prototype, 'cssText')!;
    vi.spyOn(CSSStyleDeclaration.prototype, 'cssText', 'get').mockImplementation(function (this: CSSStyleDeclaration) {
      const css = get!.call(this);
      if (css.includes('var(--hidden)')) return css.replace(/font: var\(--hidden\);/, '').trimStart();
      return css.replace(/font: var\([^)]*\);/, 'font: var(--hidden);');
    });
    const readProperty = target.style.getPropertyValue.bind(target.style);
    vi.spyOn(target.style, 'getPropertyValue').mockImplementation(name => name === 'font' ? '' : readProperty(name));

    dispatchCommand(BROWSER_COMMENT_ENTER_MODE_CHANNEL, {
      requestId: 'enter-sync-undo', payload: { markerNumber: 1 },
    });
    await expectCommandResult('enter-sync-undo', true);
    latestOverlayShadow!.querySelector<HTMLElement>('.blocker')!
      .dispatchEvent(new MouseEvent('click', { clientX: 20, clientY: 30 }));
    dispatchNotification(BROWSER_COMMENT_DESIGN_PREVIEW_CHANNEL, {
      styles: { color: 'purple' }, text: null,
    });
    const observe = vi.spyOn(MutationObserver.prototype, 'observe');
    const disconnect = vi.spyOn(MutationObserver.prototype, 'disconnect');
    let undoObservers: unknown[] = [];
    let threwAfterWrite = false;
    vi.spyOn(target.style, 'cssText', 'set').mockImplementationOnce((value) => {
      undoObservers = observe.mock.contexts.filter((_, i) => observe.mock.calls[i][0] === target);
      set!.call(target.style, value);
      if (throwsAfterWrite) {
        threwAfterWrite = true;
        throw new Error('Undo write failed after mutation');
      }
    });
    armed = true;
    dispatchNotification(BROWSER_COMMENT_DESIGN_RESET_CHANNEL);
    expect(armed).toBe(false);
    expect(threwAfterWrite).toBe(throwsAfterWrite);
    expect(readProperty('font')).toBe('var(--page-font)');
    expect(target.style.color).toBe('');
    expect(undoObservers).toHaveLength(1);
    expect(disconnect.mock.contexts).toContain(undoObservers[0]);
  });

  it.each([
    ['changes a sibling', 'background', 'background-size', 'cover', 'background-size', 'contain'],
    ['writes a literal shorthand', 'background', 'background-size', 'cover', 'background', 'green'],
    ['writes another var() shorthand', 'background', 'background-size', 'cover', 'background', 'var(--other)'],
    ['changes a font sibling', 'font', 'line-height', '1.5', 'line-height', '2'],
  ])(
    'keeps the newer value when a style callback %s as the shorthand is restored',
    async (label, parent, sibling, pageValue, property, newerValue) => {
      const tag = `cindy-style-parent-write-${label.replace(/[^a-z]+/g, '-')}`;
      const original = `var(--saved-${parent})`;
      let armed = false;
      customElements.define(tag, class extends HTMLElement {
        static observedAttributes = ['style'];
        attributeChangedCallback() {
          if (!armed || this.style.getPropertyValue(sibling) !== '') return;
          armed = false;
          if (newerValue) this.style.setProperty(property, newerValue);
          else this.style.removeProperty(property);
        }
      });
      const target = document.createElement(tag);
      target.setAttribute('style', `${parent}: ${original};`);
      document.body.appendChild(target);
      Object.defineProperty(document, 'elementsFromPoint', {
        configurable: true,
        value: () => [target],
      });
      dispatchCommand(BROWSER_COMMENT_ENTER_MODE_CHANNEL, {
        requestId: 'enter-parent-write',
        payload: { markerNumber: 1 },
      });
      await expectCommandResult('enter-parent-write', true);
      const blocker = latestOverlayShadow!.querySelector<HTMLElement>('.blocker')!;
      blocker.dispatchEvent(new MouseEvent('click', { clientX: 20, clientY: 30 }));
      dispatchNotification(BROWSER_COMMENT_DESIGN_PREVIEW_CHANNEL, {
        styles: parent === 'font' ? { 'font-size': '20px' } : { 'background-color': 'rgb(0, 0, 255)' },
        text: null,
      });
      target.style.setProperty(sibling, pageValue);
      armed = true;

      dispatchNotification(BROWSER_COMMENT_DESIGN_RESET_CHANNEL);
      expect(armed).toBe(false);
      expect(target.style.getPropertyValue(property)).toBe(newerValue);
      expect(target.style.getPropertyValue(sibling)).not.toBe(pageValue);
    },
  );

  it.each(
    [
      { parent: 'font', first: { 'font-size': '20px' }, second: { 'font-size': '24px', 'font-weight': '700' } },
      { parent: 'background', first: { 'background-color': 'rgb(0, 0, 255)' }, second: { 'background-color': 'rgb(0, 255, 0)' } },
    ].flatMap((style) =>
      [BROWSER_COMMENT_CANCEL_PENDING_CHANNEL, BROWSER_COMMENT_EXIT_MODE_CHANNEL].flatMap((undo) =>
        ['var(--page)', ''].map((pageValue) => ({ ...style, undo, pageValue })),
      ),
    ),
  )(
    'keeps the page $parent "$pageValue" written while the shorthand is restored during $undo',
    async ({ parent, first, second, undo, pageValue }) => {
      const target = document.createElement('div');
      target.setAttribute('style', `${parent}: var(--saved);`);
      document.body.appendChild(target);
      Object.defineProperty(document, 'elementsFromPoint', {
        configurable: true,
        value: () => [target],
      });
      dispatchCommand(BROWSER_COMMENT_ENTER_MODE_CHANNEL, {
        requestId: 'enter-restore-once',
        payload: { markerNumber: 1 },
      });
      await expectCommandResult('enter-restore-once', true);
      const blocker = latestOverlayShadow!.querySelector<HTMLElement>('.blocker')!;
      blocker.dispatchEvent(new MouseEvent('click', { clientX: 20, clientY: 30 }));
      dispatchNotification(BROWSER_COMMENT_DESIGN_PREVIEW_CHANNEL, { styles: first, text: null });
      dispatchCommand(BROWSER_COMMENT_COMMIT_PENDING_CHANNEL, {
        requestId: 'commit-restore-once',
        payload: { nextMarkerNumber: 2 },
      });
      await expectCommandResult('commit-restore-once', true);
      blocker.dispatchEvent(new MouseEvent('click', { clientX: 20, clientY: 30 }));
      dispatchNotification(BROWSER_COMMENT_DESIGN_PREVIEW_CHANNEL, { styles: second, text: null });
      target.style.setProperty('opacity', '0.5');

      const setProperty = target.style.setProperty.bind(target.style);
      let pageWrote = false;
      vi.spyOn(target.style, 'setProperty').mockImplementation((name, value, priority) => {
        setProperty(name, value, priority);
        if (pageWrote || name !== parent) return;
        pageWrote = true;
        if (pageValue) setProperty(parent, pageValue);
        else target.style.removeProperty(parent);
      });
      dispatchCommand(undo, { requestId: 'undo-restore-once' });
      await expectCommandResult('undo-restore-once', true);
      expect(pageWrote).toBe(true);
      expect(target.style.getPropertyValue(parent)).toBe(pageValue);
    },
  );

  it.each<{
    name: string;
    parent: 'background' | 'font';
    committed?: Record<string, string>;
    pending: Record<string, string>;
    keep?: Record<string, string>;
    pageEditedFirst?: boolean;
    initial?: string;
    duringShorthandWrite?: boolean;
    onStyleChange?: number;
    exitAfter?: boolean;
  }>([
    {
      name: 'installed while one preview is cleared',
      parent: 'background',
      pending: { 'background-color': 'rgb(0, 0, 255)', 'font-size': '20px' },
      keep: { 'font-size': '20px' },
    },
    {
      name: 'installed while the only previewed property is reverted',
      parent: 'font',
      pending: { 'font-size': '20px' },
      pageEditedFirst: true,
    },
    {
      name: 'installed during cancel and still there after exit',
      parent: 'background',
      committed: { 'background-color': 'rgb(0, 0, 255)' },
      pending: { 'background-color': 'rgb(0, 255, 0)' },
      exitAfter: true,
    },
    {
      name: 'installed during cancel with a committed font size',
      parent: 'font',
      committed: { 'font-size': '20px' },
      pending: { 'font-size': '24px' },
      exitAfter: true,
    },
    {
      name: 'installed during cancel without an initial background',
      parent: 'background',
      initial: '',
      committed: { 'background-color': 'blue' },
      pending: { 'background-color': 'green' },
    },
    {
      name: 'installed during cancel over a literal font',
      parent: 'font',
      initial: 'font: 12px serif;',
      committed: { 'font-size': '20px' },
      pending: { 'font-size': '24px' },
    },
    {
      name: 'installed before committed previews are replayed',
      parent: 'background',
      committed: { 'background-color': 'rgb(0, 0, 255)' },
      pending: { color: 'rgb(0, 0, 255)' },
      exitAfter: true,
    },
    {
      name: 'installed while a committed preview is replayed',
      parent: 'background',
      committed: { 'background-color': 'rgb(0, 0, 255)' },
      pending: { color: 'rgb(0, 0, 255)' },
      onStyleChange: 2,
      exitAfter: true,
    },
    {
      name: 'installed while the old one is written back',
      parent: 'background',
      committed: { 'background-color': 'rgb(0, 0, 255)' },
      pending: { 'background-color': 'rgb(0, 255, 0)' },
      duringShorthandWrite: true,
      exitAfter: true,
    },
  ])('keeps the page shorthand $name', async (row) => {
    const { name, parent, committed, pending, keep, pageEditedFirst, duringShorthandWrite, exitAfter } = row;
    let changesLeft = row.onStyleChange ?? 1;
    const tag = `cindy-style-replaced-${name.replace(/[^a-z]+/g, '-')}`;
    let armed = false;
    const pageWrites = (style: CSSStyleDeclaration) => {
      armed = false;
      style.setProperty(parent, 'var(--page)');
    };
    customElements.define(tag, class extends HTMLElement {
      static observedAttributes = ['style'];
      attributeChangedCallback() {
        if (armed && !duringShorthandWrite && --changesLeft === 0) pageWrites(this.style);
      }
    });
    const target = document.createElement(tag);
    target.setAttribute('style', row.initial ?? `${parent}: var(--saved); color: black;`);
    document.body.appendChild(target);
    Object.defineProperty(document, 'elementsFromPoint', {
      configurable: true,
      value: () => [target],
    });
    dispatchCommand(BROWSER_COMMENT_ENTER_MODE_CHANNEL, {
      requestId: 'enter-replaced',
      payload: { markerNumber: 1 },
    });
    await expectCommandResult('enter-replaced', true);
    const blocker = latestOverlayShadow!.querySelector<HTMLElement>('.blocker')!;
    blocker.dispatchEvent(new MouseEvent('click', { clientX: 20, clientY: 30 }));
    if (committed) {
      dispatchNotification(BROWSER_COMMENT_DESIGN_PREVIEW_CHANNEL, { styles: committed, text: null });
      dispatchCommand(BROWSER_COMMENT_COMMIT_PENDING_CHANNEL, {
        requestId: 'commit-replaced',
        payload: { nextMarkerNumber: 2 },
      });
      await expectCommandResult('commit-replaced', true);
      blocker.dispatchEvent(new MouseEvent('click', { clientX: 20, clientY: 30 }));
    }
    dispatchNotification(BROWSER_COMMENT_DESIGN_PREVIEW_CHANNEL, { styles: pending, text: null });
    if (pageEditedFirst) target.style.setProperty('opacity', '0.5');
    if (duringShorthandWrite) {
      const setProperty = target.style.setProperty.bind(target.style);
      vi.spyOn(target.style, 'setProperty').mockImplementation((property, value, priority) => {
        setProperty(property, value, priority);
        if (armed && property === parent) pageWrites(target.style);
      });
    }

    armed = true;
    if (keep) {
      dispatchNotification(BROWSER_COMMENT_DESIGN_PREVIEW_CHANNEL, { styles: keep, text: null });
    } else {
      dispatchCommand(BROWSER_COMMENT_CANCEL_PENDING_CHANNEL, { requestId: 'cancel-replaced' });
      await expectCommandResult('cancel-replaced', true);
    }
    if (row.initial !== undefined) {
      expect(target.style.getPropertyValue(parent === 'font' ? 'font-size' : 'background-color')).toBe('');
    }
    if (exitAfter) {
      const remove = vi.spyOn(target.style, 'removeProperty');
      dispatchCommand(BROWSER_COMMENT_EXIT_MODE_CHANNEL, { requestId: 'exit-replaced' });
      await expectCommandResult('exit-replaced', true);
      expect(remove).not.toHaveBeenCalledWith(parent === 'font' ? 'font-size' : 'background-color');
    }
    expect(armed).toBe(false);
    expect(target.style.getPropertyValue(parent)).toBe('var(--page)');
  });

  it.each([
    ['font', 'line-height', '2', 'font-size'],
    ['background', 'background-repeat', 'no-repeat', 'background-image'],
  ])('keeps a page change hidden by Chromium serialization of %s', async (parent, sub, value, hidden) => {
    const target = document.createElement('div');
    target.setAttribute('style', `${parent}: var(--old); ${sub}: ${value};`);
    document.body.appendChild(target);
    Object.defineProperty(document, 'elementsFromPoint', { configurable: true, value: () => [target] });
    const read = Object.getOwnPropertyDescriptor(CSSStyleDeclaration.prototype, 'cssText')!.get!;
    vi.spyOn(CSSStyleDeclaration.prototype, 'cssText', 'get').mockImplementation(function (this: CSSStyleDeclaration) {
      const css = read.call(this);
      if (!this.getPropertyValue(parent)) return css;
      return css.replace(` ${sub}: ${value};`, '')
        .replace(`${parent}: ${this.getPropertyValue(parent)};`, `${hidden}: ; ${sub}: ${value};`);
    });
    dispatchCommand(BROWSER_COMMENT_ENTER_MODE_CHANNEL, {
      requestId: 'enter-hidden', payload: { markerNumber: 1 },
    });
    await expectCommandResult('enter-hidden', true);
    latestOverlayShadow!.querySelector<HTMLElement>('.blocker')!
      .dispatchEvent(new MouseEvent('click', { clientX: 20, clientY: 30 }));
    dispatchNotification(BROWSER_COMMENT_DESIGN_PREVIEW_CHANNEL, { styles: { color: 'blue' }, text: null });
    const preview = target.style.cssText;
    target.style.setProperty(parent, 'var(--page)');
    target.style.setProperty(sub, value);
    expect(target.style.cssText).toBe(preview);
    if (parent === 'background') await Promise.resolve();
    dispatchNotification(BROWSER_COMMENT_DESIGN_RESET_CHANNEL);
    expect(target.style.getPropertyValue(parent)).toBe('var(--page)');
    expect(target.style.color).toBe('');
  });

  it.each([
    ['background-color', 'blue', 'orange', 'background', 'lime'],
    ['font-size', '20px', '22px', 'font', '30px serif'],
    ['background-color', 'blue', 'orange', 'background', 'none var(--page)'],
    ['font-size', '20px', '22px', 'font', 'italic var(--page)'],
    ['padding', '8px', '12px', 'padding-top', '30px'],
    ['border-radius', '8px', '12px', 'border-top-left-radius', '30px'],
    ['font-size', '20px', '22px', 'opacity', '0.5'],
    ['font-size', '20px', '22px', 'font-weight', '700'],
  ])('replays %s only if the page left it alone during cancel (%s to %s, page sets %s to %s)',
    async (property, committed, pending, pageProperty, pageValue) => {
      const tag = `cindy-replay-${pageProperty}-${pageValue.replace(/[^a-z]+/g, '-')}`;
      let armed = false;
      customElements.define(tag, class extends HTMLElement {
        static observedAttributes = ['style'];
        attributeChangedCallback() {
          if (!armed) return;
          armed = false;
          this.style.setProperty(pageProperty, pageValue);
        }
      });
      const target = document.createElement(tag);
      target.style.cssText = pageProperty === 'font-weight' ? 'font: 12px serif;' : 'color: black;';
      document.body.appendChild(target);
      Object.defineProperty(document, 'elementsFromPoint', { configurable: true, value: () => [target] });
      dispatchCommand(BROWSER_COMMENT_ENTER_MODE_CHANNEL, {
        requestId: 'enter-replay', payload: { markerNumber: 1 },
      });
      await expectCommandResult('enter-replay', true);
      const blocker = latestOverlayShadow!.querySelector<HTMLElement>('.blocker')!;
      blocker.dispatchEvent(new MouseEvent('click', { clientX: 20, clientY: 30 }));
      dispatchNotification(BROWSER_COMMENT_DESIGN_PREVIEW_CHANNEL, { styles: { [property]: committed }, text: null });
      dispatchCommand(BROWSER_COMMENT_COMMIT_PENDING_CHANNEL, {
        requestId: 'commit-replay', payload: { nextMarkerNumber: 2 },
      });
      await expectCommandResult('commit-replay', true);
      blocker.dispatchEvent(new MouseEvent('click', { clientX: 20, clientY: 30 }));
      dispatchNotification(BROWSER_COMMENT_DESIGN_PREVIEW_CHANNEL, { styles: { [property]: pending }, text: null });
      armed = true;
      dispatchCommand(BROWSER_COMMENT_CANCEL_PENDING_CHANNEL, { requestId: 'cancel-replay' });
      await expectCommandResult('cancel-replay', true);
      expect(armed).toBe(false);
      expect(target.style.getPropertyValue(pageProperty)).toBe(pageValue);
      if (pageProperty === 'opacity' || pageProperty === 'font-weight') expect(target.style.getPropertyValue(property)).toBe(committed);
      else expect(target.style.getPropertyValue(property)).not.toBe(committed);
      if (pageProperty === 'padding-top') expect(target.style.paddingLeft).toBe(committed);
    },
  );

  it.each([
    ['background-color', 'blue', 'orange', 'background', 'lime', 'lime'],
    ['font-size', '20px', '22px', 'font', '30px serif', '30px'],
    ['padding', '8px', '12px', 'padding', '1px', '1px'],
    ['border-radius', '8px', '12px', 'border-radius', '1px', '1px'],
  ])('rechecks %s before replaying it (%s, then %s) when an earlier replay makes the page write %s',
    async (property, committed, pending, pageProperty, pageValue, expected) => {
      const tag = `cindy-recheck-${property}`;
      let armed = false;
      customElements.define(tag, class extends HTMLElement {
        static observedAttributes = ['style'];
        attributeChangedCallback() {
          if (!armed || this.style.color !== 'purple') return;
          armed = false;
          this.style.setProperty(pageProperty, pageValue);
        }
      });
      const target = document.createElement(tag);
      target.style.cssText = 'color: black;';
      document.body.appendChild(target);
      Object.defineProperty(document, 'elementsFromPoint', { configurable: true, value: () => [target] });
      dispatchCommand(BROWSER_COMMENT_ENTER_MODE_CHANNEL, {
        requestId: 'enter-recheck', payload: { markerNumber: 1 },
      });
      await expectCommandResult('enter-recheck', true);
      const blocker = latestOverlayShadow!.querySelector<HTMLElement>('.blocker')!;
      for (const [index, styles] of [{ color: 'purple' }, { [property]: committed }].entries()) {
        blocker.dispatchEvent(new MouseEvent('click', { clientX: 20, clientY: 30 }));
        dispatchNotification(BROWSER_COMMENT_DESIGN_PREVIEW_CHANNEL, { styles, text: null });
        dispatchCommand(BROWSER_COMMENT_COMMIT_PENDING_CHANNEL, {
          requestId: `commit-recheck-${index}`, payload: { nextMarkerNumber: index + 2 },
        });
        await expectCommandResult(`commit-recheck-${index}`, true);
      }
      blocker.dispatchEvent(new MouseEvent('click', { clientX: 20, clientY: 30 }));
      dispatchNotification(BROWSER_COMMENT_DESIGN_PREVIEW_CHANNEL, { styles: { [property]: pending }, text: null });
      armed = true;
      dispatchCommand(BROWSER_COMMENT_CANCEL_PENDING_CHANNEL, { requestId: 'cancel-recheck' });
      await expectCommandResult('cancel-recheck', true);
      expect(armed).toBe(false);
      expect(target.style.color).toBe('purple');
      const longhand = { background: 'background-color', font: 'font-size' }[pageProperty] ?? pageProperty;
      expect(target.style.getPropertyValue(longhand)).toBe(expected);
    },
  );

  it('does not write the old font back when the page swaps the variable and re-applies the previewed size', async () => {
    const target = document.createElement('div');
    target.setAttribute('style', 'font: var(--saved-font); line-height: 2;');
    document.body.appendChild(target);
    Object.defineProperty(document, 'elementsFromPoint', { configurable: true, value: () => [target] });
    const read = Object.getOwnPropertyDescriptor(CSSStyleDeclaration.prototype, 'cssText')!.get!;
    vi.spyOn(CSSStyleDeclaration.prototype, 'cssText', 'get').mockImplementation(function (this: CSSStyleDeclaration) {
      const css = read.call(this);
      if (css.includes('var(--hidden)')) return css.replace('font: var(--hidden); ', '');
      return css.replace(/font: var\([^)]*\);/, 'font: var(--hidden);');
    });
    const serialized = target.style.getPropertyValue.bind(target.style);
    vi.spyOn(target.style, 'getPropertyValue').mockImplementation((name) => (name === 'font' ? '' : serialized(name)));
    dispatchCommand(BROWSER_COMMENT_ENTER_MODE_CHANNEL, {
      requestId: 'enter-swap', payload: { markerNumber: 1 },
    });
    await expectCommandResult('enter-swap', true);
    latestOverlayShadow!.querySelector<HTMLElement>('.blocker')!
      .dispatchEvent(new MouseEvent('click', { clientX: 20, clientY: 30 }));
    dispatchNotification(BROWSER_COMMENT_DESIGN_PREVIEW_CHANNEL, { styles: { 'font-size': '20px' }, text: null });
    const preview = target.style.cssText;
    target.style.setProperty('font', 'var(--page-font)');
    target.style.setProperty('line-height', '2');
    target.style.setProperty('font-size', '20px', 'important');
    expect(target.style.cssText).toBe(preview);
    await new Promise((resolve) => setTimeout(resolve, 0));
    dispatchCommand(BROWSER_COMMENT_CANCEL_PENDING_CHANNEL, { requestId: 'cancel-swap' });
    await expectCommandResult('cancel-swap', true);
    expect(serialized('font')).toBe('var(--page-font)');
    dispatchCommand(BROWSER_COMMENT_EXIT_MODE_CHANNEL, { requestId: 'exit-swap' });
    await expectCommandResult('exit-swap', true);
    expect(serialized('font')).toBe('var(--page-font)');
  });

  it.each([false, true])('preserves a font replaced during the color preview (write throws: %s)', async (throwsAfterWrite) => {
    let armed = false;
    const tag = `cindy-style-sync-font-${Number(throwsAfterWrite)}`;
    customElements.define(tag, class extends HTMLElement {
      static observedAttributes = ['style'];

      attributeChangedCallback() {
        if (!armed || this.style.getPropertyValue('color') !== 'purple') return;
        armed = false;
        this.style.setProperty('font', 'var(--page-font)');
        this.style.setProperty('line-height', '2');
      }
    });
    const target = document.createElement(tag);
    target.setAttribute('style', 'font: var(--saved-font); line-height: 2;');
    document.body.appendChild(target);
    Object.defineProperty(document, 'elementsFromPoint', { configurable: true, value: () => [target] });

    const readCssText = Object.getOwnPropertyDescriptor(CSSStyleDeclaration.prototype, 'cssText')!.get!;
    vi.spyOn(CSSStyleDeclaration.prototype, 'cssText', 'get').mockImplementation(function (this: CSSStyleDeclaration) {
      const css = readCssText.call(this);
      if (css.includes('var(--hidden)')) return css.replace('font: var(--hidden); ', '');
      return css.replace(/font: var\([^)]*\);/, 'font: var(--hidden);');
    });
    const readProperty = target.style.getPropertyValue.bind(target.style);
    vi.spyOn(target.style, 'getPropertyValue').mockImplementation(name => name === 'font' ? '' : readProperty(name));
    dispatchCommand(BROWSER_COMMENT_ENTER_MODE_CHANNEL, {
      requestId: 'enter-sync-font', payload: { markerNumber: 1 },
    });
    await expectCommandResult('enter-sync-font', true);
    latestOverlayShadow!.querySelector<HTMLElement>('.blocker')!
      .dispatchEvent(new MouseEvent('click', { clientX: 20, clientY: 30 }));

    const pageObserver = new MutationObserver(() => {});
    pageObserver.observe(target, { attributes: true, attributeFilter: ['style'] });
    const observe = vi.spyOn(MutationObserver.prototype, 'observe');
    const disconnect = vi.spyOn(MutationObserver.prototype, 'disconnect');
    const observersAtWrite: unknown[] = [];
    const writeProperty = target.style.setProperty.bind(target.style);
    vi.spyOn(target.style, 'setProperty').mockImplementation((name, value, priority) => {
      const previewWrite = name === 'color' && value === 'purple';
      if (previewWrite) observersAtWrite.push(...observe.mock.contexts.filter((_, i) => observe.mock.calls[i][0] === target));
      writeProperty(name, value, priority);
      if (previewWrite && throwsAfterWrite) throw new Error('Style write failed after mutation');
    });
    try {
      armed = true;
      dispatchNotification(BROWSER_COMMENT_DESIGN_PREVIEW_CHANNEL, { styles: { color: 'purple' }, text: null });
      expect(armed).toBe(false);
      expect(pageObserver.takeRecords().length).toBeGreaterThan(1);
      expect(readProperty('font')).toBe('var(--page-font)');

      dispatchNotification(BROWSER_COMMENT_DESIGN_RESET_CHANNEL);
      expect(readProperty('font')).toBe('var(--page-font)');
      expect(readProperty('line-height')).toBe('2');
      expect(readProperty('color')).toBe('');
      expect(observersAtWrite).toHaveLength(1);
      expect(disconnect.mock.contexts).toContain(observersAtWrite[0]);
      expect(disconnect.mock.contexts).not.toContain(pageObserver);
    } finally {
      pageObserver.disconnect();
    }
  });
});
