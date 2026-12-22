// @vitest-environment jsdom

import { describe, expect, it, vi } from 'vitest';

import {
  isNativeSurfaceOccluded,
  refreshNativeSurfaceOcclusion,
  registerNativeSurfaceOccluder,
  subscribeNativeSurfaceOcclusion,
} from '../nativeSurfaceOcclusion';

const slot = { x: 10, y: 10, width: 100, height: 100 };

function overlay(document: Document, x = 0, y = 0) {
  const node = document.createElement('div');
  document.body.append(node);
  node.getBoundingClientRect = () => new DOMRect(x, y, 3, 3);
  return node;
}

describe('native surface occlusion', () => {
  it('isolates modal coverage by host document', () => {
    const owner = document.implementation.createHTMLDocument();
    const other = document.implementation.createHTMLDocument();
    const release = registerNativeSurfaceOccluder(overlay(owner), 'modal');
    expect(isNativeSurfaceOccluded(owner, slot)).toBe(true);
    expect(isNativeSurfaceOccluded(other, slot)).toBe(false);
    release();
    expect(isNativeSurfaceOccluded(owner, slot)).toBe(false);
  });

  it.each([[9, 9], [108, 9], [9, 108], [108, 108]])('detects overlap at a corner without pointer hit testing (%s, %s)', (x, y) => {
    const owner = document.implementation.createHTMLDocument();
    const node = overlay(owner, x, y);
    node.style.pointerEvents = 'none';
    const release = registerNativeSurfaceOccluder(node, 'local');
    expect(isNativeSurfaceOccluded(owner, slot)).toBe(true);
    release();
    expect(isNativeSurfaceOccluded(owner, slot)).toBe(false);
  });

  it('does not block an adjacent layer and recomputes a dragged layer after movement', () => {
    const owner = document.implementation.createHTMLDocument();
    const node = overlay(owner, 110, 50);
    registerNativeSurfaceOccluder(node, 'local');
    expect(isNativeSurfaceOccluded(owner, slot)).toBe(false);
    node.getBoundingClientRect = () => new DOMRect(109, 50, 3, 3);
    expect(isNativeSurfaceOccluded(owner, slot)).toBe(true);
  });

  it('retains nested tokens until each mounted layer has finished exiting', () => {
    const owner = document.implementation.createHTMLDocument();
    const dialog = overlay(owner);
    const first = registerNativeSurfaceOccluder(dialog, 'modal');
    const second = registerNativeSurfaceOccluder(overlay(owner, 15, 15), 'local');
    dialog.setAttribute('data-state', 'closed');
    expect(isNativeSurfaceOccluded(owner, slot)).toBe(true);
    second();
    second();
    expect(isNativeSurfaceOccluded(owner, slot)).toBe(true);
    first();
    expect(isNativeSurfaceOccluded(owner, slot)).toBe(false);
  });

  it('keeps the affected surface hidden even when a closing animation moves the layer away', () => {
    const owner = document.implementation.createHTMLDocument();
    const node = overlay(owner, 12, 12);
    const surface = { bounds: () => [slot], hide: vi.fn(), sync: vi.fn() };
    const unsubscribe = subscribeNativeSurfaceOcclusion(owner, surface);
    const release = registerNativeSurfaceOccluder(node, 'local');
    node.setAttribute('data-state', 'closed');
    node.getBoundingClientRect = () => new DOMRect(500, 500, 3, 3);
    expect(isNativeSurfaceOccluded(owner, slot, surface)).toBe(true);
    release();
    expect(isNativeSurfaceOccluded(owner, slot, surface)).toBe(false);
    unsubscribe();
  });

  it('requests a hide immediately and keeps a layer inactive until every surface confirms', async () => {
    const owner = document.implementation.createHTMLDocument();
    let confirm!: () => void;
    const hide = vi.fn(() => new Promise<void>(resolve => { confirm = resolve; }));
    let confirmSecond!: () => void;
    const second = new Promise<void>(resolve => { confirmSecond = resolve; });
    const sync = vi.fn();
    const unsubscribe = subscribeNativeSurfaceOcclusion(owner, { bounds: () => [slot], hide, sync });
    const unsubscribeSecond = subscribeNativeSurfaceOcclusion(owner, { bounds: () => [slot], hide: () => second, sync: vi.fn() });
    const node = overlay(owner, 12, 12);
    const release = registerNativeSurfaceOccluder(node, 'local');
    expect(hide).toHaveBeenCalledOnce();
    expect(sync).not.toHaveBeenCalled();
    expect(node.style.clipPath).toBe('inset(50%)');
    expect(node.dispatchEvent(new Event('click', { cancelable: true }))).toBe(false);
    confirm();
    await Promise.resolve();
    await Promise.resolve();
    expect(node.style.clipPath).toBe('inset(50%)');
    confirmSecond();
    await Promise.resolve();
    await Promise.resolve();
    expect(node.style.clipPath).toBe('');
    release();
    expect(sync).toHaveBeenCalledOnce();
    unsubscribe();
    unsubscribeSecond();
  });

  it('keeps a shared overlay gated until all of its tokens release', async () => {
    const owner = document.implementation.createHTMLDocument();
    let confirm!: () => void;
    const pending = new Promise<void>(resolve => { confirm = resolve; });
    const unsubscribe = subscribeNativeSurfaceOcclusion(owner, { bounds: () => [slot], hide: () => pending, sync: vi.fn() });
    const node = overlay(owner, 12, 12);
    const first = registerNativeSurfaceOccluder(node, 'local');
    const second = registerNativeSurfaceOccluder(node, 'local');
    first();
    expect(node.style.clipPath).toBe('inset(50%)');
    confirm();
    await Promise.resolve();
    await Promise.resolve();
    expect(node.style.clipPath).toBe('');
    second();
    unsubscribe();
  });

  it('keeps the overlay inactive after a hide fails and ignores a superseded acknowledgement', async () => {
    const owner = document.implementation.createHTMLDocument();
    let confirm!: () => void;
    const first = new Promise<void>(resolve => { confirm = resolve; });
    const failed = Promise.reject(new Error('native hide failed'));
    const hide = vi.fn().mockReturnValueOnce(first).mockReturnValue(failed);
    const unsubscribe = subscribeNativeSurfaceOcclusion(owner, { bounds: () => [slot], hide, sync: vi.fn() });
    const node = overlay(owner, 12, 12);
    const release = registerNativeSurfaceOccluder(node, 'local');
    refreshNativeSurfaceOcclusion(owner);
    confirm();
    await Promise.resolve();
    await Promise.resolve();
    expect(node.style.clipPath).toBe('inset(50%)');
    expect(node.dispatchEvent(new Event('click', { cancelable: true }))).toBe(false);
    release();
    unsubscribe();
  });
});
