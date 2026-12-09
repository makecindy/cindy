// @vitest-environment jsdom
import { describe, expect, it, vi } from 'vitest';
import { SIDEBAR_TOP_FADE_PX, scrollProjectGroupIntoView } from '../scrollIntoNearestView';

const VIEW_TOP = 100;
const VIEW_HEIGHT = 400;

function setup(groupTop: number, groupHeight: number, scrollTop = 1000, scrollPaddingTop = 0) {
  const container = document.createElement('div');
  const group = document.createElement('div');
  const header = document.createElement('div');
  header.setAttribute('data-project-header', 'true');
  group.append(header);
  container.append(group);
  const rect = (top: number, height: number) => ({ top, bottom: top + height, height }) as DOMRect;
  container.getBoundingClientRect = () => rect(VIEW_TOP, VIEW_HEIGHT);
  group.getBoundingClientRect = () => rect(groupTop, groupHeight);
  header.getBoundingClientRect = () => rect(groupTop, 28);
  container.scrollTop = scrollTop;
  container.style.scrollPaddingTop = `${scrollPaddingTop}px`;
  const scrollTo = vi.fn();
  container.scrollTo = scrollTo as unknown as HTMLElement['scrollTo'];
  scrollProjectGroupIntoView(container, group);
  const call = scrollTo.mock.calls[0]?.[0] as ScrollToOptions | undefined;
  return call?.top;
}

describe('scrollProjectGroupIntoView', () => {
  it('puts the title of a group taller than the view just below the top fade', () => {
    expect(setup(VIEW_TOP - 600, 900)).toBe(1000 - 600 - SIDEBAR_TOP_FADE_PX);
    expect(setup(VIEW_TOP + 700, 900)).toBe(1000 + 700 - SIDEBAR_TOP_FADE_PX);
    expect(setup(VIEW_TOP + 40, 900)).toBeUndefined();
  });

  it('positions the group header below the pinned Search row and the top fade', () => {
    expect(setup(VIEW_TOP - 600, 900, 1000, 32)).toBe(1000 - 600 - 32 - SIDEBAR_TOP_FADE_PX);
  });

  it('keeps nearest behaviour for a group that fits, leaving room for the top fade', () => {
    expect(setup(VIEW_TOP - 200, 120)).toBe(1000 - 200 - SIDEBAR_TOP_FADE_PX);
    expect(setup(VIEW_TOP + 500, 120)).toBe(1000 + 500 + 120 - VIEW_HEIGHT);
    expect(setup(VIEW_TOP + 100, 120)).toBeUndefined();
  });
});
