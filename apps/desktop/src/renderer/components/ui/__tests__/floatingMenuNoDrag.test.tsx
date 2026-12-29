// @vitest-environment jsdom

import { cleanup, render, screen } from '@testing-library/react';
import { afterEach, describe, expect, it } from 'vitest';

import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuSub,
  DropdownMenuSubContent,
  DropdownMenuSubTrigger,
  DropdownMenuTrigger,
} from '../dropdown-menu';
import { Popover, PopoverContent, PopoverTrigger } from '../popover';
import { SelectParts } from '../select-parts';

function appRegionOf(element: HTMLElement): string | undefined {
  return (element.style as CSSStyleDeclaration & { WebkitAppRegion?: string }).WebkitAppRegion;
}

afterEach(() => {
  cleanup();
});

describe('floating Radix overlays opt out of window drag regions', () => {
  it('sets WebkitAppRegion no-drag on DropdownMenuContent and DropdownMenuSubContent while preserving custom style', () => {
    render(
      <DropdownMenu open>
        <DropdownMenuTrigger asChild>
          <button type="button">Open</button>
        </DropdownMenuTrigger>
        <DropdownMenuContent style={{ minWidth: '220px' }}>
          <DropdownMenuItem>Settings</DropdownMenuItem>
          <DropdownMenuSub open>
            <DropdownMenuSubTrigger>More</DropdownMenuSubTrigger>
            <DropdownMenuSubContent style={{ minWidth: '180px' }}>
              <DropdownMenuItem>Nested</DropdownMenuItem>
            </DropdownMenuSubContent>
          </DropdownMenuSub>
        </DropdownMenuContent>
      </DropdownMenu>,
    );

    const menus = screen.getAllByRole('menu');
    expect(menus.length).toBeGreaterThanOrEqual(2);
    expect(appRegionOf(menus[0])).toBe('no-drag');
    expect(menus[0].style.minWidth).toBe('220px');
    expect(appRegionOf(menus[1])).toBe('no-drag');
    expect(menus[1].style.minWidth).toBe('180px');
  });

  it('sets WebkitAppRegion no-drag on PopoverContent while preserving custom style', () => {
    render(
      <Popover open>
        <PopoverTrigger asChild>
          <button type="button">Open popover</button>
        </PopoverTrigger>
        <PopoverContent style={{ width: '300px' }}>Popover body</PopoverContent>
      </Popover>,
    );

    const content = screen.getByText('Popover body');
    expect(appRegionOf(content)).toBe('no-drag');
    expect(content.style.width).toBe('300px');
  });

  it('sets WebkitAppRegion no-drag on SelectParts.Content while preserving custom style', () => {
    render(
      <SelectParts.Root open value="a">
        <SelectParts.Trigger>Open select</SelectParts.Trigger>
        <SelectParts.Portal>
          <SelectParts.Content style={{ maxHeight: '240px' }}>
            <SelectParts.Viewport>
              <SelectParts.Item value="a">Option A</SelectParts.Item>
            </SelectParts.Viewport>
          </SelectParts.Content>
        </SelectParts.Portal>
      </SelectParts.Root>,
    );

    const content = screen.getByRole('listbox');
    expect(appRegionOf(content)).toBe('no-drag');
    expect(content.style.maxHeight).toBe('240px');
  });
});
