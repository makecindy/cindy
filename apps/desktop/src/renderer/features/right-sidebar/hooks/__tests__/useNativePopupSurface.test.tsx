// @vitest-environment jsdom

import { act, cleanup, fireEvent, render } from '@testing-library/react';
import { StrictMode, useEffect, useRef } from 'react';
import { createPortal } from 'react-dom';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { VideoLightbox } from '@/components/chat/VideoLightbox';
import { ConfirmDialog } from '@/components/ui/confirm-dialog';
import { registerNativeSurfaceOccluder } from '@/lib/nativeSurfaceOcclusion';

import { toNativeSurfaceBounds } from '../../../../../shared/nativeSurfaceGeometry';
import type { RsbNativePopupClaimResult } from '../../../../../shared/rsbNativePopup';
import { useNativePopupSurface } from '../useNativePopupSurface';

vi.mock('react-i18next', () => ({ useTranslation: () => ({ t: (key: string) => key }) }));

const snapshot = {
  url: 'https://example.test/canvas', title: 'Canvas', favicon: null,
  isLoading: false, canGoBack: false, canGoForward: false,
  isAudible: false, crash: null,
};
const native = {
  claim: vi.fn(), onEvent: vi.fn(), setBounds: vi.fn(), command: vi.fn(),
};
const slotRect = new DOMRect(600, 40, 400, 700);
const viewportRect = new DOMRect(0, 0, window.innerWidth, window.innerHeight);
const panelRect = new DOMRect(40, 40, window.innerWidth - 80, window.innerHeight - 80);
const originalHitTest = Object.getOwnPropertyDescriptor(document, 'elementFromPoint');
const originalHitStack = Object.getOwnPropertyDescriptor(document, 'elementsFromPoint');

function NativeTab({
  surfaceId = 'surface-canvas',
  visible = true,
  focusRequest = 0,
  onClosed,
}: { surfaceId?: string; visible?: boolean; focusRequest?: number; onClosed?: () => void }) {
  const slot = useRef<HTMLDivElement>(null);
  const { closed } = useNativePopupSurface(surfaceId, 'session-a', 'tab-canvas', slot, visible, focusRequest);
  useEffect(() => { if (closed) onClosed?.(); }, [closed, onClosed]);
  return <div ref={slot} data-native-slot data-closed={closed} />;
}

function Preview({ open, local = false }: { open: boolean; local?: boolean }) {
  return open ? createPortal(
    <>
      {!local && <div data-preview-scrim style={{ position: 'fixed', inset: 0 }} />}
      <div data-test-preview style={{ position: local ? 'absolute' : 'fixed', inset: 40 }}>
        <div>File preview</div>
      </div>
    </>, document.body,
  ) : null;
}

async function flushFrame() {
  await act(async () => { await Promise.resolve(); });
  await act(async () => { vi.advanceTimersByTime(20); });
}

function expectVisible(visible: boolean) {
  expect(native.setBounds).toHaveBeenLastCalledWith(expect.objectContaining({
    surfaceId: 'surface-canvas', visible,
  }));
}

describe('native popup visibility beneath global previews', () => {
  beforeEach(() => {
    vi.useFakeTimers();
    native.claim.mockResolvedValue({ alive: true, snapshot });
    native.onEvent.mockReturnValue(() => undefined);
    native.setBounds.mockResolvedValue(undefined);
    native.command.mockResolvedValue(undefined);
    Object.defineProperty(window, 'electronAPI', {
      configurable: true, value: { rsbNativePopup: native },
    });
    vi.stubGlobal('ResizeObserver', class { observe() {} disconnect() {} });
    vi.stubGlobal('IntersectionObserver', class { observe() {} disconnect() {} });
    const computedStyle = window.getComputedStyle.bind(window);
    vi.spyOn(window, 'getComputedStyle').mockImplementation((element) => {
      const style = computedStyle(element);
      return element.classList.contains('fixed')
        ? new Proxy(style, { get: (target, key) => key === 'position' ? 'fixed' : Reflect.get(target, key) })
        : style;
    });
    vi.spyOn(Element.prototype, 'getBoundingClientRect').mockImplementation(function (this: Element) {
      if (this.hasAttribute('data-native-slot')) return slotRect;
      const element = this as HTMLElement;
      if (this.hasAttribute('data-preview-scrim') || element.style.inset === '0px') return viewportRect;
      return panelRect;
    });
    const hitStack = () => {
      const overlays = [...document.querySelectorAll<HTMLElement>('body > div')]
        .filter((node) => node.style.position === 'fixed' || node.hasAttribute('data-preview-scrim') || node.hasAttribute('data-test-preview'))
        .reverse();
      return [
        ...overlays.flatMap((node) => node.firstElementChild ? [node.firstElementChild, node] : [node]),
        document.querySelector('[data-native-slot]')!, document.body,
      ];
    };
    Object.defineProperty(document, 'elementsFromPoint', {
      configurable: true, value: vi.fn(hitStack),
    });
    Object.defineProperty(document, 'elementFromPoint', {
      configurable: true, value: vi.fn(() => hitStack()[0]),
    });
    vi.spyOn(HTMLMediaElement.prototype, 'pause').mockImplementation(() => undefined);
  });

  afterEach(() => {
    cleanup();
    vi.clearAllTimers();
    vi.useRealTimers();
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
    vi.clearAllMocks();
    if (originalHitTest) Object.defineProperty(document, 'elementFromPoint', originalHitTest);
    else Reflect.deleteProperty(document, 'elementFromPoint');
    if (originalHitStack) Object.defineProperty(document, 'elementsFromPoint', originalHitStack);
    else Reflect.deleteProperty(document, 'elementsFromPoint');
  });

  it.each(['popupGeometry', 'popupOverlay'] as const)(
    'waits for the enhanced %s claim and preserves the first focus request',
    async flag => {
      const claim = Promise.withResolvers<RsbNativePopupClaimResult>();
      native.claim.mockReturnValue(claim.promise);
      native.setBounds.mockResolvedValue({ ok: true });
      const tab = render(<NativeTab focusRequest={flag === 'popupGeometry' ? 1 : 0} />);
      if (flag === 'popupOverlay') tab.rerender(<NativeTab focusRequest={1} />);
      await flushFrame();
      expect(native.setBounds).not.toHaveBeenCalled();

      await act(async () => { claim.resolve({ alive: true, snapshot, [flag]: true }); });
      await flushFrame();
      expect(native.setBounds.mock.calls).toEqual([[
        {
          surfaceId: 'surface-canvas', visible: true, focus: true, revision: expect.any(Number),
          bounds: { x: 600, y: 40, width: 400, height: 700 },
        },
      ]]);
      tab.unmount();
      expect(native.setBounds).toHaveBeenLastCalledWith(expect.objectContaining({
        visible: false, revision: expect.any(Number),
      }));
    },
  );

  it.each([{}, { popupGeometry: false, popupOverlay: false }])(
    'starts legacy positioning only after a successful claim with flags %j',
    async flags => {
      const claim = Promise.withResolvers<RsbNativePopupClaimResult>();
      native.claim.mockReturnValue(claim.promise);
      const tab = render(<NativeTab focusRequest={1} />);
      await flushFrame();
      expect(native.setBounds).not.toHaveBeenCalled();

      await act(async () => { claim.resolve({ alive: true, snapshot, ...flags }); });
      await flushFrame();
      expect(native.setBounds.mock.calls).toEqual([[
        { surfaceId: 'surface-canvas', visible: true, bounds: { x: 600, y: 40, width: 400, height: 700 } },
      ]]);
      tab.unmount();
      expect(native.setBounds).toHaveBeenLastCalledWith({
        surfaceId: 'surface-canvas', visible: false, bounds: { x: 0, y: 0, width: 1, height: 1 },
      });
    },
  );

  it('ignores a late claim for the previous surface while the next claim is pending', async () => {
    const first = Promise.withResolvers<RsbNativePopupClaimResult>();
    const next = Promise.withResolvers<RsbNativePopupClaimResult>();
    const unsubscribeFirst = vi.fn();
    native.claim.mockReturnValueOnce(first.promise).mockReturnValueOnce(next.promise);
    native.setBounds.mockResolvedValue({ ok: true });
    native.onEvent.mockReturnValueOnce(unsubscribeFirst);
    const tab = render(<NativeTab />);
    tab.rerender(<NativeTab surfaceId="surface-next" />);
    expect(unsubscribeFirst).toHaveBeenCalledOnce();
    await act(async () => { first.resolve({ alive: false }); });
    await flushFrame();
    expect(tab.container.firstElementChild?.getAttribute('data-closed')).toBe('false');
    expect(native.setBounds).not.toHaveBeenCalled();

    await act(async () => { next.resolve({ alive: true, snapshot, popupOverlay: true }); });
    await flushFrame();
    expect(native.setBounds.mock.calls).toEqual([[
      expect.objectContaining({ surfaceId: 'surface-next', visible: true, revision: expect.any(Number) }),
    ]]);
  });

  it('preserves the replacement surface focus while cleaning up the previously claimed surface', async () => {
    const next = Promise.withResolvers<RsbNativePopupClaimResult>();
    native.claim.mockResolvedValueOnce({ alive: true, snapshot, popupOverlay: true }).mockReturnValueOnce(next.promise);
    native.setBounds.mockResolvedValue({ ok: true });
    const tab = render(<NativeTab />);
    await flushFrame();
    expectVisible(true);
    native.setBounds.mockClear();

    tab.rerender(<NativeTab surfaceId="surface-next" focusRequest={1} />);
    await flushFrame();
    expect(native.setBounds.mock.calls).toEqual([[
      expect.objectContaining({ surfaceId: 'surface-canvas', visible: false, revision: expect.any(Number) }),
    ]]);

    await act(async () => { next.resolve({ alive: true, snapshot, popupOverlay: true }); });
    await flushFrame();
    expect(native.setBounds).toHaveBeenLastCalledWith(expect.objectContaining({
      surfaceId: 'surface-next', visible: true, focus: true, revision: expect.any(Number),
    }));
  });

  it.each([
    [false, false], [true, false], [false, true], [true, true],
  ])('discards focus requested while hidden before claim settles (geometry %s, overlay %s)', async (popupGeometry, popupOverlay) => {
    const claim = Promise.withResolvers<RsbNativePopupClaimResult>();
    native.claim.mockReturnValue(claim.promise);
    native.setBounds.mockResolvedValue({ ok: true });
    const tab = render(<NativeTab />);
    await flushFrame();

    tab.rerender(<NativeTab visible={false} focusRequest={1} />);
    await flushFrame();
    tab.rerender(<NativeTab focusRequest={1} />);
    await flushFrame();
    expect(native.setBounds).not.toHaveBeenCalled();

    await act(async () => { claim.resolve({ alive: true, snapshot, popupGeometry, popupOverlay }); });
    await flushFrame();
    expectVisible(true);
    expect(native.setBounds.mock.lastCall?.[0]).not.toHaveProperty('focus');

    tab.rerender(<NativeTab focusRequest={2} />);
    await flushFrame();
    expect(native.setBounds).toHaveBeenLastCalledWith(expect.objectContaining({ visible: true, focus: true }));
  });

  it.each([0, 1])('uses a fresh enhanced focus baseline when the replacement starts at %s', async focusRequest => {
    native.claim.mockResolvedValue({ alive: true, snapshot, popupOverlay: true });
    native.setBounds.mockResolvedValue({ ok: true });
    const tab = render(<NativeTab focusRequest={1} />);
    await flushFrame();
    expect(native.setBounds).toHaveBeenLastCalledWith(expect.objectContaining({ surfaceId: 'surface-canvas', focus: true }));

    tab.rerender(<NativeTab surfaceId="surface-next" focusRequest={focusRequest} />);
    await flushFrame();
    const update = native.setBounds.mock.lastCall?.[0];
    expect(update).toMatchObject({ surfaceId: 'surface-next', visible: true });
    if (focusRequest === 0) expect(update).not.toHaveProperty('focus');
    else expect(update).toHaveProperty('focus', true);
  });

  it('ignores a synchronous claim failure from the first StrictMode mount', async () => {
    const next = Promise.withResolvers<RsbNativePopupClaimResult>();
    const unsubscribeFirst = vi.fn();
    const unsubscribeNext = vi.fn();
    const onClosed = vi.fn();
    native.onEvent.mockReturnValueOnce(unsubscribeFirst).mockReturnValueOnce(unsubscribeNext);
    native.claim.mockImplementationOnce(() => { throw new Error('first claim threw'); }).mockReturnValueOnce(next.promise);
    native.setBounds.mockResolvedValue({ ok: true });
    const tab = render(<StrictMode><NativeTab onClosed={onClosed} /></StrictMode>);
    await flushFrame();
    expect(native.claim).toHaveBeenCalledTimes(2);
    expect(unsubscribeFirst).toHaveBeenCalledOnce();
    expect(unsubscribeNext).not.toHaveBeenCalled();
    expect(onClosed).not.toHaveBeenCalled();
    expect(native.setBounds).not.toHaveBeenCalled();

    await act(async () => { next.resolve({ alive: true, snapshot, popupGeometry: true }); });
    await flushFrame();
    expectVisible(true);
    expect(onClosed).not.toHaveBeenCalled();
    tab.unmount();
    expect(unsubscribeNext).toHaveBeenCalledOnce();
  });

  it.each([
    ['dead', async () => ({ alive: false })],
    ['rejected', async () => { throw new Error('claim rejected'); }],
    ['thrown', () => { throw new Error('claim threw'); }],
  ] as const)('closes a %s claim without starting bounds updates and can claim a replacement', async (_status, respond) => {
    const unsubscribe = vi.fn();
    native.onEvent.mockReturnValueOnce(unsubscribe);
    native.claim.mockImplementationOnce(respond);
    const tab = render(<NativeTab />);
    await flushFrame();
    expect(tab.container.firstElementChild?.getAttribute('data-closed')).toBe('true');
    expect(native.setBounds).not.toHaveBeenCalled();
    expect(unsubscribe).toHaveBeenCalledOnce();

    tab.rerender(<NativeTab surfaceId="surface-next" />);
    await flushFrame();
    expect(tab.container.firstElementChild?.getAttribute('data-closed')).toBe('false');
    expect(native.setBounds.mock.calls).toEqual([[
      expect.objectContaining({ surfaceId: 'surface-next', visible: true }),
    ]]);
    expect(unsubscribe).toHaveBeenCalledOnce();
  });

  it('unsubscribes an unmounted pending claim without sending bounds or cleanup updates', async () => {
    const claim = Promise.withResolvers<RsbNativePopupClaimResult>();
    const unsubscribe = vi.fn();
    native.claim.mockReturnValue(claim.promise);
    native.onEvent.mockReturnValueOnce(unsubscribe);
    const tab = render(<NativeTab />);
    tab.unmount();
    expect(unsubscribe).toHaveBeenCalledOnce();
    await act(async () => { claim.resolve({ alive: true, snapshot, popupGeometry: true }); });
    await flushFrame();
    expect(native.setBounds).not.toHaveBeenCalled();
  });

  it('sends native focus once with restored visibility and discards a hidden request', async () => {
    const view = render(<NativeTab visible={false} />);
    await flushFrame();
    view.rerender(<NativeTab focusRequest={1} />);
    await flushFrame();
    expect(native.setBounds).toHaveBeenLastCalledWith(expect.objectContaining({ visible: true, focus: true }));
    native.setBounds.mockClear();
    fireEvent(window, new Event('resize'));
    await flushFrame();
    expect(native.setBounds).not.toHaveBeenCalled();
    view.rerender(<NativeTab visible={false} focusRequest={2} />);
    await flushFrame();
    expect(native.setBounds.mock.calls.every(([input]) => input.focus !== true)).toBe(true);
    view.rerender(<NativeTab focusRequest={2} />);
    await flushFrame();
    expect(native.setBounds).toHaveBeenLastCalledWith(expect.objectContaining({ visible: true }));
    expect(native.setBounds.mock.calls.every(([input]) => input.focus !== true)).toBe(true);
  });

  it('hides for a real video preview through its closing animation, then restores the same page', async () => {
    render(<NativeTab />);
    await flushFrame();
    expectVisible(true);

    const preview = render(<VideoLightbox src="xdt-video://preview.mp4" onClose={() => preview.unmount()} />);
    await flushFrame();
    expectVisible(false);

    await act(async () => { vi.advanceTimersByTime(150); });
    fireEvent.keyDown(document, { key: 'Escape' });
    await flushFrame();
    expectVisible(false);
    await act(async () => { vi.advanceTimersByTime(200); });
    await flushFrame();
    expectVisible(true);
    expect(native.claim).toHaveBeenCalledTimes(1);
    expect(native.command).not.toHaveBeenCalled();
  });

  it('stays hidden until all overlapping global previews have closed', async () => {
    render(<NativeTab />);
    await flushFrame();
    const first = render(<Preview open />);
    const second = render(<Preview open />);
    await flushFrame();
    expectVisible(false);
    second.unmount();
    await flushFrame();
    expectVisible(false);
    first.unmount();
    await flushFrame();
    expectVisible(true);
  });

  it('finds the sibling scrim beneath an inset panel, and restores after closing', async () => {
    render(<NativeTab />);
    await flushFrame();
    const preview = render(<Preview open />);
    await flushFrame();
    expect(document.elementFromPoint(800, 390)?.getBoundingClientRect()).toEqual(panelRect);
    expectVisible(false);
    preview.unmount();
    await flushFrame();
    expectVisible(true);
  });

  it('ignores a full-window layer behind the native slot in the host hit stack', async () => {
    render(<NativeTab />);
    render(<Preview open />);
    const slot = document.querySelector('[data-native-slot]')!;
    const scrim = document.querySelector('[data-preview-scrim]')!;
    vi.mocked(document.elementsFromPoint).mockReturnValue([slot, scrim, document.body]);
    vi.mocked(document.elementFromPoint).mockReturnValue(slot);
    await flushFrame();
    expectVisible(true);
  });

  it('does not reveal an inactive tab when a preview closes, and rechecks before activation', async () => {
    const tab = render(<NativeTab />);
    const preview = render(<Preview open />);
    await flushFrame();
    expectVisible(false);
    tab.rerender(<NativeTab visible={false} />);
    preview.rerender(<Preview open={false} />);
    await flushFrame();
    expectVisible(false);

    preview.rerender(<Preview open />);
    tab.rerender(<NativeTab />);
    await flushFrame();
    expectVisible(false);
    preview.rerender(<Preview open={false} />);
    await flushFrame();
    expectVisible(true);
  });

  it('does not mistake local content for a global overlay', async () => {
    render(<NativeTab />);
    render(<Preview open local />);
    await flushFrame();
    expectVisible(true);
  });

  it('keeps a canvas-owned preview visible and editable after closing it inside the guest document', async () => {
    render(<NativeTab />);
    const slot = document.querySelector('[data-native-slot]')!;
    const guest = document.createElement('iframe');
    slot.appendChild(guest);
    const canvas = guest.contentDocument!;
    canvas.body.innerHTML = '<input aria-label="Canvas draft" value="Unsaved canvas edit"><button>Open canvas preview</button>';
    const draft = canvas.querySelector('input')!;
    const preview = canvas.createElement('div');
    preview.style.cssText = 'position:fixed;inset:0;';
    const close = canvas.createElement('button');
    close.textContent = 'Close canvas preview';
    preview.appendChild(close);
    canvas.querySelector('button')!.addEventListener('click', () => canvas.body.appendChild(preview));
    close.addEventListener('click', () => preview.remove());
    vi.mocked(document.elementFromPoint).mockReturnValue(guest);
    vi.mocked(document.elementsFromPoint).mockReturnValue([guest, slot]);
    await flushFrame();
    expectVisible(true);
    const updates = native.setBounds.mock.calls.length;

    fireEvent.click(canvas.querySelector('button')!);
    window.dispatchEvent(new Event('resize'));
    await flushFrame();
    expect(preview.isConnected).toBe(true);
    expectVisible(true);

    fireEvent.click(close);
    window.dispatchEvent(new Event('resize'));
    await flushFrame();
    expect(preview.isConnected).toBe(false);
    expectVisible(true);
    expect(native.setBounds).toHaveBeenCalledTimes(updates);
    expect(guest.contentDocument).toBe(canvas);
    expect(draft.value).toBe('Unsaved canvas edit');
    fireEvent.change(draft, { target: { value: 'Continue editing after preview' } });
    expect(draft.value).toBe('Continue editing after preview');
    expect(native.claim).toHaveBeenCalledTimes(1);
    expect(native.command).not.toHaveBeenCalled();
  });

  it('avoids duplicate IPC during unrelated DOM updates and stops observing on unmount', async () => {
    const tab = render(<NativeTab />);
    await flushFrame();
    const count = native.setBounds.mock.calls.length;
    const content = render(<p>Streaming response</p>);
    await flushFrame();
    expect(native.setBounds).toHaveBeenCalledTimes(count);

    tab.unmount();
    const afterUnmount = native.setBounds.mock.calls.length;
    content.rerender(<Preview open />);
    await flushFrame();
    expect(native.setBounds).toHaveBeenCalledTimes(afterUnmount);
  });
  it.each([
    [false, false],
    [true, false],
    [false, true],
    [true, true],
  ])('selects geometry and overlay independently (%s, %s)', async (popupGeometry, popupOverlay) => {
    native.claim.mockResolvedValue({ alive: true, snapshot, popupGeometry, popupOverlay });
    native.setBounds.mockResolvedValue({ ok: true });
    vi.mocked(Element.prototype.getBoundingClientRect).mockImplementation(function (this: Element) {
      return this.hasAttribute('data-native-slot') ? new DOMRect(600.25, 40.75, 400, 700) : panelRect;
    });
    render(<NativeTab />);
    await flushFrame();
    expect(native.setBounds).toHaveBeenLastCalledWith(expect.objectContaining({
      visible: true,
      bounds: popupGeometry
        ? { x: 600.25, y: 40.75, width: 400, height: 700 }
        : { x: 601, y: 41, width: 399, height: 699 },
    }));
    const corner = document.createElement('div');
    corner.getBoundingClientRect = () => new DOMRect(600, 40, 3, 3);
    document.body.append(corner);
    const release = registerNativeSurfaceOccluder(corner, 'local');
    expectVisible(!popupOverlay);
    release();
    corner.remove();
    await flushFrame();
    expectVisible(true);
  });

  it('clips scroll ancestors and the layout viewport in CSS coordinates', async () => {
    native.claim.mockResolvedValue({ alive: true, snapshot, popupGeometry: true });
    native.setBounds.mockResolvedValue({ ok: true });
    const view = render(<div data-scroll-parent style={{ overflowX: 'hidden', overflowY: 'hidden' }}><NativeTab /></div>);
    const parent = view.container.firstElementChild as HTMLDivElement;
    parent.getBoundingClientRect = () => new DOMRect(650.5, 50.25, 100, 220);
    Object.defineProperties(parent, { clientWidth: { value: 100 }, clientHeight: { value: 220 } });
    await flushFrame();
    expect(native.setBounds).toHaveBeenLastCalledWith(expect.objectContaining({
      visible: true, bounds: { x: 650.5, y: 50.25, width: 100, height: 220 },
    }));
  });

  it('hides the last displayed rectangle before moving a visible surface', async () => {
    native.claim.mockResolvedValue({ alive: true, snapshot, popupOverlay: true });
    native.setBounds.mockResolvedValue({ ok: true });
    let rect = slotRect;
    vi.mocked(Element.prototype.getBoundingClientRect).mockImplementation(function (this: Element) {
      return this.hasAttribute('data-native-slot') ? rect : panelRect;
    });
    render(<NativeTab />);
    await flushFrame();
    expectVisible(true);

    rect = new DOMRect(80, 40, 300, 700);
    const corner = document.createElement('div');
    corner.getBoundingClientRect = () => new DOMRect(601, 41, 6, 6);
    document.body.append(corner);
    const release = registerNativeSurfaceOccluder(corner, 'local');
    expectVisible(false);
    release();
    corner.remove();
    await flushFrame();
    expect(native.setBounds).toHaveBeenLastCalledWith(expect.objectContaining({
      visible: true, bounds: { x: 80, y: 40, width: 300, height: 700 },
    }));
  });

  it('hides registered overlays without an animation frame and does not admit a failed hide', async () => {
    native.claim.mockResolvedValue({ alive: true, snapshot, popupOverlay: true });
    native.setBounds.mockResolvedValue({ ok: true });
    render(<NativeTab />);
    await flushFrame();
    native.setBounds.mockRejectedValue(new Error('hide was not applied'));
    const modal = document.createElement('div');
    document.body.append(modal);
    const release = registerNativeSurfaceOccluder(modal, 'modal');
    expectVisible(false);
    expect(modal.style.clipPath).toBe('inset(50%)');
    await act(async () => { await Promise.resolve(); });
    expect(modal.dispatchEvent(new Event('click', { cancelable: true }))).toBe(false);
    expect(modal.style.clipPath).toBe('inset(50%)');
    native.setBounds.mockResolvedValue({ ok: true });
    release();
    modal.remove();
  });

  it('admits clicks and Enter in an open confirmation only after a successful hide retry', async () => {
    native.claim.mockResolvedValue({ alive: true, snapshot, popupOverlay: true });
    native.setBounds.mockResolvedValue({ ok: true });
    vi.stubGlobal('MutationObserver', class { observe() {} disconnect() {} });
    render(<NativeTab />);
    await flushFrame();
    expectVisible(true);
    native.setBounds.mockRejectedValueOnce(new Error('temporary hide failure'));
    const onConfirm = vi.fn();
    const dialog = render(<ConfirmDialog open onOpenChange={vi.fn()} onConfirm={onConfirm}
      title="Permission" confirmText="Allow" requireTypedConfirmation={{ expected: 'allow', label: 'Type allow' }} />);
    const input = dialog.getByLabelText('Type allow');
    const button = dialog.getByRole('button', { name: 'Allow', hidden: true });
    const panel = input.closest('[style*="clip-path"]') as HTMLElement;
    expect(panel.style.clipPath).toBe('inset(50%)');
    fireEvent.change(input, { target: { value: 'allow' } });
    fireEvent.click(button);
    fireEvent.keyDown(input, { key: 'Enter' });
    expect(onConfirm).not.toHaveBeenCalled();
    await flushFrame();
    await flushFrame();
    expect(panel.style.clipPath).toBe('');
    fireEvent.click(button);
    fireEvent.keyDown(input, { key: 'Enter' });
    expect(onConfirm).toHaveBeenCalledTimes(2);
  });

  it('retires an unmounted watcher when the same surface is shown at a new location', async () => {
    native.claim.mockResolvedValue({ alive: true, snapshot, popupOverlay: true });
    native.setBounds.mockResolvedValue({ ok: true });
    let rect = slotRect;
    vi.mocked(Element.prototype.getBoundingClientRect).mockImplementation(function (this: Element) {
      return this.hasAttribute('data-native-slot') ? rect : panelRect;
    });
    const first = render(<NativeTab />);
    await flushFrame();
    expectVisible(true);
    native.setBounds.mockImplementation(async ({ visible }) => {
      if (!visible) throw new Error('temporary hide failure');
      return { ok: true };
    });
    first.unmount();
    native.setBounds.mockClear();
    await act(async () => { await Promise.resolve(); });
    rect = new DOMRect(80, 40, 300, 700);
    render(<NativeTab />);
    await flushFrame();
    expectVisible(true);
    expect(native.setBounds.mock.calls.filter(([input]) => !input.visible && input.revision !== undefined)).toEqual([]);
    native.setBounds.mockResolvedValue({ ok: true });
    native.setBounds.mockClear();
    const corner = document.createElement('div');
    corner.getBoundingClientRect = () => new DOMRect(601, 41, 6, 6);
    document.body.append(corner);
    const release = registerNativeSurfaceOccluder(corner, 'local');
    try {
      await flushFrame();
      expect(native.setBounds.mock.calls.filter(([input]) => !input.visible)).toEqual([]);
    } finally {
      release();
      corner.remove();
    }
  });

  it('restores a popup when a mounted drag preview moves out of its bounds', async () => {
    native.claim.mockResolvedValue({ alive: true, snapshot, popupOverlay: true });
    native.setBounds.mockResolvedValue({ ok: true });
    render(<NativeTab />);
    await flushFrame();
    expectVisible(true);

    let dragRect = new DOMRect(20, 40, 20, 20);
    const preview = document.createElement('div');
    preview.getBoundingClientRect = () => dragRect;
    document.body.append(preview);
    const release = registerNativeSurfaceOccluder(preview, 'local');
    try {
      dragRect = new DOMRect(601, 41, 20, 20);
      preview.style.transform = 'translateX(581px)';
      await flushFrame();
      expectVisible(false);
      dragRect = new DOMRect(20, 40, 20, 20);
      preview.style.transform = 'translateX(0px)';
      await flushFrame();
      expect(preview.isConnected).toBe(true);
      expectVisible(true);
    } finally {
      release();
      preview.remove();
    }
  });

  it('sends unchanged CSS bounds after resize so the host reapplies its new zoom once', async () => {
    native.claim.mockResolvedValue({ alive: true, snapshot, popupGeometry: true });
    vi.mocked(Element.prototype.getBoundingClientRect).mockReturnValue(new DOMRect(40, 40, 120, 120));
    let zoom = 1;
    const applied = vi.fn();
    native.setBounds.mockImplementation(async ({ bounds, visible }) => {
      if (visible) applied(toNativeSurfaceBounds(bounds, zoom, { width: 1200, height: 800 }));
      return { ok: true };
    });
    render(<NativeTab />);
    await flushFrame();
    expect(applied).toHaveBeenLastCalledWith({ x: 40, y: 40, width: 120, height: 120 });
    zoom = 1.25;
    fireEvent(window, new Event('resize'));
    await flushFrame();
    expect(applied).toHaveBeenLastCalledWith({ x: 50, y: 50, width: 150, height: 150 });
  });

});
