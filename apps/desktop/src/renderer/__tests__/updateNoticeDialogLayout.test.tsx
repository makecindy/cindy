// @vitest-environment jsdom

import { act, cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import '@/i18n';
import i18n from '@/i18n';
import { UpdateNoticeDialog } from '@/components/UpdateNoticeDialog';
import type { ReleaseNotes } from '@/release-notes';

function topicNotes(version: string, contributors: string[]): ReleaseNotes {
  return {
    version,
    date: '2026-07-29',
    contributors,
    sections: [],
    intro: '本次合并 77 个 PR。',
    topics: [
      {
        emoji: '🛠️',
        title: '后台任务面板',
        text: '右栏新增后台任务面板。',
        contributors: [contributors[0]],
      },
    ],
  };
}

function legacyNotes(version: string, contributors: string[]): ReleaseNotes {
  return {
    version,
    date: '2026-07-27',
    contributors,
    topics: [],
    sections: [
      { title: 'New Features', items: [{ text: '新增了一个东西', by: contributors[0] }] },
      { title: 'Bug Fixes', items: [{ text: '修了一个问题', by: contributors[0] }] },
    ],
  };
}

function renderDialog(notes: ReleaseNotes[]) {
  return render(
    <UpdateNoticeDialog
      open
      mode="auto"
      releaseNotes={notes}
      allVersions={null}
      loadVersion={vi.fn().mockResolvedValue(null)}
      onDismiss={vi.fn()}
    />,
  );
}

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
});

beforeEach(() => {
  vi.stubGlobal('IntersectionObserver', class {
    observe() {}
    unobserve() {}
    disconnect() {}
    takeRecords() { return []; }
  });
});

describe('UpdateNoticeDialog 单栏版式', () => {
  it('贡献者名单每个版本只渲染一次,不再 chrome 与子头各一份', () => {
    renderDialog([topicNotes('0.1.21', ['Kafeifei', 'yan', 'Dash'])]);
    const joined = 'Kafeifei · yan · Dash';
    expect(screen.getAllByText(joined)).toHaveLength(1);
  });

  it('感谢行落在各自版本块内,多版本同屏时归属明确', () => {
    renderDialog([
      topicNotes('0.1.21', ['Kafeifei', 'yan']),
      legacyNotes('0.1.17', ['Silas', 'Kmny']),
    ]);
    const thanksLabel = i18n.t('update.notice.thanksTo');
    const lines = screen.getAllByText(thanksLabel);
    expect(lines).toHaveLength(2);

    const blockOf = (el: HTMLElement) => el.closest('div.flex.flex-col') as HTMLElement;
    const first = blockOf(lines[0].parentElement as HTMLElement);
    expect(within(first).getByText('v0.1.21')).toBeTruthy();
    expect(within(first).getByText('Kafeifei · yan')).toBeTruthy();
    expect(within(first).queryByText('v0.1.17')).toBeNull();
    expect(within(first).queryByText('Silas · Kmny')).toBeNull();

    const second = blockOf(lines[1].parentElement as HTMLElement);
    expect(within(second).getByText('v0.1.17')).toBeTruthy();
    expect(within(second).getByText('Silas · Kmny')).toBeTruthy();
    expect(within(second).queryByText('v0.1.21')).toBeNull();
    expect(within(second).queryByText('Kafeifei · yan')).toBeNull();
  });

  it('旧格式(作者分组)也走单栏:两个小节标题都在,无左右分栏', () => {
    renderDialog([legacyNotes('0.1.17', ['Silas'])]);
    expect(screen.getByText(i18n.t('update.notice.newFeatures'))).toBeTruthy();
    expect(screen.getByText(i18n.t('update.notice.bugFixes'))).toBeTruthy();
    expect(screen.getByText('新增了一个东西')).toBeTruthy();
    expect(screen.getByText('修了一个问题')).toBeTruthy();
  });

  it('空小节不渲染成一个光秃秃的标题', () => {
    const notes: ReleaseNotes = {
      ...legacyNotes('0.1.16', ['Silas']),
      sections: [
        { title: 'New Features', items: [] },
        { title: 'Bug Fixes', items: [{ text: '只有修复', by: 'Silas' }] },
      ],
    };
    renderDialog([notes]);
    expect(screen.queryByText(i18n.t('update.notice.newFeatures'))).toBeNull();
    expect(screen.getByText(i18n.t('update.notice.bugFixes'))).toBeTruthy();
  });

  it('未知小节标题原样透出,不被误标成「新功能」', () => {
    const notes: ReleaseNotes = {
      ...legacyNotes('0.1.15', ['Silas']),
      sections: [
        { title: 'New Features', items: [{ text: 'A', by: 'Silas' }] },
        { title: 'Performance', items: [{ text: 'B', by: 'Silas' }] },
        { title: 'Docs', items: [{ text: 'C', by: 'Silas' }] },
      ],
    };
    renderDialog([notes]);
    expect(screen.getByText('Performance')).toBeTruthy();
    expect(screen.getByText('Docs')).toBeTruthy();
    expect(screen.getAllByText(i18n.t('update.notice.newFeatures'))).toHaveLength(1);
  });

  it('单版本 auto 模式:版本号出现在标题栏右上角与内容块两处', () => {
    renderDialog([topicNotes('0.1.21', ['Kafeifei'])]);
    expect(screen.getAllByText('v0.1.21')).toHaveLength(2);
    expect(screen.queryByText(i18n.t('update.notice.versionsSpan', { count: 1 }))).toBeNull();
  });

  it('手动历史在切换语言后原地刷新所有已加载版本,不重置滚动位置', async () => {
    await act(async () => { await i18n.changeLanguage('en'); });
    vi.stubGlobal('IntersectionObserver', class {
      private readonly callback: IntersectionObserverCallback;
      constructor(callback: IntersectionObserverCallback) {
        this.callback = callback;
      }
      observe = (target: Element) => {
        this.callback([{
          isIntersecting: true,
          target,
          boundingClientRect: { top: 0 },
        } as IntersectionObserverEntry], this as unknown as IntersectionObserver);
      };
      unobserve() {}
      disconnect() {}
      takeRecords() { return []; }
    });

    const localized = (version: string): ReleaseNotes => ({
      ...topicNotes(version, []),
      topics: [{
        title: `${i18n.language}-${version}`,
        text: '正文。',
        contributors: [],
      }],
    });
    const loadVersion = vi.fn(async (version: string) => localized(version));
    render(
      <UpdateNoticeDialog
        open
        mode="manual"
        releaseNotes={[localized('0.1.21')]}
        allVersions={['0.1.21', '0.1.20']}
        loadVersion={loadVersion}
        onDismiss={vi.fn()}
      />,
    );

    const oldLocaleTitle = await screen.findByText('en-0.1.20');
    const scrollBody = oldLocaleTitle.closest('.overflow-y-auto') as HTMLDivElement;
    scrollBody.scrollTop = 123;

    await act(async () => { await i18n.changeLanguage('ja'); });
    await waitFor(() => expect(screen.getByText('ja-0.1.20')).toBeTruthy());
    expect(screen.getByText('ja-0.1.21')).toBeTruthy();
    expect(scrollBody.scrollTop).toBe(123);

    vi.unstubAllGlobals();
    await act(async () => { await i18n.changeLanguage('en'); });
  });
});

describe('UpdateNoticeDialog 窗口拖动', () => {
  it('遮罩和标题栏可拖动，居中的公告内容和版本菜单保留交互，关闭后移除拖动区', () => {
    const props = {
      mode: 'manual' as const,
      releaseNotes: [topicNotes('0.1.21', ['Dash'])],
      allVersions: ['0.1.21', '0.1.20'],
      loadVersion: vi.fn().mockResolvedValue(null),
      onDismiss: vi.fn(),
    };
    const { rerender } = render(<UpdateNoticeDialog open {...props} />);
    const dialog = screen.getByRole('alertdialog');
    const overlay = dialog.parentElement!;
    const title = within(dialog).getByRole('heading', { name: i18n.t('update.notice.title') });
    const header = title.parentElement!;
    const trigger = within(header).getByRole('button');

    expect(overlay.style).toMatchObject({ WebkitAppRegion: 'drag' });
    expect(dialog.style).toMatchObject({ WebkitAppRegion: 'no-drag' });
    expect(dialog.className).not.toContain('translate-');
    expect(header.style).toMatchObject({ WebkitAppRegion: 'drag' });
    expect(header.className).toContain('mb-3.5');
    expect(header.className).not.toContain('pb-');
    expect(trigger.style).toMatchObject({ WebkitAppRegion: 'no-drag' });

    rerender(<UpdateNoticeDialog open={false} {...props} />);
    expect(document.body.contains(overlay)).toBe(false);
  });
});

describe('UpdateNoticeDialog 关闭方式', () => {
  it('点遮罩不关闭,只能用「知道了」或 Esc 关闭', () => {
    const onDismiss = vi.fn();
    render(
      <UpdateNoticeDialog
        open
        mode="auto"
        releaseNotes={[topicNotes('0.1.21', ['Dash'])]}
        allVersions={null}
        loadVersion={vi.fn().mockResolvedValue(null)}
        onDismiss={onDismiss}
      />,
    );
    const dialog = screen.getByRole('alertdialog');
    const overlay = dialog.closest('.modal-scrim');
    expect(overlay).not.toBeNull();
    fireEvent.pointerDown(overlay!, { button: 0, pointerType: 'mouse' });
    fireEvent.pointerUp(overlay!, { button: 0, pointerType: 'mouse' });
    fireEvent.click(overlay!);
    expect(onDismiss).not.toHaveBeenCalled();

    fireEvent.keyDown(dialog, { key: 'Escape' });
    expect(onDismiss).toHaveBeenCalledTimes(1);
    fireEvent.click(within(dialog).getByRole('button', { name: i18n.t('update.notice.gotIt') }));
    expect(onDismiss).toHaveBeenCalledTimes(2);
  });
});
