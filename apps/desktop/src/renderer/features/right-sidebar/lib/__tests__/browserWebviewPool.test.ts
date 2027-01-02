// @vitest-environment jsdom

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import {
  BROWSER_WEBVIEW_PARKED_PAUSE_DELAY_MS,
  BROWSER_WEBVIEW_POOL_CAPACITY,
  browserWebviewPool,
} from '../browserWebviewPool';

describe('browserWebviewPool', () => {
  afterEach(() => {
    for (const tabId of browserWebviewPool.inspectTabIds()) {
      browserWebviewPool.release(tabId);
    }
  });

  it('has capacity 5', () => {
    expect(BROWSER_WEBVIEW_POOL_CAPACITY).toBe(5);
  });

  it('acquire returns same entry on repeated tabId', () => {
    const a1 = browserWebviewPool.acquire('tab-a');
    const a2 = browserWebviewPool.acquire('tab-a');
    expect(a2).toBe(a1);
    expect(a2.wrapper).toBe(a1.wrapper);
    expect(a2.webview).toBe(a1.webview);
  });

  it('notifies only when a new entry is created', () => {
    const onEntryCreated = vi.fn();
    const unsub = browserWebviewPool.onEntryCreated(onEntryCreated);

    browserWebviewPool.acquire('tab-a');
    browserWebviewPool.acquire('tab-a');

    expect(onEntryCreated).toHaveBeenCalledOnce();
    expect(onEntryCreated).toHaveBeenCalledWith('tab-a');
    unsub();
  });

  it('captures guest failure before hook listeners bind and clears it on recovery', () => {
    const entry = browserWebviewPool.acquire('tab-a');
    const gone = new Event('render-process-gone');
    Object.defineProperty(gone, 'details', { value: { reason: 'crashed' } });

    entry.webview.dispatchEvent(gone);
    expect(entry.guestFailure).toEqual({ kind: 'render-process-gone', reason: 'crashed' });

    entry.webview.dispatchEvent(new Event('did-start-loading'));
    expect(entry.guestFailure).toBeNull();

    entry.webview.dispatchEvent(new Event('unresponsive'));
    expect(entry.guestFailure).toEqual({ kind: 'unresponsive', reason: 'unresponsive' });

    entry.webview.dispatchEvent(new Event('responsive'));
    expect(entry.guestFailure).toBeNull();
  });

  it('broadcasts guest window.close() to onGuestClose subscribers', () => {
    const onGuestClose = vi.fn();
    const unsub = browserWebviewPool.onGuestClose(onGuestClose);

    const entry = browserWebviewPool.acquire('tab-a');
    entry.webview.dispatchEvent(new Event('close'));

    expect(onGuestClose).toHaveBeenCalledWith('tab-a');
    expect(browserWebviewPool.peek('tab-a')).not.toBeNull();

    unsub();
    entry.webview.dispatchEvent(new Event('close'));
    expect(onGuestClose).toHaveBeenCalledOnce();
  });

  it('guest close listener throw does not break the pool', () => {
    const unsub = browserWebviewPool.onGuestClose(() => {
      throw new Error('guest-close listener exploded');
    });
    const entry = browserWebviewPool.acquire('tab-a');
    expect(() => entry.webview.dispatchEvent(new Event('close'))).not.toThrow();
    unsub();
  });

  it('creates webviews with allowpopups so main can route popups into tabs', () => {
    const entry = browserWebviewPool.acquire('tab-a');
    expect(entry.webview.getAttribute('allowpopups')).toBe('true');
  });

  it('LRU evicts the oldest entry when capacity exceeded', () => {
    browserWebviewPool.acquire('tab-1');
    browserWebviewPool.acquire('tab-2');
    browserWebviewPool.acquire('tab-3');
    browserWebviewPool.acquire('tab-4');
    browserWebviewPool.acquire('tab-5');
    expect(browserWebviewPool.inspectTabIds()).toEqual([
      'tab-1', 'tab-2', 'tab-3', 'tab-4', 'tab-5',
    ]);
    browserWebviewPool.acquire('tab-6');
    expect(browserWebviewPool.inspectTabIds()).toEqual([
      'tab-2', 'tab-3', 'tab-4', 'tab-5', 'tab-6',
    ]);
    expect(browserWebviewPool.peek('tab-1')).toBeNull();
  });

  it('touch updates lastAccess and changes eviction order', () => {
    browserWebviewPool.acquire('tab-1');
    browserWebviewPool.acquire('tab-2');
    browserWebviewPool.acquire('tab-3');
    browserWebviewPool.acquire('tab-4');
    browserWebviewPool.acquire('tab-5');
    browserWebviewPool.touch('tab-1');
    browserWebviewPool.acquire('tab-6');
    expect(browserWebviewPool.peek('tab-1')).not.toBeNull();
    expect(browserWebviewPool.peek('tab-2')).toBeNull();
  });

  it('release removes entry and wrapper from DOM', () => {
    const entry = browserWebviewPool.acquire('tab-a');
    expect(entry.wrapper.isConnected).toBe(true);
    browserWebviewPool.release('tab-a');
    expect(entry.wrapper.isConnected).toBe(false);
    expect(browserWebviewPool.peek('tab-a')).toBeNull();
  });

  it('release on unknown tabId is a no-op', () => {
    expect(() => browserWebviewPool.release('does-not-exist')).not.toThrow();
  });

  it('repeated acquire after release re-creates entry', () => {
    const first = browserWebviewPool.acquire('tab-a');
    browserWebviewPool.release('tab-a');
    const second = browserWebviewPool.acquire('tab-a');
    expect(second).not.toBe(first);
    expect(second.wrapper).not.toBe(first.wrapper);
  });

  it('pinForAutomation makes LRU skip the pinned tab', () => {
    browserWebviewPool.acquire('tab-1');
    browserWebviewPool.acquire('tab-2');
    browserWebviewPool.acquire('tab-3');
    browserWebviewPool.acquire('tab-4');
    browserWebviewPool.acquire('tab-5');
    expect(browserWebviewPool.pinForAutomation('tab-1')).toBe(true);
    browserWebviewPool.acquire('tab-6');
    expect(browserWebviewPool.peek('tab-1')).not.toBeNull();
    expect(browserWebviewPool.peek('tab-2')).toBeNull();
  });

  it('pinForAutomation is idempotent (repeat returns false)', () => {
    expect(browserWebviewPool.pinForAutomation('tab-1')).toBe(true);
    expect(browserWebviewPool.pinForAutomation('tab-1')).toBe(false);
    expect(browserWebviewPool.isPinnedForAutomation('tab-1')).toBe(true);
  });

  it('unpinForAutomation drops the pin and returns true on transition', () => {
    browserWebviewPool.pinForAutomation('tab-1');
    expect(browserWebviewPool.unpinForAutomation('tab-1')).toBe(true);
    expect(browserWebviewPool.unpinForAutomation('tab-1')).toBe(false);
    expect(browserWebviewPool.isPinnedForAutomation('tab-1')).toBe(false);
  });

  it('release auto-unpins and fires both release + pin listeners', () => {
    const onRelease = vi.fn();
    const onPin = vi.fn();
    const unsubRelease = browserWebviewPool.onRelease(onRelease);
    const unsubPin = browserWebviewPool.onPinChange(onPin);

    browserWebviewPool.acquire('tab-a');
    browserWebviewPool.pinForAutomation('tab-a');
    onPin.mockClear();

    browserWebviewPool.release('tab-a');

    expect(onRelease).toHaveBeenCalledWith('tab-a');
    expect(onPin).toHaveBeenCalledWith('tab-a', false);
    expect(browserWebviewPool.isPinnedForAutomation('tab-a')).toBe(false);

    unsubRelease();
    unsubPin();
  });

  it('LRU evict fires release listener (caller can sync state to main)', () => {
    const onRelease = vi.fn();
    const unsub = browserWebviewPool.onRelease(onRelease);

    browserWebviewPool.acquire('tab-1');
    browserWebviewPool.acquire('tab-2');
    browserWebviewPool.acquire('tab-3');
    browserWebviewPool.acquire('tab-4');
    browserWebviewPool.acquire('tab-5');
    browserWebviewPool.acquire('tab-6');

    expect(onRelease).toHaveBeenCalledWith('tab-1');
    unsub();
  });

  it('LRU fallback evicts oldest pinned tab when every entry is pinned', () => {
    browserWebviewPool.acquire('tab-1');
    browserWebviewPool.acquire('tab-2');
    browserWebviewPool.acquire('tab-3');
    browserWebviewPool.acquire('tab-4');
    browserWebviewPool.acquire('tab-5');
    browserWebviewPool.pinForAutomation('tab-1');
    browserWebviewPool.pinForAutomation('tab-2');
    browserWebviewPool.pinForAutomation('tab-3');
    browserWebviewPool.pinForAutomation('tab-4');
    browserWebviewPool.pinForAutomation('tab-5');

    browserWebviewPool.acquire('tab-6');

    expect(browserWebviewPool.peek('tab-1')).toBeNull();
    expect(browserWebviewPool.peek('tab-6')).not.toBeNull();
  });

  it('listener throw does not break pool mutation', () => {
    browserWebviewPool.onRelease(() => {
      throw new Error('release listener exploded');
    });
    browserWebviewPool.onPinChange(() => {
      throw new Error('pin listener exploded');
    });
    browserWebviewPool.onEntryCreated(() => {
      throw new Error('entry-created listener exploded');
    });

    expect(() => browserWebviewPool.acquire('tab-a')).not.toThrow();
    expect(() => browserWebviewPool.pinForAutomation('tab-a')).not.toThrow();
    expect(() => browserWebviewPool.release('tab-a')).not.toThrow();
    expect(browserWebviewPool.peek('tab-a')).toBeNull();
  });

  it('unsubscribe removes the listener', () => {
    const onRelease = vi.fn();
    const onEntryCreated = vi.fn();
    const unsubRelease = browserWebviewPool.onRelease(onRelease);
    const unsubEntryCreated = browserWebviewPool.onEntryCreated(onEntryCreated);
    unsubRelease();
    unsubEntryCreated();

    browserWebviewPool.acquire('tab-a');
    browserWebviewPool.release('tab-a');

    expect(onRelease).not.toHaveBeenCalled();
    expect(onEntryCreated).not.toHaveBeenCalled();
  });

  it('mounts the permanent layer inside #root when present and keeps parked entries non-zero', () => {
    document.getElementById('browser-webview-pool')?.remove();
    const root = document.createElement('div');
    root.id = 'root';
    document.body.appendChild(root);
    try {
      const entry = browserWebviewPool.acquire('tab-root');
      const container = document.getElementById('browser-webview-pool')!;
      expect(container.parentElement).toBe(root);
      expect(container.hasAttribute('data-swipe-nav-ignore')).toBe(true);
      expect(container.style.zIndex).toBe('');
      expect(entry.wrapper.parentElement).toBe(container);
      expect(entry.wrapper.dataset.poolPresentation).toBe('parked');
      expect(entry.wrapper.style.width).toBe('1280px');
      expect(entry.wrapper.style.height).toBe('720px');
      expect(entry.wrapper.style.zIndex).toBe('-1');
      expect(entry.wrapper.style.opacity).toBe('0');
      expect(entry.wrapper.style.pointerEvents).toBe('none');
    } finally {
      browserWebviewPool.release('tab-root');
      document.getElementById('browser-webview-pool')?.remove();
      root.remove();
    }
  });

  it('projects to slot bounds without reparenting and preserves last visible size when parked', () => {
    const entry = browserWebviewPool.acquire('tab-proj');
    const container = entry.wrapper.parentElement!;
    const slotA = document.createElement('div');
    const slotB = document.createElement('div');

    browserWebviewPool.projectToSlot('tab-proj', slotA, {
      left: 320.25,
      top: 64.5,
      width: 540,
      height: 680,
      clipInset: { top: 0, right: 12, bottom: 0, left: 0 },
    });

    expect(entry.wrapper.parentElement).toBe(container);
    expect(entry.wrapper.dataset.poolPresentation).toBe('visible');
    expect(entry.wrapper.style.left).toBe('320.25px');
    expect(entry.wrapper.style.top).toBe('64.5px');
    expect(entry.wrapper.style.width).toBe('540px');
    expect(entry.wrapper.style.height).toBe('680px');
    expect(entry.wrapper.style.opacity).toBe('1');
    expect(entry.wrapper.style.zIndex).toBe('1');
    expect(entry.wrapper.style.pointerEvents).toBe('');
    expect(entry.wrapper.style.clipPath).toBe('inset(0px 12px 0px 0px)');
    expect(entry.wrapper.getAttribute('aria-hidden')).toBeNull();

    browserWebviewPool.projectToSlot('tab-proj', slotB, {
      left: 100,
      top: 40,
      width: 480,
      height: 600,
    });
    browserWebviewPool.park('tab-proj', slotA);
    expect(entry.wrapper.dataset.poolPresentation).toBe('visible');
    expect(entry.wrapper.style.left).toBe('100px');

    browserWebviewPool.park('tab-proj', slotB);
    expect(entry.wrapper.parentElement).toBe(container);
    expect(entry.wrapper.dataset.poolPresentation).toBe('parked');
    expect(entry.wrapper.style.width).toBe('480px');
    expect(entry.wrapper.style.height).toBe('600px');
    expect(entry.wrapper.style.opacity).toBe('0');
    expect(entry.wrapper.style.zIndex).toBe('-1');
    expect(entry.wrapper.style.pointerEvents).toBe('none');
    expect(entry.wrapper.getAttribute('aria-hidden')).toBe('true');
    expect(entry.wrapper.hasAttribute('inert')).toBe(true);
    expect(entry.webview.getAttribute('tabindex')).toBe('-1');
  });

  it('blurs a focused webview and marks it inert when parked, then restores focusability when projected', () => {
    const entry = browserWebviewPool.acquire('tab-focus');
    const slot = document.createElement('div');
    expect(entry.wrapper.hasAttribute('inert')).toBe(true);
    expect(entry.webview.getAttribute('tabindex')).toBe('-1');

    browserWebviewPool.projectToSlot('tab-focus', slot, {
      left: 20,
      top: 40,
      width: 500,
      height: 600,
    });
    expect(entry.wrapper.hasAttribute('inert')).toBe(false);
    expect(entry.webview.getAttribute('tabindex')).toBeNull();

    entry.webview.tabIndex = 0;
    entry.webview.focus();
    expect(document.activeElement).toBe(entry.webview);

    browserWebviewPool.park('tab-focus', slot);
    expect(document.activeElement).not.toBe(entry.webview);
    expect(entry.wrapper.hasAttribute('inert')).toBe(true);
    expect(entry.webview.getAttribute('tabindex')).toBe('-1');
  });

  describe('pausing parked pages', () => {
    const geometry = { left: 20, top: 40, width: 500, height: 600 };
    const slot = document.createElement('div');
    const pauseOrigin = 'http://localhost:8792';
    const previewUrl = `${pauseOrigin}/_studio/`;
    const otherUrl = 'https://www.taptap.cn/';

    beforeEach(() => {
      vi.useFakeTimers();
    });
    afterEach(() => {
      vi.useRealTimers();
    });

    const acquirePausable = (initialUrl = previewUrl) => {
      const entry = browserWebviewPool.acquire('tab-pause');
      const getURL = vi.fn(() => initialUrl);
      Object.defineProperty(entry.webview, 'getURL', { value: getURL });
      browserWebviewPool.setPauseOrigin('tab-pause', pauseOrigin);
      return { ...entry, getURL };
    };

    it('leaves every page running unless its opener asked for pausing', () => {
      const { wrapper } = browserWebviewPool.acquire('tab-pause');
      browserWebviewPool.projectToSlot('tab-pause', slot, geometry);
      browserWebviewPool.park('tab-pause', slot);
      browserWebviewPool.pinForAutomation('tab-pause');
      browserWebviewPool.unpinForAutomation('tab-pause');
      expect(vi.getTimerCount()).toBe(0);
      vi.advanceTimersByTime(BROWSER_WEBVIEW_PARKED_PAUSE_DELAY_MS * 2);
      expect(wrapper.style.visibility).toBe('');
      expect(wrapper.style.opacity).toBe('0');
    });

    it('wakes a paused page when the plugin clears its request', () => {
      const { wrapper } = acquirePausable();
      vi.advanceTimersByTime(BROWSER_WEBVIEW_PARKED_PAUSE_DELAY_MS);
      expect(wrapper.style.visibility).toBe('hidden');
      browserWebviewPool.setPauseOrigin('tab-pause', undefined);
      expect(wrapper.style.visibility).toBe('');
      expect(vi.getTimerCount()).toBe(0);
    });

    it('waits for a slow navigation to commit to the opted-in origin before scheduling a pause', () => {
      const { wrapper, webview, getURL } = acquirePausable(otherUrl);
      webview.setAttribute('src', previewUrl);
      webview.dispatchEvent(new Event('did-start-loading'));
      vi.advanceTimersByTime(BROWSER_WEBVIEW_PARKED_PAUSE_DELAY_MS * 2);
      expect(wrapper.style.visibility).toBe('');
      expect(vi.getTimerCount()).toBe(0);

      getURL.mockReturnValue(previewUrl);
      webview.dispatchEvent(new Event('did-navigate'));
      vi.advanceTimersByTime(BROWSER_WEBVIEW_PARKED_PAUSE_DELAY_MS - 1);
      webview.dispatchEvent(new Event('dom-ready'));
      expect(wrapper.style.visibility).toBe('');
      vi.advanceTimersByTime(1);
      expect(wrapper.style.visibility).toBe('hidden');

      getURL.mockReturnValue(otherUrl);
      webview.dispatchEvent(new Event('did-navigate'));
      expect(wrapper.style.visibility).toBe('');
      expect(vi.getTimerCount()).toBe(0);
    });

    it('rechecks the committed origin when a pending pause is due', () => {
      const { wrapper, getURL } = acquirePausable();
      getURL.mockReturnValue(otherUrl);
      vi.advanceTimersByTime(BROWSER_WEBVIEW_PARKED_PAUSE_DELAY_MS);
      expect(wrapper.style.visibility).toBe('');
    });

    it('hides a parked page after the delay without touching its size, and shows it again at once', () => {
      const { wrapper } = acquirePausable();
      browserWebviewPool.projectToSlot('tab-pause', slot, geometry);
      vi.advanceTimersByTime(BROWSER_WEBVIEW_PARKED_PAUSE_DELAY_MS * 2);
      expect(wrapper.style.visibility).toBe('');

      browserWebviewPool.park('tab-pause', slot);
      vi.advanceTimersByTime(BROWSER_WEBVIEW_PARKED_PAUSE_DELAY_MS - 1);
      browserWebviewPool.park('tab-pause', slot);
      expect(wrapper.style.visibility).toBe('');
      vi.advanceTimersByTime(1);
      expect(wrapper.style.visibility).toBe('hidden');
      expect(wrapper.style.width).toBe('500px');
      expect(wrapper.style.height).toBe('600px');
      expect(wrapper.isConnected).toBe(true);

      browserWebviewPool.projectToSlot('tab-pause', slot, geometry);
      expect(wrapper.style.visibility).toBe('');
      expect(wrapper.dataset.poolPresentation).toBe('visible');
    });

    it('does not pause a page the user came back to before the delay', () => {
      const { wrapper } = acquirePausable();
      browserWebviewPool.projectToSlot('tab-pause', slot, geometry);
      browserWebviewPool.park('tab-pause', slot);
      vi.advanceTimersByTime(BROWSER_WEBVIEW_PARKED_PAUSE_DELAY_MS - 1);
      browserWebviewPool.projectToSlot('tab-pause', slot, geometry);
      vi.advanceTimersByTime(BROWSER_WEBVIEW_PARKED_PAUSE_DELAY_MS * 2);
      expect(wrapper.style.visibility).toBe('');
    });

    it('keeps automated pages running, wakes a paused one when pinned, and pauses it again after unpin', () => {
      browserWebviewPool.pinForAutomation('tab-pause');
      const { wrapper } = acquirePausable();
      vi.advanceTimersByTime(BROWSER_WEBVIEW_PARKED_PAUSE_DELAY_MS * 2);
      expect(wrapper.style.visibility).toBe('');

      browserWebviewPool.unpinForAutomation('tab-pause');
      vi.advanceTimersByTime(BROWSER_WEBVIEW_PARKED_PAUSE_DELAY_MS);
      expect(wrapper.style.visibility).toBe('hidden');

      browserWebviewPool.pinForAutomation('tab-pause');
      expect(wrapper.style.visibility).toBe('');
      expect(wrapper.dataset.poolPresentation).toBe('parked');
      expect(wrapper.style.opacity).toBe('0');
    });

    it('does not schedule a pause when automation ends on a visible page', () => {
      const { wrapper } = acquirePausable();
      browserWebviewPool.projectToSlot('tab-pause', slot, geometry);
      browserWebviewPool.pinForAutomation('tab-pause');
      browserWebviewPool.unpinForAutomation('tab-pause');
      vi.advanceTimersByTime(BROWSER_WEBVIEW_PARKED_PAUSE_DELAY_MS * 2);
      expect(wrapper.style.visibility).toBe('');
    });

    it('cancels a pending pause on release', () => {
      acquirePausable();
      expect(vi.getTimerCount()).toBe(1);
      browserWebviewPool.release('tab-pause');
      expect(vi.getTimerCount()).toBe(0);
    });
  });

  it('detaches guest lifecycle listeners and clears activeOwner on release', () => {
    const onGuestClose = vi.fn();
    const unsub = browserWebviewPool.onGuestClose(onGuestClose);
    const entry = browserWebviewPool.acquire('tab-release-cleanup');
    const removeSpy = vi.spyOn(entry.webview, 'removeEventListener');
    const slot = document.createElement('div');

    browserWebviewPool.projectToSlot('tab-release-cleanup', slot, {
      left: 10,
      top: 20,
      width: 400,
      height: 500,
    });
    expect(entry.activeOwner).toBe(slot);

    entry.webview.dispatchEvent(new Event('unresponsive'));
    expect(entry.guestFailure).toEqual({ kind: 'unresponsive', reason: 'unresponsive' });
    entry.webview.dispatchEvent(new Event('responsive'));
    expect(entry.guestFailure).toBeNull();
    const preGone = new Event('render-process-gone');
    Object.defineProperty(preGone, 'details', { value: { reason: 'crashed' } });
    entry.webview.dispatchEvent(preGone);
    expect(entry.guestFailure).toEqual({ kind: 'render-process-gone', reason: 'crashed' });
    entry.webview.dispatchEvent(new Event('did-start-loading'));
    expect(entry.guestFailure).toBeNull();

    browserWebviewPool.release('tab-release-cleanup');
    expect(entry.activeOwner).toBeNull();

    const removedEvents = removeSpy.mock.calls.map(([eventName]) => eventName);
    expect(removedEvents).toEqual(
      expect.arrayContaining([
        'render-process-gone',
        'unresponsive',
        'responsive',
        'did-start-loading',
        'did-navigate',
        'dom-ready',
        'close',
      ]),
    );

    entry.webview.dispatchEvent(new Event('close'));
    const postGone = new Event('render-process-gone');
    Object.defineProperty(postGone, 'details', { value: { reason: 'crashed' } });
    entry.webview.dispatchEvent(postGone);
    entry.webview.dispatchEvent(new Event('unresponsive'));
    expect(onGuestClose).not.toHaveBeenCalled();
    expect(entry.guestFailure).toBeNull();

    const sentinelFailure = { kind: 'unresponsive' as const, reason: 'unresponsive' as const };
    entry.guestFailure = sentinelFailure;
    entry.webview.dispatchEvent(new Event('responsive'));
    expect(entry.guestFailure).toBe(sentinelFailure);
    entry.webview.dispatchEvent(new Event('did-start-loading'));
    expect(entry.guestFailure).toBe(sentinelFailure);
    unsub();
  });
});
