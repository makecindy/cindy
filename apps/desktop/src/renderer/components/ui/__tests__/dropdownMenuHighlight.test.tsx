// @vitest-environment jsdom

import { useState } from 'react';
import { flushSync } from 'react-dom';
import { act, cleanup, fireEvent, render, screen } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import {
  DropdownMenu,
  DropdownMenuCheckboxItem,
  DropdownMenuContent,
  DropdownMenuFixedAnchor,
  DropdownMenuItem,
  DropdownMenuSeparator,
  DropdownMenuSub,
  DropdownMenuSubContent,
  DropdownMenuSubTrigger,
  DropdownMenuTrigger,
} from '../dropdown-menu';
import { attachMenuHighlight, lockMenuWidth } from '../dropdown-menu-highlight';
import * as menuStyles from '@/features/cc-agent/sidebar/menuStyles';
import { MENU_ITEM_CLASS, MENU_ROW_CLASS } from '@/features/cc-agent/sidebar/menuStyles';
import { SessionProjectMoveSubmenu } from '@/features/cc-agent/sidebar/SessionProjectMoveSubmenu';
import { Pin } from 'lucide-react';
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';

// Keep CSS source assertions independent of Git's platform-specific checkout line endings.
const globals = readFileSync(resolve(__dirname, '../../../styles/globals.css'), 'utf8').replace(
  /\r\n?/g,
  '\n',
);

// jsdom has no layout, so every row reports a zero rect; these tests cover the
// behaviour that does not depend on geometry (target row, layer, a11y); the
// nearest-row test stubs the boxes it needs.
class ResizeObserverStub {
  observe() {}
  unobserve() {}
  disconnect() {}
}

function setReducedMotion(reduce: boolean) {
  window.matchMedia = vi.fn().mockImplementation((query: string) => ({
    matches: reduce && query.includes('prefers-reduced-motion'),
    media: query,
    addEventListener: () => {},
    removeEventListener: () => {},
    addListener: () => {},
    removeListener: () => {},
    onchange: null,
    dispatchEvent: () => false,
  }));
}

beforeEach(() => {
  vi.stubGlobal('ResizeObserver', ResizeObserverStub);
  vi.stubGlobal('requestAnimationFrame', (cb: FrameRequestCallback) => {
    cb(0);
    return 0;
  });
  vi.stubGlobal('cancelAnimationFrame', () => {});
  setReducedMotion(false);
  Element.prototype.scrollIntoView ??= () => {};
});
afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
});

function Menu({ onRename, hoverHighlight }: { onRename?: () => void; hoverHighlight?: boolean }) {
  return (
    <DropdownMenu defaultOpen modal={false}>
      <DropdownMenuTrigger>Open</DropdownMenuTrigger>
      <DropdownMenuContent hoverHighlight={hoverHighlight}>
        <DropdownMenuItem onSelect={onRename}>Rename</DropdownMenuItem>
        <DropdownMenuItem>Duplicate</DropdownMenuItem>
        <DropdownMenuCheckboxItem checked>Show details</DropdownMenuCheckboxItem>
        <DropdownMenuSeparator />
        <DropdownMenuItem className="focus:bg-[var(--cmd-palette-item-hover)]">
          Custom
        </DropdownMenuItem>
        <DropdownMenuItem variant="danger">Delete</DropdownMenuItem>
      </DropdownMenuContent>
    </DropdownMenu>
  );
}

function GroupedMenu() {
  return (
    <DropdownMenu defaultOpen modal={false}>
      <DropdownMenuTrigger>Open</DropdownMenuTrigger>
      <DropdownMenuContent>
        <DropdownMenuItem>Date</DropdownMenuItem>
        <DropdownMenuItem>Name</DropdownMenuItem>
        <DropdownMenuSeparator />
        <DropdownMenuItem>Show in Finder</DropdownMenuItem>
      </DropdownMenuContent>
    </DropdownMenu>
  );
}

const menu = () => screen.getByRole('menu');
const layers = () =>
  Array.from(menu().querySelectorAll<HTMLElement>('[data-menu-highlight-layer]'));
const visibleLayer = () => layers().find((l) => l.dataset.visible === 'true');
const rowIndex = (name: string) =>
  Array.from(menu().querySelectorAll('[data-menu-row]')).findIndex((el) => el.textContent === name);

async function key(k: string) {
  await act(async () => {
    fireEvent.keyDown(document.activeElement ?? menu(), { key: k });
    // Radix roving focus moves focus on the next task.
    await new Promise((resolve) => setTimeout(resolve, 0));
  });
}

describe('shared dropdown menu glide highlight', () => {
  it('keeps Radix roles, keyboard navigation and onSelect', async () => {
    const onRename = vi.fn();
    render(<Menu onRename={onRename} />);
    expect(screen.getAllByRole('menuitem').map((el) => el.textContent)).toEqual([
      'Rename',
      'Duplicate',
      'Custom',
      'Delete',
    ]);
    expect(screen.getByRole('menuitemcheckbox', { name: 'Show details' })).toBeTruthy();
    await key('ArrowDown');
    expect(document.activeElement?.textContent).toBe('Rename');
    await key('ArrowDown');
    expect(document.activeElement?.textContent).toBe('Duplicate');
    await key('Home');
    expect(document.activeElement?.textContent).toBe('Rename');
    await key('Enter');
    expect(onRename).toHaveBeenCalledTimes(1);
  });

  it('opens submenu content outside the parent menu in the document body', async () => {
    render(
      <DropdownMenu defaultOpen modal={false}>
        <DropdownMenuTrigger>Open</DropdownMenuTrigger>
        <DropdownMenuContent>
          <DropdownMenuSub>
            <DropdownMenuSubTrigger>Move</DropdownMenuSubTrigger>
            <DropdownMenuSubContent>
              <DropdownMenuItem>Cindy</DropdownMenuItem>
            </DropdownMenuSubContent>
          </DropdownMenuSub>
        </DropdownMenuContent>
      </DropdownMenu>,
    );
    const parentMenu = menu();
    expect(screen.queryByRole('menu', { name: 'Move' })).toBeNull();
    fireEvent.click(screen.getByRole('menuitem', { name: 'Move' }));
    const submenu = await screen.findByRole('menu', { name: 'Move' });
    // A nested submenu was clipped by the parent's glass/overflow. This unit
    // regression checks the actual SubContent DOM boundary after opening it.
    expect(parentMenu.contains(submenu)).toBe(false);
    expect(document.body.contains(submenu)).toBe(true);
    expect(submenu.contains(screen.getByRole('menuitem', { name: 'Cindy' }))).toBe(true);
  });

  it('follows the Radix highlighted item with one decorative layer per panel', async () => {
    render(<Menu />);
    expect(layers()).toHaveLength(1);
    const [layer] = layers();
    expect(layer.getAttribute('aria-hidden')).toBe('true');
    expect(layer.className).toContain('pointer-events-none');
    await key('ArrowDown');
    expect(visibleLayer()?.dataset.row).toBe(String(rowIndex('Rename')));
    await key('ArrowDown');
    expect(visibleLayer()?.dataset.row).toBe(String(rowIndex('Duplicate')));
  });

  it('keeps gliding the same layer across a separator', async () => {
    render(<GroupedMenu />);
    const [layer] = layers();
    await key('ArrowDown');
    await key('ArrowDown');
    expect(layer.dataset.row).toBe(String(rowIndex('Name')));
    await key('ArrowDown');
    // Separators only group visually: no second layer, no fade-out, still a slide.
    expect(layers()).toEqual([layer]);
    expect(layer.dataset.row).toBe(String(rowIndex('Show in Finder')));
    expect(layer.style.opacity).toBe('1');
    expect(layer.style.transition).toContain('transform');
  });

  it('picks the nearest row anywhere in the panel, including the separator strip', () => {
    render(<GroupedMenu />);
    const panel = menu();
    // Panel 0–110px; rows Date 4–36, Name 36–68, separator 68–77, Show in Finder 77–109.
    const boxes: Record<string, [number, number]> = {
      Date: [4, 36],
      Name: [36, 68],
      'Show in Finder': [77, 109],
    };
    vi.spyOn(HTMLElement.prototype, 'getBoundingClientRect').mockImplementation(function (
      this: HTMLElement,
    ) {
      const [top, bottom] = this === panel ? [0, 110] : (boxes[this.textContent ?? ''] ?? [0, 0]);
      return DOMRect.fromRect({ x: 0, y: top, width: 200, height: bottom - top });
    });
    const [layer] = layers();
    const seen: string[] = [];
    for (const y of [50, 66, 70, 72, 75, 80]) {
      fireEvent.pointerMove(panel, { clientX: 100, clientY: y });
      expect(layer.dataset.visible).toBe('true');
      seen.push(layer.dataset.row!);
    }
    const name = String(rowIndex('Name'));
    const finder = String(rowIndex('Show in Finder'));
    expect(seen).toEqual([name, name, name, name, finder, finder]);
    // #15543: two actions can share a vertical span in the project filter.
    vi.spyOn(screen.getByRole('menuitem', { name: 'Name' }), 'getBoundingClientRect')
      .mockReturnValue(DOMRect.fromRect({ x: 0, y: 36, width: 160, height: 32 }));
    vi.spyOn(screen.getByRole('menuitem', { name: 'Show in Finder' }), 'getBoundingClientRect')
      .mockReturnValue(DOMRect.fromRect({ x: 160, y: 36, width: 40, height: 32 }));
    fireEvent.pointerMove(panel, { clientX: 180, clientY: 50 });
    expect(layer.dataset.row).toBe(finder);
    fireEvent.pointerMove(panel, { clientX: 80, clientY: 50 });
    expect(layer.dataset.row).toBe(name);
    expect(layers()).toEqual([layer]);
  });

  it('drops the per-row focus fill for layer rows and keeps caller highlights as they were', async () => {
    render(<Menu />);
    const rename = screen.getByRole('menuitem', { name: 'Rename' });
    const custom = screen.getByRole('menuitem', { name: 'Custom' });
    expect(rename.className).not.toContain('focus:bg-');
    expect(custom.hasAttribute('data-menu-own-highlight')).toBe(true);
    expect(custom.className).toContain('focus:bg-[var(--cmd-palette-item-hover)]');
    await key('End');
    await key('ArrowUp');
    expect(document.activeElement?.textContent).toBe('Custom');
    // No second highlight on top of the caller's own focus background.
    expect(visibleLayer()).toBeUndefined();
  });

  it('can be switched off per panel, restoring per-row focus fills', () => {
    render(<Menu hoverHighlight={false} />);
    expect(layers()).toHaveLength(0);
    expect(screen.getByRole('menuitem', { name: 'Rename' }).className).toContain(
      'focus:bg-sidebar-item-hover',
    );
  });

  it('does not slide under reduced motion', async () => {
    setReducedMotion(true);
    render(<Menu />);
    await key('ArrowDown');
    await key('ArrowDown');
    const layer = visibleLayer()!;
    expect(layer.dataset.row).toBe(String(rowIndex('Duplicate')));
    expect(layer.style.transition).not.toContain('transform');
  });

  it('slides with transform on the motion tokens otherwise', async () => {
    render(<Menu />);
    await key('ArrowDown');
    await key('ArrowDown');
    const transition = visibleLayer()!.style.transition;
    expect(transition).toContain('transform var(--motion-instant)');
    expect(transition).not.toMatch(/\d+ms/);
  });

  it('draws separators in the Board divider colour of the panel border', () => {
    render(<Menu />);
    const separator = menu().querySelector('[role="separator"]')!;
    expect(separator.className).toContain('bg-[var(--cmd-palette-border)]');
    expect(separator.className).not.toContain('bg-muted');
  });

  it('applies the menu text defaults and one danger red', () => {
    render(<Menu />);
    const rename = screen.getByRole('menuitem', { name: 'Rename' });
    expect(rename.className).toContain('text-14');
    expect(rename.className).toContain('leading-[1.43]');
    expect(rename.className).toContain('text-[var(--cmd-palette-item-text)]');
    const remove = screen.getByRole('menuitem', { name: 'Delete' });
    expect(remove.className).toContain('text-[var(--error-fg)]');
    expect(remove.className).not.toContain('text-[var(--cmd-palette-item-text)]');
  });

  it('keeps one text colour on hover and moves data-menu-active with the highlight', async () => {
    render(<Menu />);
    const rename = screen.getByRole('menuitem', { name: 'Rename' });
    // Only the weight changes on hover, not the colour.
    expect(rename.className).not.toContain('--menu-row-text');
    expect(rename.className).not.toContain('text-tertiary');
    expect(rename.className).toContain('duration-[var(--motion-instant)]');
    expect(rename.hasAttribute('data-menu-active')).toBe(false);
    await key('ArrowDown');
    expect(rename.hasAttribute('data-menu-active')).toBe(true);
    await key('ArrowDown');
    expect(rename.hasAttribute('data-menu-active')).toBe(false);
    expect(
      screen.getByRole('menuitem', { name: 'Duplicate' }).hasAttribute('data-menu-active'),
    ).toBe(true);
  });

  it('keeps a caller text colour on rest and highlight alike', () => {
    render(
      <DropdownMenu defaultOpen modal={false}>
        <DropdownMenuTrigger>Open</DropdownMenuTrigger>
        <DropdownMenuContent>
          <DropdownMenuItem className="text-[var(--msg-assistant-text)]">
            Own colour
          </DropdownMenuItem>
        </DropdownMenuContent>
      </DropdownMenu>,
    );
    const row = screen.getByRole('menuitem', { name: 'Own colour' });
    expect(row.className).toContain('text-[var(--msg-assistant-text)]');
    expect(row.className).not.toContain('text-[var(--cmd-palette-item-text)]');
  });

  it('lets sidebar MENU_ITEM_CLASS rows join the shared glide highlight', async () => {
    render(
      <DropdownMenu defaultOpen modal={false}>
        <DropdownMenuTrigger>Open</DropdownMenuTrigger>
        <DropdownMenuContent>
          <DropdownMenuItem className={MENU_ITEM_CLASS}>Pin</DropdownMenuItem>
          <DropdownMenuSub>
            <DropdownMenuSubTrigger className={MENU_ROW_CLASS}>Move</DropdownMenuSubTrigger>
          </DropdownMenuSub>
        </DropdownMenuContent>
      </DropdownMenu>,
    );
    const pin = screen.getByRole('menuitem', { name: 'Pin' });
    const move = screen.getByRole('menuitem', { name: 'Move' });
    for (const row of [pin, move]) {
      expect(row.hasAttribute('data-menu-own-highlight')).toBe(false);
      expect(row.className).not.toMatch(/(?:focus|hover|data-\[state=open\]):bg-/);
      expect(row.className).toContain('text-[var(--cmd-palette-item-text)]');
    }
    await key('ArrowDown');
    expect(visibleLayer()?.dataset.row).toBe(String(rowIndex('Pin')));
  });

  it('turns the active or checked row to 500 while the label reserves its 500 width', async () => {
    render(<Menu />);
    const rename = screen.getByRole('menuitem', { name: 'Rename' });
    expect(rename.className).toContain('font-normal');
    for (const state of ['menu-active', 'highlighted', 'state=checked', 'state=open'])
      expect(rename.className).toContain(`data-[${state}]:font-medium`);
    expect(rename.className).toContain('transition-[background-color,font-weight]');
    // The label keeps textContent (typeahead, accessible name) and carries an invisible,
    // zero-height 500-weight copy in ::after that fixes its width.
    expect(rename.textContent).toBe('Rename');
    const label = rename.querySelector<HTMLElement>('[data-menu-label]')!;
    expect(label.dataset.menuLabel).toBe('Rename');
    for (const cls of [
      'inline-flex',
      'flex-col',
      'after:invisible',
      'after:h-0',
      'after:font-medium',
    ])
      expect(label.className).toContain(cls);
    expect(label.className).toContain('after:content-[attr(data-menu-label)_/_""]');
    const checked = screen.getByRole('menuitemcheckbox', { name: 'Show details' });
    expect(checked.getAttribute('data-state')).toBe('checked');
    expect(checked.className).toContain('data-[state=checked]:font-medium');
    // Typeahead still matches the visible label.
    await key('d');
    expect(document.activeElement?.textContent).toBe('Duplicate');
  });

  it('keeps a caller weight and reserves width inside truncating spans too', () => {
    render(
      <DropdownMenu defaultOpen modal={false}>
        <DropdownMenuTrigger>Open</DropdownMenuTrigger>
        <DropdownMenuContent>
          <DropdownMenuItem className="font-semibold">Bold row</DropdownMenuItem>
          <DropdownMenuItem>
            <span className="truncate">Long name</span>
            <span className="flex-1">Nested</span>
          </DropdownMenuItem>
        </DropdownMenuContent>
      </DropdownMenu>,
    );
    const bold = screen.getByRole('menuitem', { name: 'Bold row' });
    expect(bold.className).toContain('font-semibold');
    expect(bold.className).not.toContain('font-normal');
    expect(bold.className).not.toContain('data-[highlighted]:font-medium');
    const nested = screen
      .getAllByRole('menuitem')
      .find((el) => el.textContent === 'Long nameNested')!;
    // A truncating span keeps its text inline and reserves the 500 width in its own ::after.
    const truncating = nested.querySelector<HTMLElement>('.truncate')!;
    expect(truncating.querySelector('[data-menu-label]')).toBeNull();
    expect(truncating.dataset.menuLabel).toBe('Long name');
    for (const cls of ['after:block', 'after:h-0', 'after:invisible', 'after:font-medium'])
      expect(truncating.className).toContain(cls);
    expect(nested.querySelector('.flex-1 > [data-menu-label]')?.textContent).toBe('Nested');
  });

  it('thins default Lucide strokes at rest but leaves an explicit strokeWidth alone', () => {
    render(
      <DropdownMenu defaultOpen modal={false}>
        <DropdownMenuTrigger>Open</DropdownMenuTrigger>
        <DropdownMenuContent>
          <DropdownMenuItem>
            <Pin size={14} />
            Default icon
          </DropdownMenuItem>
          <DropdownMenuItem>
            <Pin size={14} strokeWidth={2} />
            Explicit icon
          </DropdownMenuItem>
        </DropdownMenuContent>
      </DropdownMenu>,
    );
    const icon = (name: string) =>
      screen.getByRole('menuitem', { name }).querySelector('svg.lucide')!;
    expect(icon('Default icon').hasAttribute('data-menu-icon-stroke')).toBe(false);
    expect(icon('Default icon').getAttribute('stroke-width')).toBe('2');
    expect(icon('Explicit icon').hasAttribute('data-menu-icon-stroke')).toBe(true);
    // The stroke rule lives in globals.css, scoped to shared rows and default-width icons;
    // non-option blocks (menuSkipAttrs, data-menu-row="skip") keep their stroke.
    expect(globals).toMatch(
      /\[data-menu-row\]:not\(\[data-menu-row='skip'\]\) svg\.lucide\[stroke-width='2'\]:not\(\[data-menu-icon-stroke\]\) \{\s*stroke-width: 1\.5;\s*transition: stroke-width var\(--motion-instant\) var\(--motion-ease-out\);/,
    );
    expect(globals).toMatch(
      /\[data-menu-row\]:is\(\s*\[data-menu-active\],\s*\[data-highlighted\],\s*\[data-state='checked'\],\s*\[data-state='open'\]\s*\)\s*svg\.lucide\[stroke-width='2'\]:not\(\[data-menu-icon-stroke\]\) \{\s*stroke-width: 2;/,
    );
  });

  it('draws shared panels on --cmd-palette-bg, opaque and unblurred on Windows', () => {
    render(<Menu />);
    expect(menu().className).toContain('bg-[var(--cmd-palette-bg)]');
    expect(menu().className).not.toContain('bg-popover');
    const glass = globals.indexOf(
      '.bg-\\[var\\(--cmd-palette-bg\\)\\] {\n  background: var(--surface-translucent-overlay);',
    );
    const win = globals.indexOf(
      "[data-platform='win32'][data-theme='cindy-dark'] .bg-\\[var\\(--cmd-palette-bg\\)\\] {",
    );
    expect(glass).toBeGreaterThan(0);
    // The Windows exception comes after (and is more specific than) the glass rule.
    expect(win).toBeGreaterThan(glass);
    expect(globals.slice(win, win + 200)).toMatch(
      /background: var\(--cmd-palette-bg\);\s*backdrop-filter: none;\s*-webkit-backdrop-filter: none;/,
    );
    expect(globals).toContain(
      "[data-platform='win32'][data-theme='cindy-light'] .bg-\\[var\\(--cmd-palette-bg\\)\\],",
    );
  });

  it('puts the task-move submenu and the conversation search menus on the shared highlight', () => {
    render(
      <DropdownMenu defaultOpen modal={false}>
        <DropdownMenuTrigger>Open</DropdownMenuTrigger>
        <DropdownMenuContent>
          <SessionProjectMoveSubmenu
            projectOptions={
              [{ name: 'Cindy', path: '/p/cindy', description: '~/p/cindy' }] as never
            }
            isDialogue={false}
            onSelectProject={() => {}}
            onBrowseProject={() => {}}
            onMoveToDialogue={() => {}}
          />
        </DropdownMenuContent>
      </DropdownMenu>,
    );
    const rows = Array.from(menu().querySelectorAll<HTMLElement>('[data-menu-row]'));
    expect(rows).toHaveLength(3);
    for (const row of rows) {
      expect(row.hasAttribute('data-menu-own-highlight')).toBe(false);
      expect(row.className).not.toContain('cmd-palette-item-hover');
      expect(row.className).toContain('text-[var(--cmd-palette-item-text)]');
    }
    const search = readFileSync(
      resolve(__dirname, '../../../features/cc-agent/sidebar/ConversationSearchBox.tsx'),
      'utf8',
    );
    expect(search).toContain("} from './menuStyles';");
    expect(search).not.toMatch(
      /const (MENU_ROW_CLASS|MENU_ITEM_CLASS|MENU_CONTENT_CLASS|SUB_CONTENT_CLASS) =/,
    );
    expect(search).not.toContain('focus:bg-[var(--cmd-palette-item-hover)]');
  });

  it('keeps the same grey layer under a danger row, by pointer path or keyboard', async () => {
    render(<Menu />);
    const [layer] = layers();
    // No light error fill; only the danger text is red.
    expect(layer.className).toContain('bg-sidebar-item-hover');
    expect(layer.className).not.toContain('error-bg');
    const remove = screen.getByRole('menuitem', { name: 'Delete' });
    expect(remove.className).toContain('text-[var(--error-fg)]');
    await key('End');
    expect(layer.dataset.row).toBe(String(rowIndex('Delete')));
    expect(layer.hasAttribute('data-danger')).toBe(false);
    expect(layer.style.transition).not.toContain('background-color');
    expect(remove.className).toContain('data-[highlighted]:font-medium');
  });

  it('locks the panel width once laid out and re-measures on content or window changes', async () => {
    const panel = document.createElement('div');
    document.body.append(panel);
    let natural = '203.4px';
    const spy = vi.spyOn(window, 'getComputedStyle').mockImplementation(
      (el: Element) =>
        ({
          width: el === panel ? (panel.style.width ? panel.style.width : natural) : '',
        }) as CSSStyleDeclaration,
    );
    const release = lockMenuWidth(panel);
    expect(panel.style.width).toBe('203.4px');
    // Hover never re-measures: attribute / style changes on rows are ignored.
    natural = '205px';
    panel.setAttribute('data-anything', '1');
    expect(panel.style.width).toBe('203.4px');
    // Rows or text changing re-measure from the natural width.
    const row = document.createElement('div');
    panel.append(row);
    await new Promise((resolve) => setTimeout(resolve, 0));
    expect(panel.style.width).toBe('205px');
    natural = '190px';
    window.dispatchEvent(new Event('resize'));
    expect(panel.style.width).toBe('190px');
    release();
    expect(panel.style.width).toBe('');
    // A caller-set inline width stays in charge.
    panel.style.width = '300px';
    lockMenuWidth(panel)();
    expect(panel.style.width).toBe('300px');
    spy.mockRestore();
    panel.remove();
  });

  it('gives sidebar panels the working registered shadow from the shared default', () => {
    render(
      <DropdownMenu defaultOpen modal={false}>
        <DropdownMenuTrigger>Open</DropdownMenuTrigger>
        <DropdownMenuContent className="w-[248px]">
          <DropdownMenuItem className={MENU_ITEM_CLASS}>Row</DropdownMenuItem>
        </DropdownMenuContent>
      </DropdownMenu>,
    );
    // Sidebar menus pass only a width now; the untyped shadow-[var(--shadow-menu)] (a
    // Tailwind shadow colour, no shadow) can no longer replace the shared default.
    const cls = menu().className;
    expect(cls).toContain('shadow-[shadow:var(--shadow-menu)]');
    expect(cls).not.toContain('shadow-[var(--shadow-menu)]');
    for (const token of [
      'w-[248px]',
      'bg-[var(--cmd-palette-bg)]',
      'border-[var(--cmd-palette-border)]',
      'text-[var(--cmd-palette-item-text)]',
    ])
      expect(cls).toContain(token);
    expect(Object.keys(menuStyles).sort()).toEqual(['MENU_ITEM_CLASS', 'MENU_ROW_CLASS']);
  });

  it('places the layer in layout px while the open animation scales the panel', () => {
    // Panel laid out at 200×100, drawn at half size from (100, 50) mid-animation.
    const panel = document.createElement('div');
    panel.setAttribute('data-menu-panel', '');
    const layer = document.createElement('span');
    const row = document.createElement('div');
    row.setAttribute('data-menu-row', '');
    row.setAttribute('data-highlighted', '');
    panel.append(layer, row);
    document.body.append(panel);
    const size = (el: HTMLElement, w: number, h: number) => {
      Object.defineProperty(el, 'offsetWidth', { configurable: true, value: w });
      Object.defineProperty(el, 'offsetHeight', { configurable: true, value: h });
    };
    size(panel, 200, 100);
    size(row, 188, 32);
    vi.spyOn(panel, 'getBoundingClientRect').mockReturnValue(new DOMRect(100, 50, 100, 50));
    // Row at layout (6, 40) → drawn at (103, 70), 94×16.
    vi.spyOn(row, 'getBoundingClientRect').mockReturnValue(new DOMRect(103, 70, 94, 16));
    const detach = attachMenuHighlight(panel, layer, {
      current: (rows) => rows.find((r) => r.hasAttribute('data-highlighted')),
    });
    expect(layer.style.width).toBe('188px');
    expect(layer.style.height).toBe('32px');
    expect(layer.style.transform).toBe('translate(6px, 40px)');
    detach();
    panel.remove();
  });

  // Unit regression: switching a long model list to a short supplier list left an invisible
  // transformed highlight below its contents, retaining scroll overflow and a blank viewport.
  it('removes the detached row highlight geometry when the model list changes', async () => {
    const panel = document.createElement('div');
    const layer = document.createElement('span');
    const row = document.createElement('div');
    row.setAttribute('data-menu-row', '');
    panel.append(layer, row);
    document.body.append(panel);
    vi.spyOn(panel, 'getBoundingClientRect').mockReturnValue(new DOMRect(0, 0, 200, 400));
    vi.spyOn(row, 'getBoundingClientRect').mockReturnValue(new DOMRect(0, 1600, 200, 50));
    const detach = attachMenuHighlight(panel, layer, { current: () => row.isConnected ? row : null });
    try {
      expect(layer.style.transform).toContain('1600px');
      await act(async () => { row.remove(); });
      expect(layer.style.opacity).toBe('0');
      expect(layer.style.transform).toBe('');
      expect(layer.style.height).toBe('0px');
    } finally { detach(); panel.remove(); }
  });

  // #9687: the model picker inserts a cross-engine warning above the same open row.
  // Unit tier: existing placement tests only covered the initial box, not a later layout.
  it('repositions the same active row when content is inserted and removed above it', async () => {
    const panel = document.createElement('div');
    panel.setAttribute('data-menu-panel', '');
    const layer = document.createElement('span');
    const row = document.createElement('div');
    row.setAttribute('data-menu-row', '');
    row.setAttribute('data-state', 'open');
    panel.append(layer, row);
    document.body.append(panel);
    vi.spyOn(panel, 'getBoundingClientRect').mockReturnValue(new DOMRect(100, 50, 200, 160));
    const rowBox = vi.spyOn(row, 'getBoundingClientRect').mockReturnValue(new DOMRect(108, 80, 184, 32));
    const detach = attachMenuHighlight(panel, layer, { current: () => row });
    try {
      expect(layer.style.transform).toBe('translate(8px, 30px)');
      const warning = document.createElement('div');
      warning.textContent = 'Switching engines rebuilds context';
      await act(async () => {
        rowBox.mockReturnValue(new DOMRect(108, 104, 184, 32));
        panel.insertBefore(warning, row);
      });
      expect(panel.querySelector('[data-menu-active]')).toBe(row);
      expect(layer.style.transform).toBe('translate(8px, 54px)');
      await act(async () => {
        rowBox.mockReturnValue(new DOMRect(108, 80, 184, 32));
        warning.remove();
      });
      expect(layer.style.transform).toBe('translate(8px, 30px)');
    } finally {
      detach();
      panel.remove();
    }
  });

  it('coalesces layout resizes without pointer input and releases pending work on detach', () => {
    const targets = new Set<Element>();
    let notifyResize: ResizeObserverCallback = () => {};
    const disconnect = vi.fn(() => targets.clear());
    vi.stubGlobal('ResizeObserver', class {
      constructor(callback: ResizeObserverCallback) { notifyResize = callback; }
      observe(target: Element) { targets.add(target); }
      unobserve(target: Element) { targets.delete(target); }
      disconnect = disconnect;
    });
    let nextFrame = 0;
    const frames = new Map<number, FrameRequestCallback>();
    vi.stubGlobal('requestAnimationFrame', (cb: FrameRequestCallback) => {
      frames.set(++nextFrame, cb);
      return nextFrame;
    });
    vi.stubGlobal('cancelAnimationFrame', (id: number) => frames.delete(id));
    const flush = () => {
      const pending = [...frames.values()];
      frames.clear();
      pending.forEach((cb) => cb(0));
    };
    const panel = document.createElement('div');
    panel.setAttribute('data-menu-panel', '');
    const layer = document.createElement('span');
    const preceding = document.createElement('div');
    const row = document.createElement('div');
    preceding.setAttribute('data-menu-row', '');
    row.setAttribute('data-menu-row', '');
    panel.append(layer, preceding, row);
    document.body.append(panel);
    vi.spyOn(panel, 'getBoundingClientRect').mockReturnValue(new DOMRect(100, 50, 200, 160));
    const rowBox = vi.spyOn(row, 'getBoundingClientRect').mockReturnValue(new DOMRect(108, 90, 184, 32));
    const detach = attachMenuHighlight(panel, layer, { current: () => row });
    try {
      flush();
      expect(layer.style.transform).toBe('translate(8px, 40px)');
      // A previous row grows; later the active row itself grows. Neither replaces DOM.
      expect(targets.has(preceding)).toBe(true);
      expect(targets.has(row)).toBe(true);
      expect(targets.has(layer)).toBe(false);
      const selectionTransition = layer.style.transition;
      notifyResize([], {} as ResizeObserver);
      flush();
      expect(layer.style.transition).toBe(selectionTransition);
      rowBox.mockReturnValue(new DOMRect(108, 114, 176, 48));
      for (let i = 0; i < 3; i++) notifyResize([], {} as ResizeObserver);
      expect(frames.size).toBe(1);
      expect(layer.style.transform).toBe('translate(8px, 40px)');
      flush();
      expect(panel.querySelector('[data-menu-active]')).toBe(row);
      expect(layer.style.transform).toBe('translate(8px, 64px)');
      expect(layer.style.width).toBe('176px');
      expect(layer.style.height).toBe('48px');
      notifyResize([], {} as ResizeObserver);
    } finally {
      detach();
      panel.remove();
    }
    expect(disconnect).toHaveBeenCalledOnce();
    expect(targets.size).toBe(0);
    expect(frames.size).toBe(0);
    expect(row.hasAttribute('data-menu-active')).toBe(false);
  });

  it('coalesces pointer moves into one update per frame and caches row geometry lookups', () => {
    const frames: FrameRequestCallback[] = [];
    vi.stubGlobal('requestAnimationFrame', (cb: FrameRequestCallback) => frames.push(cb));
    render(
      <DropdownMenu defaultOpen modal={false}>
        <DropdownMenuTrigger>Open</DropdownMenuTrigger>
        <DropdownMenuContent>
          <div data-scroll="" style={{ overflowY: 'auto' }}>
            <DropdownMenuItem>Date</DropdownMenuItem>
            <DropdownMenuItem>Name</DropdownMenuItem>
            <DropdownMenuItem>Show in Finder</DropdownMenuItem>
          </div>
        </DropdownMenuContent>
      </DropdownMenu>,
    );
    const panel = menu();
    const boxes: Record<string, [number, number]> = {
      Date: [4, 36],
      Name: [36, 68],
      'Show in Finder': [77, 109],
    };
    vi.spyOn(HTMLElement.prototype, 'getBoundingClientRect').mockImplementation(function (
      this: HTMLElement,
    ) {
      const [top, bottom] =
        this === panel || this.hasAttribute('data-scroll')
          ? [0, 110]
          : (boxes[this.textContent ?? ''] ?? [0, 0]);
      return DOMRect.fromRect({ x: 0, y: top, width: 200, height: bottom - top });
    });
    const flush = () => frames.splice(0).forEach((cb) => cb(0));
    flush();
    const [layer] = layers();
    const styles = vi.spyOn(window, 'getComputedStyle');
    for (const y of [10, 20, 30, 40, 50])
      fireEvent.pointerMove(panel, { clientX: 100, clientY: y });
    // Five moves inside one frame schedule a single update.
    expect(frames).toHaveLength(1);
    flush();
    expect(layer.dataset.row).toBe(String(rowIndex('Name')));
    // Computed-style reads of the rows' clipping-ancestor candidates (inside the panel).
    const ancestorReads = () =>
      styles.mock.calls.filter(
        ([el]) =>
          el !== panel &&
          panel.contains(el as Node) &&
          !(el as Element).hasAttribute('data-menu-row'),
      ).length;
    const firstFrame = ancestorReads();
    expect(firstFrame).toBeGreaterThan(0);
    for (const y of [80, 90, 100]) fireEvent.pointerMove(panel, { clientX: 100, clientY: y });
    flush();
    expect(layer.dataset.row).toBe(String(rowIndex('Show in Finder')));
    // Clipping ancestors are cached: later frames read no computed styles.
    expect(ancestorReads()).toBe(firstFrame);
  });

  // 回归测试：DropdownMenu 默认非模态（避免 RemoveScroll + body pointer-events:none 触发双重全文档重排），
  // 同时通过 capture 拦截阻止外部点击穿透误触底层按钮，并保留右键重定位与显式 modal={false}/{true} 语义。
  it('closes on outside click without triggering underlying buttons, while keeping body unlocked and honoring explicit modal props', () => {
    const onOutsideClick = vi.fn();
    const onOutsidePointerDown = vi.fn();
    const onOutsideContextMenu = vi.fn();
    const onItemSelect = vi.fn();

    const { unmount } = render(
      <div>
        <button
          type="button"
          onPointerDown={onOutsidePointerDown}
          onClick={onOutsideClick}
          onContextMenu={onOutsideContextMenu}
        >
          Outside Action
        </button>
        <DropdownMenu defaultOpen>
          <DropdownMenuTrigger>Open</DropdownMenuTrigger>
          <DropdownMenuContent>
            <DropdownMenuItem onSelect={onItemSelect}>First</DropdownMenuItem>
          </DropdownMenuContent>
        </DropdownMenu>
      </div>,
    );
    expect(screen.getByRole('menu')).toBeTruthy();
    expect(document.body.style.pointerEvents).toBe('');
    expect(document.body.getAttribute('data-scroll-locked')).toBeNull();

    // 真实点击序列（pointerdown -> mousedown -> mouseup -> click）落在外部按钮：
    // 菜单关闭，但底层按钮的 onPointerDown / onClick 均不被触发。
    const outsideBtn = screen.getByRole('button', { name: 'Outside Action' });
    fireEvent.pointerDown(outsideBtn, { button: 0 });
    fireEvent.mouseDown(outsideBtn, { button: 0 });
    fireEvent.mouseUp(outsideBtn, { button: 0 });
    fireEvent.click(outsideBtn, { button: 0 });
    expect(screen.queryByRole('menu')).toBeNull();
    expect(onOutsidePointerDown).not.toHaveBeenCalled();
    expect(onOutsideClick).not.toHaveBeenCalled();

    // 关闭后的下一次点击正常到达外部按钮（吞噬窗口已自动解除）。
    fireEvent.pointerDown(outsideBtn, { button: 0 });
    fireEvent.click(outsideBtn, { button: 0 });
    expect(onOutsidePointerDown).toHaveBeenCalledTimes(1);
    expect(onOutsideClick).toHaveBeenCalledTimes(1);
    unmount();

    // 右键外部目标允许关闭旧菜单并把 contextmenu 送达新目标（支持右键重定位）。
    onOutsideContextMenu.mockClear();
    const rightClickView = render(
      <div>
        <button type="button" onContextMenu={onOutsideContextMenu}>
          Another Row
        </button>
        <DropdownMenu defaultOpen>
          <DropdownMenuTrigger>Open</DropdownMenuTrigger>
          <DropdownMenuContent>
            <DropdownMenuItem>Item</DropdownMenuItem>
          </DropdownMenuContent>
        </DropdownMenu>
      </div>,
    );
    const anotherRow = screen.getByRole('button', { name: 'Another Row' });
    fireEvent.pointerDown(anotherRow, { button: 2 });
    fireEvent.contextMenu(anotherRow);
    expect(screen.queryByRole('menu')).toBeNull();
    expect(onOutsideContextMenu).toHaveBeenCalledTimes(1);
    rightClickView.unmount();

    // 显式 modal={false}（如悬停菜单）不拦截外部点击；显式 modal={true} 保持 Radix 原生模态。
    onOutsideClick.mockClear();
    const explicitNonModal = render(
      <div>
        <button type="button" onClick={onOutsideClick}>
          Outside NonModal
        </button>
        <DropdownMenu defaultOpen modal={false}>
          <DropdownMenuTrigger>Open non-modal</DropdownMenuTrigger>
          <DropdownMenuContent>
            <DropdownMenuItem>Item</DropdownMenuItem>
          </DropdownMenuContent>
        </DropdownMenu>
      </div>,
    );
    fireEvent.click(screen.getByRole('button', { name: 'Outside NonModal' }));
    expect(onOutsideClick).toHaveBeenCalledTimes(1);
    explicitNonModal.unmount();

    render(
      <DropdownMenu defaultOpen modal>
        <DropdownMenuTrigger>Open modal</DropdownMenuTrigger>
        <DropdownMenuContent>
          <DropdownMenuItem>Modal item</DropdownMenuItem>
        </DropdownMenuContent>
      </DropdownMenu>,
    );
    expect(screen.getByRole('menu')).toBeTruthy();
    expect(document.body.style.pointerEvents).toBe('none');
  });

  // 回归测试：默认菜单打开时在外部按钮上长按超过 500ms 再松手，仍必须吞掉本次 mouseup/click，
  // 且不因孤立 pointerdown 泄漏吞掉后续无关点击。
  it('blocks outside click-through even after a long press (>500ms) and releases cleanly afterward', () => {
    vi.useFakeTimers();
    try {
      const onOutsideClick = vi.fn();
      const onOutsideMouseUp = vi.fn();
      const view = render(
        <div>
          <button type="button" onMouseUp={onOutsideMouseUp} onClick={onOutsideClick}>
            Long Press Target
          </button>
          <DropdownMenu defaultOpen>
            <DropdownMenuTrigger>Open</DropdownMenuTrigger>
            <DropdownMenuContent>
              <DropdownMenuItem>First</DropdownMenuItem>
            </DropdownMenuContent>
          </DropdownMenu>
        </div>,
      );
      const target = screen.getByRole('button', { name: 'Long Press Target' });
      fireEvent.pointerDown(target, { button: 0 });
      fireEvent.mouseDown(target, { button: 0 });
      expect(screen.queryByRole('menu')).toBeNull();

      // 长按 1.5s 后松手：仍属于同一次关闭手势，不得触发底层按钮。
      vi.advanceTimersByTime(1500);
      fireEvent.pointerUp(target, { button: 0 });
      fireEvent.mouseUp(target, { button: 0 });
      fireEvent.click(target, { button: 0 });
      expect(onOutsideMouseUp).not.toHaveBeenCalled();
      expect(onOutsideClick).not.toHaveBeenCalled();

      // 手势结束后下一次点击正常生效。
      fireEvent.pointerDown(target, { button: 0 });
      fireEvent.click(target, { button: 0 });
      expect(onOutsideClick).toHaveBeenCalledTimes(1);
      view.unmount();
    } finally {
      vi.useRealTimers();
    }
  });

  it('portals DropdownMenuFixedAnchor to document.body (or portalContainer) with viewport coordinates', () => {
    const host = document.createElement('div');
    document.body.appendChild(host);
    try {
      const { container, rerender } = render(
        <DropdownMenu open>
          <DropdownMenuFixedAnchor x={320} y={180} />
          <DropdownMenuContent>
            <DropdownMenuItem>Copy</DropdownMenuItem>
          </DropdownMenuContent>
        </DropdownMenu>,
      );
      const anchor = document.body.querySelector<HTMLElement>('[data-fixed-menu-anchor]');
      expect(anchor).not.toBeNull();
      expect(container.contains(anchor)).toBe(false);
      expect(anchor!.parentElement).toBe(document.body);
      expect(anchor!.style.position).toBe('fixed');
      expect(anchor!.style.left).toBe('320px');
      expect(anchor!.style.top).toBe('180px');

      rerender(
        <DropdownMenu open>
          <DropdownMenuFixedAnchor x={40} y={55} portalContainer={host} />
          <DropdownMenuContent portalContainer={host}>
            <DropdownMenuItem>Copy</DropdownMenuItem>
          </DropdownMenuContent>
        </DropdownMenu>,
      );
      const customAnchor = host.querySelector<HTMLElement>('[data-fixed-menu-anchor]');
      expect(customAnchor).not.toBeNull();
      expect(customAnchor!.style.left).toBe('40px');
      expect(customAnchor!.style.top).toBe('55px');
    } finally {
      host.remove();
    }
  });

  // 回归测试（#15856）：默认 DropdownMenu 关闭并播放 animate-float-out 退场动画期间
  // （Radix Presence 仍挂载 DismissableLayer，data-state="closed"），再次左键点击触发器
  // 必须重新打开并保持 open=true，不能被同一 pointerdown 冒泡到 document 的 onDismiss() 撤销。
  // 同时验证退场期外部按钮点击不重复触发关闭、打开态外部点击仍防穿透、打开态右键触发器仍关闭。
  it('reopens a default DropdownMenu when its trigger is clicked during the close animation', () => {
    vi.useFakeTimers();
    const origGetComputedStyle = window.getComputedStyle.bind(window);
    const computedStyleSpy = vi
      .spyOn(window, 'getComputedStyle')
      .mockImplementation((el: Element, pseudo?: string | null) => {
        const computed = origGetComputedStyle(el, pseudo);
        if (el instanceof HTMLElement && el.hasAttribute('data-radix-menu-content')) {
          return new Proxy(computed, {
            get(target, prop) {
              if (prop === 'animationName') {
                return el.getAttribute('data-state') === 'closed' ? 'float-out' : 'float-in';
              }
              const value = Reflect.get(target, prop);
              return typeof value === 'function' ? value.bind(target) : value;
            },
          });
        }
        return computed;
      });
    try {
      const openChanges: boolean[] = [];
      const outsideEvents: Event[] = [];
      const onOutsideClick = vi.fn();
      const onItemSelect = vi.fn();

      function ReopenFixture() {
        const [open, setOpen] = useState(false);
        return (
          <div>
            <button type="button" onClick={onOutsideClick}>
              Outside Button
            </button>
            <DropdownMenu
              open={open}
              onOpenChange={(next) => {
                openChanges.push(next);
                setOpen(next);
              }}
            >
              <DropdownMenuTrigger>Menu Trigger</DropdownMenuTrigger>
              <DropdownMenuContent
                onPointerDownOutside={(event) => {
                  outsideEvents.push(event.detail.originalEvent);
                }}
              >
                <DropdownMenuItem onSelect={onItemSelect}>Check for updates</DropdownMenuItem>
              </DropdownMenuContent>
            </DropdownMenu>
          </div>
        );
      }

      render(<ReopenFixture />);
      const trigger = screen.getByRole('button', { name: 'Menu Trigger' });
      const outsideBtn = screen.getByRole('button', { name: 'Outside Button' });

      // 1. 打开菜单，推进 0ms 让 Radix DismissableLayer 挂上 document pointerdown 监听。
      fireEvent.pointerDown(trigger, { button: 0, ctrlKey: false });
      fireEvent.click(trigger, { button: 0 });
      act(() => {
        vi.advanceTimersByTime(0);
      });
      expect(screen.getByRole('menu').getAttribute('data-state')).toBe('open');

      // 2. 点击菜单项关闭：菜单进入退场动画（data-state="closed" 但 Presence 仍挂载）。
      fireEvent.click(screen.getByRole('menuitem', { name: 'Check for updates' }));
      expect(onItemSelect).toHaveBeenCalledTimes(1);
      const exitingMenu = screen.getByRole('menu');
      expect(exitingMenu.getAttribute('data-state')).toBe('closed');

      // 模拟真实 Chromium 原生输入事件时序：
      // 浏览器在每个独立 DOM 监听器返回、JS 调用栈清空后执行一次微任务检查点；
      // 因此 #root 上的 React 19 离散 pointerdown 触发 setOpen(true) 并经微任务提交后，
      // 同一原生 pointerdown 才继续冒泡到 document 上的 Radix DismissableLayer。
      // jsdom 的同步 dispatchEvent 不会在监听器之间执行微任务检查点，在 document.body
      // 冒泡阶段 flushSync(() => {}) 还原这一浏览器边界。
      const dispatchBrowserEvent = (target: EventTarget, event: Event) => {
        const checkpoint = () => {
          flushSync(() => {});
        };
        document.body.addEventListener(event.type, checkpoint, { once: true });
        const g = globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean };
        const prevActEnv = g.IS_REACT_ACT_ENVIRONMENT;
        g.IS_REACT_ACT_ENVIRONMENT = false;
        try {
          target.dispatchEvent(event);
        } finally {
          document.body.removeEventListener(event.type, checkpoint);
          g.IS_REACT_ACT_ENVIRONMENT = prevActEnv;
        }
        act(() => {});
      };

      openChanges.length = 0;
      outsideEvents.length = 0;
      const reopenPointerDown = new MouseEvent('pointerdown', {
        bubbles: true,
        cancelable: true,
        button: 0,
        ctrlKey: false,
      });
      dispatchBrowserEvent(trigger, reopenPointerDown);
      fireEvent.pointerUp(trigger, { button: 0 });
      fireEvent.click(trigger, { button: 0 });

      expect(openChanges).toEqual([true]);
      expect(outsideEvents).toContain(reopenPointerDown);
      expect(screen.getByRole('menu').getAttribute('data-state')).toBe('open');

      // 4. 打开态左键点击外部按钮：关闭菜单且不穿透；随后在退场动画期间立即点触发器仍能重开。
      openChanges.length = 0;
      fireEvent.pointerDown(outsideBtn, { button: 0 });
      fireEvent.mouseDown(outsideBtn, { button: 0 });
      fireEvent.pointerUp(outsideBtn, { button: 0 });
      fireEvent.mouseUp(outsideBtn, { button: 0 });
      fireEvent.click(outsideBtn, { button: 0 });
      expect(onOutsideClick).not.toHaveBeenCalled();
      expect(screen.getByRole('menu').getAttribute('data-state')).toBe('closed');

      openChanges.length = 0;
      dispatchBrowserEvent(
        trigger,
        new MouseEvent('pointerdown', {
          bubbles: true,
          cancelable: true,
          button: 0,
          ctrlKey: false,
        }),
      );
      fireEvent.click(trigger, { button: 0 });
      expect(openChanges).toEqual([true]);
      expect(screen.getByRole('menu').getAttribute('data-state')).toBe('open');

      // 5. 打开态右键点击触发器（不触发 Trigger.onOpenToggle）：仍应由 DismissableLayer 关闭菜单。
      openChanges.length = 0;
      dispatchBrowserEvent(
        trigger,
        new MouseEvent('pointerdown', {
          bubbles: true,
          cancelable: true,
          button: 2,
          ctrlKey: false,
        }),
      );
      expect(openChanges).toEqual([false]);
      expect(screen.getByRole('menu').getAttribute('data-state')).toBe('closed');

      // 6. 退场期间点击外部按钮：不应再次派发多余的 onOpenChange(false)，且点击正常到达外部按钮。
      openChanges.length = 0;
      dispatchBrowserEvent(
        outsideBtn,
        new MouseEvent('pointerdown', {
          bubbles: true,
          cancelable: true,
          button: 0,
          ctrlKey: false,
        }),
      );
      fireEvent.click(outsideBtn, { button: 0 });
      expect(openChanges).toEqual([]);
      expect(onOutsideClick).toHaveBeenCalledTimes(1);
    } finally {
      computedStyleSpy.mockRestore();
      vi.useRealTimers();
    }
  });
});
