/**
 * Regression coverage for signed Plugin icon failure and recovery.
 * @vitest-environment jsdom
 */

import { fireEvent, render } from '@testing-library/react';
import { createRef, useLayoutEffect } from 'react';
import { afterEach, describe, expect, it, vi } from 'vitest';

import { __resetLoadedPluginIconsForTest, GhostPluginIcon } from '../GhostPluginIcon';
import { LEGACY_SCAFFOLD_ICON_DATA_URL } from './fixtures/legacyScaffoldIcon';

afterEach(() => {
  __resetLoadedPluginIconsForTest();
});

describe('GhostPluginIcon', () => {
  it('uses a functional symbol for the historical scaffold PNG and accepts an author replacement', () => {
    const onIconLoadError = vi.fn();
    const { container, rerender } = render(
      <GhostPluginIcon
        iconDataUrl={LEGACY_SCAFFOLD_ICON_DATA_URL}
        iconId="torch-announcements"
        iconName="火炬公告审核"
        onIconLoadError={onIconLoadError}
      />,
    );
    expect(container.querySelector('img')).toBeNull();
    expect(container.querySelector('svg')).not.toBeNull();
    expect(onIconLoadError).not.toHaveBeenCalled();

    const replacement =
      'data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR4nGNwcHD4DwADRAHA6ce2AgAAAABJRU5ErkJggg==';
    rerender(
      <GhostPluginIcon
        iconDataUrl={replacement}
        iconId="torch-announcements"
        iconName="火炬公告审核"
      />,
    );
    expect(container.querySelector('img')?.getAttribute('src')).toBe(replacement);
  });

  it('requests metadata renewal after a signed URL fails and accepts the replacement URL', () => {
    const onIconLoadError = vi.fn();
    const { container, rerender } = render(
      <GhostPluginIcon
        iconDataUrl="https://oss.example/old-icon?signature=old"
        iconId="cindy-github"
        iconName="Cindy GitHub"
        onIconLoadError={onIconLoadError}
      />,
    );

    fireEvent.error(container.querySelector('img')!);
    expect(onIconLoadError).toHaveBeenCalledTimes(1);
    expect(container.querySelector('img')).toBeNull();

    rerender(
      <GhostPluginIcon
        iconDataUrl="https://oss.example/new-icon?signature=new"
        iconId="cindy-github"
        iconName="Cindy GitHub"
        onIconLoadError={onIconLoadError}
      />,
    );
    expect(container.querySelector('img')?.getAttribute('src')).toBe(
      'https://oss.example/new-icon?signature=new',
    );
  });
});

it('retains fallback when an image error arrives before initial passive effects', () => {
  const onIconLoadError = vi.fn();
  function EarlyError() {
    const ref = createRef<HTMLSpanElement>();
    useLayoutEffect(() => {
      ref.current?.querySelector('img')?.dispatchEvent(new Event('error'));
    }, []);
    return <GhostPluginIcon iconId="tool-0" iconName="Tool 0"
      iconDataUrl="https://icons.invalid/old" iconContainerRef={ref}
      onIconLoadError={onIconLoadError} />;
  }
  const { container } = render(<EarlyError />);
  expect(onIconLoadError).toHaveBeenCalledTimes(1);
  expect(container.querySelector('img')).toBeNull();
  expect(container.querySelector('svg')).not.toBeNull();
});

it('keeps local placeholder visible until a remote icon loads and renders instantly on remount', () => {
  const localDataUrl =
    'data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR4nGNwcHD4DwADRAHA6ce2AgAAAABJRU5ErkJggg==';
  const remoteUrl = 'https://oss.example/plugin-icon.png?sig=1';
  const first = render(
    <GhostPluginIcon
      iconId="cindy-art"
      iconName="Art"
      iconDataUrl={remoteUrl}
      placeholderIconDataUrl={localDataUrl}
    />,
  );
  const imgsBeforeLoad = first.container.querySelectorAll('img');
  expect(imgsBeforeLoad).toHaveLength(2);
  expect(imgsBeforeLoad[0]?.getAttribute('src')).toBe(remoteUrl);
  expect(imgsBeforeLoad[0]?.className).toContain('opacity-0');
  expect(imgsBeforeLoad[1]?.getAttribute('src')).toBe(localDataUrl);

  fireEvent.load(imgsBeforeLoad[0]!);
  const imgsAfterLoad = first.container.querySelectorAll('img');
  expect(imgsAfterLoad).toHaveLength(1);
  expect(imgsAfterLoad[0]?.className).not.toContain('opacity-0');
  first.unmount();

  const second = render(
    <GhostPluginIcon
      iconId="cindy-art"
      iconName="Art"
      iconDataUrl={remoteUrl}
      placeholderIconDataUrl={localDataUrl}
    />,
  );
  const remountImgs = second.container.querySelectorAll('img');
  expect(remountImgs).toHaveLength(1);
  expect(remountImgs[0]?.className).not.toContain('opacity-0');
});

it('keeps displaying a valid local placeholder after the primary icon fails and falls back if the placeholder also fails', () => {
  const localDataUrl =
    'data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR4nGNwcHD4DwADRAHA6ce2AgAAAABJRU5ErkJggg==';
  const onIconLoadError = vi.fn();
  const { container, rerender } = render(
    <GhostPluginIcon
      iconId="cindy-art"
      iconName="Art"
      iconDataUrl="https://oss.example/expired-icon.png?sig=old"
      placeholderIconDataUrl={localDataUrl}
      onIconLoadError={onIconLoadError}
    />,
  );

  fireEvent.error(container.querySelectorAll('img')[0]!);
  expect(onIconLoadError).toHaveBeenCalledTimes(1);
  const fallbackImgs = container.querySelectorAll('img');
  expect(fallbackImgs).toHaveLength(1);
  expect(fallbackImgs[0]?.getAttribute('src')).toBe(localDataUrl);
  expect(fallbackImgs[0]?.className).not.toContain('opacity-0');
  expect(container.querySelector('svg')).toBeNull();

  rerender(
    <GhostPluginIcon
      iconId="cindy-art"
      iconName="Art"
      iconDataUrl="https://oss.example/renewed-icon.png?sig=new"
      placeholderIconDataUrl={localDataUrl}
      onIconLoadError={onIconLoadError}
    />,
  );
  const renewedImgs = container.querySelectorAll('img');
  expect(renewedImgs).toHaveLength(2);
  expect(renewedImgs[0]?.getAttribute('src')).toBe('https://oss.example/renewed-icon.png?sig=new');
  expect(renewedImgs[1]?.getAttribute('src')).toBe(localDataUrl);

  fireEvent.error(renewedImgs[0]!);
  expect(onIconLoadError).toHaveBeenCalledTimes(2);
  fireEvent.error(container.querySelector('img')!);
  expect(container.querySelector('img')).toBeNull();
  expect(container.querySelector('svg')).not.toBeNull();
});

it('shows placeholder while primary iconDataUrl is pending undefined, but keeps fallback for legacy scaffold icon', () => {
  const localDataUrl =
    'data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR4nGNwcHD4DwADRAHA6ce2AgAAAABJRU5ErkJggg==';
  const { container, rerender } = render(
    <GhostPluginIcon
      iconId="cindy-art"
      iconName="Art"
      iconDataUrl={undefined}
      placeholderIconDataUrl={localDataUrl}
    />,
  );
  const imgs = container.querySelectorAll('img');
  expect(imgs).toHaveLength(1);
  expect(imgs[0]?.getAttribute('src')).toBe(localDataUrl);
  expect(container.querySelector('svg')).toBeNull();

  rerender(
    <GhostPluginIcon
      iconId="cindy-art"
      iconName="Art"
      iconDataUrl={LEGACY_SCAFFOLD_ICON_DATA_URL}
      placeholderIconDataUrl={localDataUrl}
    />,
  );
  expect(container.querySelector('img')).toBeNull();
  expect(container.querySelector('svg')).not.toBeNull();
});

it('retains the previously loaded icon while transitioning to a new URL for the same plugin and clears it on plugin change', () => {
  const { container, rerender } = render(
    <GhostPluginIcon
      iconId="cindy-art"
      iconName="Art"
      iconDataUrl="https://oss.example/icon-v1.png?sig=1"
    />,
  );
  fireEvent.load(container.querySelector('img')!);

  rerender(
    <GhostPluginIcon
      iconId="cindy-art"
      iconName="Art"
      iconDataUrl="https://oss.example/icon-v2.png?sig=2"
    />,
  );
  const transitioningImgs = container.querySelectorAll('img');
  expect(transitioningImgs).toHaveLength(2);
  expect(transitioningImgs[0]?.getAttribute('src')).toBe('https://oss.example/icon-v2.png?sig=2');
  expect(transitioningImgs[0]?.className).toContain('opacity-0');
  expect(transitioningImgs[1]?.getAttribute('src')).toBe('https://oss.example/icon-v1.png?sig=1');
  expect(container.querySelector('svg')).toBeNull();

  fireEvent.load(transitioningImgs[0]!);
  expect(container.querySelectorAll('img')).toHaveLength(1);
  expect(container.querySelector('img')?.getAttribute('src')).toBe('https://oss.example/icon-v2.png?sig=2');

  rerender(
    <GhostPluginIcon
      iconId="cindy-other"
      iconName="Other"
      iconDataUrl="https://oss.example/other-icon.png?sig=1"
    />,
  );
  const switchedImgs = container.querySelectorAll('img');
  expect(switchedImgs).toHaveLength(1);
  expect(switchedImgs[0]?.getAttribute('src')).toBe('https://oss.example/other-icon.png?sig=1');
  expect(container.querySelector('svg')).not.toBeNull();
});

it('clears a retained local icon when the same plugin reports that its icon was removed', () => {
  const localDataUrl =
    'data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR4nGNwcHD4DwADRAHA6ce2AgAAAABJRU5ErkJggg==';
  const { container, rerender } = render(
    <GhostPluginIcon
      iconId="e2e-icon-removal"
      iconName="E2E 图标移除验收"
      iconDataUrl={localDataUrl}
    />,
  );
  expect(container.querySelector('img')?.getAttribute('src')).toBe(localDataUrl);
  expect(container.querySelector('svg')).toBeNull();

  rerender(
    <GhostPluginIcon
      iconId="e2e-icon-removal"
      iconName="E2E 图标移除验收"
      iconDataUrl={undefined}
      iconAbsent
    />,
  );
  expect(container.querySelector('img')).toBeNull();
  expect(container.querySelector('svg')).not.toBeNull();

  rerender(
    <GhostPluginIcon
      iconId="e2e-icon-removal"
      iconName="E2E 图标移除验收"
      iconDataUrl={localDataUrl}
      iconAbsent={false}
    />,
  );
  expect(container.querySelector('img')?.getAttribute('src')).toBe(localDataUrl);
});

it('keeps the retained icon while an undefined primary source is still resolving', () => {
  const { container, rerender } = render(
    <GhostPluginIcon
      iconId="cindy-art"
      iconName="Art"
      iconDataUrl="https://oss.example/icon-v1.png?sig=1"
    />,
  );
  fireEvent.load(container.querySelector('img')!);

  rerender(
    <GhostPluginIcon
      iconId="cindy-art"
      iconName="Art"
      iconDataUrl={undefined}
    />,
  );
  expect(container.querySelector('img')?.getAttribute('src')).toBe('https://oss.example/icon-v1.png?sig=1');
  expect(container.querySelector('svg')).toBeNull();
});
