// @vitest-environment jsdom
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { projectLiveView } from './liveProjection';

let stop: (() => void) | undefined;

beforeEach(() => {
  vi.useFakeTimers();
});

afterEach(() => {
  stop?.();
  stop = undefined;
  vi.useRealTimers();
  document.body.replaceChildren();
});

function createDocuments(content: string) {
  const source = document.createElement('iframe');
  const target = document.createElement('iframe');
  document.body.append(source, target);
  const host = source.contentDocument!;
  const view = target.contentDocument!;
  host.body.innerHTML = '<div id="root">' + content + '</div>';
  return { host, view };
}

async function flushProjection() {
  await Promise.resolve();
  await vi.advanceTimersByTimeAsync(100);
}

describe('projectLiveView', () => {
  it('mirrors existing messages, streamed text, inserted nodes and removals', async () => {
    const { host, view } = createDocuments('<main><p>first</p><span>pending</span></main>');
    stop = projectLiveView(host, view);
    await flushProjection();
    expect(view.querySelector('main')?.textContent).toBe('firstpending');

    const main = host.querySelector('main')!;
    main.querySelector('p')!.firstChild!.nodeValue = 'first reply';
    main.querySelector('span')!.remove();
    main.insertAdjacentHTML('beforeend', '<p>second</p>');
    await flushProjection();
    expect(view.querySelector('main')?.textContent).toBe('first replysecond');
    expect(view.querySelectorAll('main p')).toHaveLength(2);
  });

  it('tracks nested scrolling and live form values without attribute changes', async () => {
    const { host, view } = createDocuments('<main><input><textarea></textarea></main>');
    const main = host.querySelector('main')!;
    const input = host.querySelector('input')!;
    const draft = host.querySelector('textarea')!;
    Object.defineProperty(main, 'scrollHeight', { value: 400 });
    Object.defineProperty(main, 'clientHeight', { value: 100 });
    main.scrollTop = 70;
    input.value = 'initial';
    stop = projectLiveView(host, view);
    await flushProjection();
    expect(view.querySelector('input')?.value).toBe('initial');
    const projected = view.querySelector('main')!;
    Object.defineProperty(projected, 'scrollHeight', { value: 700 });
    Object.defineProperty(projected, 'clientHeight', { value: 100 });
    view.defaultView!.dispatchEvent(new Event('resize'));
    await flushProjection();
    expect(projected.scrollTop).toBe(140);

    main.scrollTop = 120;
    main.scrollLeft = 15;
    main.dispatchEvent(new Event('scroll'));
    draft.value = 'new draft';
    draft.dispatchEvent(new Event('input', { bubbles: true }));
    await flushProjection();
    expect(view.querySelector('main')?.scrollTop).toBe(240);
    expect(view.querySelector('main')?.scrollLeft).toBe(15);
    expect(view.querySelector('textarea')?.value).toBe('new draft');
  });

  it('excludes password values, executable scripts and external frames on initial and later updates', async () => {
    const blocked = '<script>void 0</script><iframe src="https://example.invalid/"></iframe>';
    const { host, view } = createDocuments(
      '<main>visible<input type="password" value="private-initial">' + blocked + '</main>',
    );
    const password = host.querySelector('input')!;
    stop = projectLiveView(host, view);
    await flushProjection();
    function expectFiltered() {
      expect(view.querySelector('main')?.textContent).toBe('visible');
      expect(view.body.innerHTML).not.toContain('private-');
      expect(view.querySelector('input')?.value ?? '').toBe('');
      expect(view.querySelector('script, iframe[src]')).toBeNull();
    }
    expectFiltered();
    password.value = 'private-typed';
    password.dispatchEvent(new Event('input', { bubbles: true }));
    host.querySelector('main')!.insertAdjacentHTML('beforeend', blocked);
    await flushProjection();
    expectFiltered();
  });

  it('stops forwarding DOM updates and events after cleanup', async () => {
    const { host, view } = createDocuments('<main>before<input></main>');
    const dispose = projectLiveView(host, view);
    await flushProjection();
    const projected = view.querySelector('main')!;
    expect(projected.textContent).toBe('before');
    dispose();
    const previous = view.body.innerHTML;
    const main = host.querySelector('main')!;
    const input = host.querySelector('input')!;
    input.value = 'after';
    input.dispatchEvent(new Event('input', { bubbles: true }));
    main.scrollLeft = 200;
    main.dispatchEvent(new Event('scroll'));
    main.append('after');
    await flushProjection();
    expect(view.body.innerHTML).toBe(previous);
    expect(projected.querySelector('input')?.value).toBe('');
    expect(projected.scrollLeft).toBe(0);
  });
});
