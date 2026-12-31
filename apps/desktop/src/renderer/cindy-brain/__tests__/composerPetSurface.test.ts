// @vitest-environment jsdom
import { afterEach, expect, it, vi } from 'vitest';
import { createPetSurface } from '../composerPetSurface';

function fixture(options?: Parameters<typeof createPetSurface>[1]) {
  vi.useFakeTimers();
  const observers = new Map<Element, () => void>();
  vi.stubGlobal('ResizeObserver', class {
    constructor(private resize: () => void) {}
    observe(target: Element) { observers.set(target, this.resize); }
    unobserve(target: Element) { observers.delete(target); }
    disconnect() {
      for (const [target, callback] of observers) if (callback === this.resize) observers.delete(target);
    }
  });
  vi.spyOn(document, 'visibilityState', 'get').mockReturnValue('visible');
  const area = document.createElement('section');
  area.dataset.petBounds = '';
  const anchor = document.createElement('div');
  const pet = document.createElement('div');
  const captured = new Set<number>();
  pet.setPointerCapture = id => { captured.add(id); };
  pet.hasPointerCapture = id => captured.has(id);
  pet.releasePointerCapture = id => { captured.delete(id); };
  area.getBoundingClientRect = () => new DOMRect(100, 20, 600, 480);
  anchor.getBoundingClientRect = () => new DOMRect(180, 420, 400, 80);
  pet.getBoundingClientRect = () => new DOMRect(280, 380, 40, 40);
  const strip = document.createElement('div');
  area.className = 'wallpaper-composer-zone';
  document.body.append(area); area.append(strip, anchor); anchor.append(pet);
  const send = vi.fn();
  const surface = createPetSurface({ current: pet }, options);
  const disconnect = surface.connect(send);
  const pointer = (kind: string, x: number, y: number) => {
    const event = new MouseEvent('pointer' + kind, { bubbles: true, clientX: x, clientY: y });
    Object.assign(event, { pointerId: 1, pointerType: 'mouse', isPrimary: true });
    pet.dispatchEvent(event);
  };
  return { pet, send, surface, pointer, disconnect, captured, strip, observers };
}

afterEach(() => {
  document.body.replaceChildren(); vi.useRealTimers(); vi.restoreAllMocks(); vi.unstubAllGlobals();
});

it('bounds drag and landing, keeps capture through activity changes and cancels on removal', () => {
  const { pet, send, surface, pointer, disconnect, captured } = fixture();
  expect(send).toHaveBeenCalledWith(expect.objectContaining({ kind: 'layout', maxLeft: 360, minDragLeft: -80, maxDragLeft: 480, minLift: -80, maxLift: 360 }));
  pointer('down', 290, 390);
  surface.activity('running');
  pointer('move', 1020, -200);
  vi.advanceTimersByTime(20);
  expect(send).toHaveBeenCalledWith(expect.objectContaining({ kind: 'drag', left: 480, lift: 360 }));
  pointer('up', 1020, -200);
  expect(pet.style.pointerEvents).toBe('none');
  surface.position(120, 30);
  vi.advanceTimersByTime(20);
  expect(pet.style.left).toBe('120px');
  vi.advanceTimersByTime(1800);
  expect(send).toHaveBeenCalledWith({ kind: 'land', left: 120 });
  pointer('down', 305, 400);
  disconnect();
  expect(captured.size).toBe(0);
  send.mockClear();
  pointer('move', 299, 250); surface.typing(220); vi.runAllTimers();
  expect(send).not.toHaveBeenCalled();
});

it('only sends relative coordinates and coalesces pointer moves without exposing input', () => {
  const { send, surface, pointer, disconnect } = fixture();
  send.mockClear();
  pointer('move', 300, 400); pointer('move', 282, 387);
  vi.advanceTimersByTime(20);
  expect(send).toHaveBeenCalledOnce();
  expect(send).toHaveBeenCalledWith({ kind: 'pointer', x: 2, y: 7, left: 360 * .28, lift: 0 });
  surface.typing(220);
  expect(send).toHaveBeenLastCalledWith({ kind: 'typing', caret: 40 });
  vi.advanceTimersByTime(650);
  expect(send).toHaveBeenLastCalledWith({ kind: 'typingend' });
  disconnect();
});

it('treats the group pane and detached pet hit area as one pointer region', () => {
  const { pet, surface, send, pointer, disconnect } = fixture({ requireAnchor: true });
  const pane = document.createElement('main');
  pane.dataset.petBounds = '';
  const thread = document.createElement('aside');
  pet.closest('[data-pet-bounds]')!.append(pane, thread);
  surface.anchor(pane);
  const leave = (from: Element, to: Element | null) => {
    from.dispatchEvent(new MouseEvent('pointerleave', { relatedTarget: to }));
  };
  send.mockClear();

  pointer('move', 300, 400);
  leave(pet, pane);
  leave(pane, pet);
  vi.advanceTimersByTime(20);
  expect(send.mock.calls.map(([event]) => event.kind)).toEqual(['exit', 'pointer']);

  for (const target of [thread, null]) {
    send.mockClear();
    pointer('enter', 300, 400);
    pointer('move', 310, 405);
    leave(pet, target);
    vi.advanceTimersByTime(20);
    expect(send.mock.calls.map(([event]) => event.kind)).toEqual(['enter', 'exit', 'leave']);
  }
  disconnect();
});

it('uses the current group pane for drag bounds when the pet lives outside the keyed chat', () => {
  const { pet, surface, send, disconnect, observers, pointer } = fixture();
  const pane = document.createElement('main');
  pane.dataset.petBounds = '';
  pane.getBoundingClientRect = () => new DOMRect(100, 20, 480, 480);
  const field = document.createElement('div');
  field.getBoundingClientRect = () => new DOMRect(180, 420, 320, 80);
  pet.closest('[data-pet-bounds]')!.append(pane);
  pane.append(field);
  surface.anchor(field);
  expect(send).toHaveBeenLastCalledWith(expect.objectContaining({ kind: 'layout', maxDragLeft: 360, maxLeft: 280 }));
  pane.getBoundingClientRect = () => new DOMRect(100, 20, 400, 480);
  field.getBoundingClientRect = () => new DOMRect(140, 420, 320, 80);
  observers.get(pane)?.();
  expect(send).toHaveBeenLastCalledWith(expect.objectContaining({ kind: 'layout', minDragLeft: -40, maxDragLeft: 320 }));
  pointer('down', 290, 390);
  pointer('move', 320, 390);
  vi.advanceTimersByTime(20);
  expect(send).toHaveBeenLastCalledWith(expect.objectContaining({ kind: 'drag' }));
  pointer('up', 320, 390);
  const nextPane = pane.cloneNode(true) as HTMLElement;
  pane.replaceWith(nextPane);
  surface.anchor(nextPane.firstElementChild as HTMLElement);
  expect(observers.has(pane)).toBe(false);
  expect(observers.has(nextPane)).toBe(true);
  surface.anchor(null);
  expect(observers.has(nextPane)).toBe(false);
  disconnect();
});

it('follows a fixed-size group field when a migration notice appears and disappears below it', () => {
  const { pet, surface, observers, send, disconnect } = fixture();
  const pane = document.createElement('main');
  pane.dataset.petBounds = '';
  pet.parentElement!.getBoundingClientRect = () => new DOMRect(100, 20, 600, 480);
  pane.getBoundingClientRect = pet.parentElement!.getBoundingClientRect;
  const timeline = document.createElement('div');
  const dock = document.createElement('div');
  timeline.dataset.petLayout = dock.dataset.petLayout = '';
  const field = document.createElement('div');
  let top = 420;
  field.getBoundingClientRect = () => new DOMRect(180, top, 400, 60);
  pet.closest('[data-pet-bounds]')!.append(pane);
  pane.append(timeline, dock);
  dock.append(field);
  surface.anchor(field);
  expect(pet.style.bottom).toBe('calc(100% - 400px)');
  for (const nextTop of [360, 420]) {
    top = nextTop;
    observers.get(timeline)?.();
    expect(pet.style.bottom).toBe('calc(100% - ' + (top - 20) + 'px)');
    expect(send).toHaveBeenLastCalledWith(expect.objectContaining({ kind: 'layout', maxLift: top - 60 }));
  }
  top = 380;
  observers.get(dock)?.();
  expect(pet.style.bottom).toBe('calc(100% - 360px)');
  surface.anchor(null);
  expect(observers.has(timeline)).toBe(false);
  expect(observers.has(dock)).toBe(false);
  disconnect();
});

it('keeps the same surface and perch when the composer is replaced by a confirmation card', () => {
  const onMenu = vi.fn();
  const { pet, send, surface, disconnect } = fixture({ overhang: 12, onMenu });
  const input = document.createElement('div');
  document.body.append(input);
  input.getBoundingClientRect = () => new DOMRect(200, 450, 300, 60);
  surface.anchor(input);
  expect(pet.style.bottom).toBe('calc(100% - 42px)');
  expect(send).toHaveBeenLastCalledWith(expect.objectContaining({ kind: 'layout', overhang: 12, maxLift: 402, maxLeft: 260 }));
  surface.activity('waiting');
  surface.anchor(null);
  expect(send).toHaveBeenCalledWith({ kind: 'activity', state: 'waiting' });
  expect(send).toHaveBeenLastCalledWith(expect.objectContaining({ kind: 'layout', activity: 'waiting', maxLift: 372, left: 360 * .28 }));
  pet.closest('[data-pet-bounds]')!.dispatchEvent(new MouseEvent('pointermove', { clientX: 300, clientY: 395 }));
  vi.advanceTimersByTime(20);
  expect(send).toHaveBeenLastCalledWith(expect.objectContaining({ kind: 'pointer', x: 20, y: 15 }));
  pet.dispatchEvent(new MouseEvent('contextmenu', { clientX: 300, clientY: 395 }));
  expect(onMenu).toHaveBeenCalledWith({ x: 300, y: 395 });
  expect(send).toHaveBeenLastCalledWith(expect.objectContaining({ kind: 'contextmenu', x: 20, y: 15 }));
  surface.menu('hide');
  expect(send).toHaveBeenLastCalledWith({ kind: 'menu', id: 'hide' });
  disconnect();
  expect(onMenu).toHaveBeenLastCalledWith(null);
  send.mockClear();
  surface.menu('hide');
  expect(send).not.toHaveBeenCalled();
});

it('allows a drop below the input and repeated bounces until the page settles on the composer', () => {
  const { pet, send, surface, pointer, disconnect } = fixture();
  pointer('down', 290, 390);
  pointer('up', 10, 720);
  expect(send).toHaveBeenCalledWith(expect.objectContaining({ kind: 'drop', left: -80, lift: -80 }));
  for (const lift of [70, 0, 40, 0, 15]) {
    surface.position(-20, lift);
    vi.advanceTimersByTime(20);
    expect(pet.style.translate).toBe('0 ' + -lift + 'px');
    expect(pet.style.pointerEvents).toBe('none');
  }
  expect(send).not.toHaveBeenCalledWith(expect.objectContaining({ kind: 'land' }));
  surface.position(-10, 0, true);
  vi.advanceTimersByTime(20);
  expect(send).toHaveBeenLastCalledWith({ kind: 'land', left: 0 });
  expect(pet.style.pointerEvents).toBe('auto');
  surface.position(510, 150);
  vi.advanceTimersByTime(1850);
  expect(pet.style.left).toBe('360px');
  expect(pet.style.translate).toBe('0 0px');
  expect(send.mock.calls.filter(([e]) => e.kind === 'land')).toHaveLength(1);
  disconnect();
});

it('releases capture, stops sending and restores fresh layout when the plugin hides and shows', () => {
  const { pet, send, surface, pointer, captured, disconnect } = fixture();
  pointer('down', 290, 390);
  surface.visibility(false);
  expect(captured.size).toBe(0);
  expect(pet.style.visibility).toBe('hidden');
  expect(pet.style.pointerEvents).toBe('none');
  send.mockClear();
  pointer('down', 290, 390);
  pointer('move', 310, 400);
  surface.activity('waiting');
  surface.typing(225);
  surface.position(50, 30);
  vi.advanceTimersByTime(700);
  expect(send).not.toHaveBeenCalled();
  surface.visibility(true);
  expect(pet.style.visibility).toBe('');
  expect(pet.style.pointerEvents).toBe('auto');
  expect(send).toHaveBeenCalledWith(expect.objectContaining({ kind: 'layout', activity: 'waiting', left: 360 * .28 }));
  disconnect();
});

it.each(['visibility', 'anchor'] as const)('syncs a hidden scope change when %s is restored last', last => {
  const { surface, send, disconnect } = fixture({ requireAnchor: true });
  const field = document.createElement('div');
  field.getBoundingClientRect = () => new DOMRect(180, 420, 400, 80);
  document.body.append(field);
  surface.anchor(field);
  surface.activity('running');
  surface.visibility(false);
  surface.anchor(null);
  send.mockClear();
  surface.switchScope('waiting');
  surface.switchScope('running');
  surface.activity('idle');
  const restore = {
    visibility: () => surface.visibility(true),
    anchor: () => surface.anchor(field),
  };
  restore[last === 'visibility' ? 'anchor' : 'visibility']();
  expect(send).not.toHaveBeenCalled();
  restore[last]();
  expect(send).toHaveBeenNthCalledWith(1, { kind: 'activity', state: 'idle', reset: true });
  expect(send).toHaveBeenNthCalledWith(2, expect.objectContaining({ kind: 'layout', activity: 'idle' }));
  surface.visibility(false);
  surface.visibility(true);
  expect(send.mock.calls.filter(([event]) => event.reset === true)).toHaveLength(1);
  disconnect();
});

it('reports only the relative status target and state and clears it when hidden', async () => {
  const { strip, surface, send, disconnect } = fixture();
  expect(send).toHaveBeenCalledWith(expect.objectContaining({ kind: 'layout', status: null }));
  strip.innerHTML = '<div data-running-status-label aria-hidden="false"><span data-pet-status="waiting">private</span></div>';
  const label = strip.querySelector('span')!;
  label.getBoundingClientRect = () => new DOMRect(190, 390, 80, 20);
  await Promise.resolve();
  expect(send).toHaveBeenLastCalledWith({ kind: 'status', status: { state: 'waiting', x: 50, y: -20 } });
  const input = document.createElement('div');
  document.body.append(input);
  input.getBoundingClientRect = () => input.isConnected ? new DOMRect(180, 420, 400, 80) : new DOMRect();
  surface.anchor(input);
  input.remove();
  send.mockClear();
  label.dataset.petStatus = 'working';
  await Promise.resolve();
  expect(send).not.toHaveBeenCalled();
  surface.anchor(null);
  expect(send).toHaveBeenLastCalledWith(expect.objectContaining({ kind: 'layout', status: { state: 'working', x: 50, y: -20 } }));
  surface.visibility(false);
  surface.visibility(true);
  expect(send).toHaveBeenLastCalledWith(expect.objectContaining({ kind: 'layout', status: { state: 'working', x: 50, y: -20 } }));
  label.parentElement!.setAttribute('aria-hidden', 'true');
  await Promise.resolve();
  expect(send).toHaveBeenLastCalledWith({ kind: 'status', status: null });
  disconnect();
  send.mockClear();
  label.parentElement!.setAttribute('aria-hidden', 'false');
  await Promise.resolve();
  expect(send).not.toHaveBeenCalled();
});

it('ends typing exactly once on blur and when switching to a confirmation card', () => {
  const { surface, send, disconnect } = fixture();
  const input = document.createElement('div');
  document.body.append(input);
  input.getBoundingClientRect = () => new DOMRect(180, 420, 400, 80);
  surface.anchor(input);
  surface.typing(220);
  window.dispatchEvent(new Event('blur'));
  expect(send.mock.calls.filter(([e]) => e.kind === 'typingend')).toHaveLength(1);
  surface.typing(230);
  surface.anchor(null);
  expect(send.mock.calls.filter(([e]) => e.kind === 'typingend')).toHaveLength(2);
  vi.advanceTimersByTime(700);
  expect(send.mock.calls.filter(([e]) => e.kind === 'typingend')).toHaveLength(2);
  disconnect();
});

it('clears active interaction after the group field detaches while the pet remains mounted', () => {
  const { pet, surface, send, pointer, captured, disconnect } = fixture({ requireAnchor: true });
  const field = document.createElement('div');
  field.getBoundingClientRect = () => new DOMRect(180, 420, 400, 80);
  pet.closest('[data-pet-bounds]')!.append(field);
  surface.anchor(field);
  surface.typing(220);
  pointer('down', 290, 390);
  pointer('move', 310, 370);
  vi.advanceTimersByTime(20);
  pointer('move', 320, 360);

  field.remove();
  send.mockClear();
  surface.typing(230);
  pointer('move', 330, 350);
  surface.anchor(null);
  vi.advanceTimersByTime(2000);
  expect(captured.size).toBe(0);
  expect(send.mock.calls.map(([event]) => event.kind)).toEqual(['typingend', 'cancel', 'land', 'leave']);

  pet.closest('[data-pet-bounds]')!.append(field);
  surface.anchor(field);
  expect(send).toHaveBeenLastCalledWith(expect.objectContaining({ kind: 'layout', lift: 0 }));
  disconnect();
});

it('cancels active interaction, resets activity quietly and refreshes status on scope switch', () => {
  const { strip, surface, send, pointer, captured, disconnect } = fixture();
  surface.activity('running');
  pointer('down', 290, 390);
  surface.typing(220);
  strip.innerHTML = '<div data-running-status-label aria-hidden="false"><span data-pet-status="waiting">private</span></div>';
  const label = strip.querySelector('span')!;
  label.getBoundingClientRect = () => new DOMRect(190, 390, 80, 20);
  send.mockClear();
  surface.switchScope('idle');
  expect(captured.size).toBe(0);
  expect(send).toHaveBeenCalledWith({ kind: 'typingend' });
  expect(send).toHaveBeenCalledWith({ kind: 'cancel' });
  expect(send).toHaveBeenCalledWith({ kind: 'leave' });
  expect(send).toHaveBeenCalledWith({ kind: 'activity', state: 'idle', reset: true });
  expect(send).toHaveBeenLastCalledWith({ kind: 'status', status: { state: 'waiting', x: 50, y: -20 } });
  disconnect();
});
