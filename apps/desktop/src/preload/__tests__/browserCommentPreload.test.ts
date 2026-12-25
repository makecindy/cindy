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
});
