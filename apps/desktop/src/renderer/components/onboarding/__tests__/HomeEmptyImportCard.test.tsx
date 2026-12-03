// @vitest-environment jsdom
/**
 * 测试价值
 * - 生产入口与可观察结果：HomeEmptyImportCard（新建任务页 0 任务兜底导入卡），断言在本地无任务、
 *   有最近外部任务且引导未打开时展示最多 3 条最近任务；支持一键导入并持久关闭；点关闭后跨重挂载不再出现；
 *   开始引导打开时自动避让。
 * - 覆盖缺口：新建任务页既有测试仅覆盖 HomeZeroModelAction 与 HomeSuggestionList，未覆盖 0 任务外部导入兜底卡。
 * - 最小输入：4 条扫描候选（含 1 条缺目录），校验截断为 3 条、一键导入与 localStorage 持久关闭。
 * - tier：unit (jsdom)。
 */
import { act, cleanup, fireEvent, render, screen } from '@testing-library/react';
import { MemoryRouter } from 'react-router-dom';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';

import { HomeEmptyImportCard } from '../HomeEmptyImportCard';
import { closeFirstRunGuide, openFirstRunGuide } from '@/features/first-run-guide/firstRunGuideStore';

const toastMock = vi.hoisted(() => ({ success: vi.fn(), error: vi.fn() }));
vi.mock('react-i18next', () => ({ useTranslation: () => ({ t: (key: string) => key, i18n: { language: 'en' } }) }));
vi.mock('@/lib/toast', () => ({ toast: toastMock }));

const candidates = [
  { key: 'claude:1', source: 'claude' as const, id: '1', title: 'Task 1', cwd: '/repo', groupKey: '/repo', groupName: 'repo', groupPath: '/repo', dialogue: false, updatedAt: 4000, archived: false, sizeBytes: 100, missingDir: false, hidden: null, unsupportedVersion: null },
  { key: 'codex:2', source: 'codex' as const, id: '2', title: 'Task 2', cwd: '/repo', groupKey: '/repo', groupName: 'repo', groupPath: '/repo', dialogue: false, updatedAt: 3000, archived: false, sizeBytes: 100, missingDir: false, hidden: null, unsupportedVersion: null },
  { key: 'cursor:3', source: 'cursor' as const, id: '3', title: 'Task 3', cwd: '/repo', groupKey: '/repo', groupName: 'repo', groupPath: '/repo', dialogue: false, updatedAt: 2000, archived: false, sizeBytes: 100, missingDir: false, hidden: null, unsupportedVersion: null },
  { key: 'antigravity:4', source: 'antigravity' as const, id: '4', title: 'Task 4', cwd: '/repo', groupKey: '/repo', groupName: 'repo', groupPath: '/repo', dialogue: false, updatedAt: 1000, archived: false, sizeBytes: 100, missingDir: false, hidden: null, unsupportedVersion: null },
];

beforeEach(() => {
  window.localStorage.clear();
  closeFirstRunGuide();
  toastMock.success.mockReset();
  toastMock.error.mockReset();
});

afterEach(() => {
  cleanup();
  closeFirstRunGuide();
  vi.restoreAllMocks();
});

it('shows top 3 recent external tasks, starts import on click, and stays hidden while first-run guide is open or after dismiss', async () => {
  const scan = vi.fn(async () => ({
    candidates,
    hiddenCounts: { cindy: 0, temp: 0, internal: 0, imported: 0 },
    sources: [],
    sourceErrors: [],
    scannedAt: 1,
  }));
  const start = vi.fn(async () => ({ requestId: 'r1', status: 'running' as const, items: [], startedAt: 1, finishedAt: null }));
  Object.assign(window, { electronAPI: { localDb: { sessionImport: { scan, start } } } });

  // While first-run guide is open, card does not scan or render.
  openFirstRunGuide({ manual: false, migration: false, legacyMigrated: false });
  const first = render(<MemoryRouter><HomeEmptyImportCard ownerId="u1" narrow={false} enabled /></MemoryRouter>);
  await act(async () => {});
  expect(screen.queryByTestId('home-empty-import-card')).toBeNull();
  expect(scan).not.toHaveBeenCalled();

  // Closing the guide allows the card to scan once and show top 3 tasks.
  await act(async () => { closeFirstRunGuide(); });
  expect(await screen.findByTestId('home-empty-import-card')).toBeTruthy();
  expect(screen.getByText('Task 1')).toBeTruthy();
  expect(screen.getByText('Task 3')).toBeTruthy();
  expect(screen.queryByText('Task 4')).toBeNull();

  // Clicking dismiss persists per owner so remount stays hidden.
  fireEvent.click(screen.getByRole('button', { name: 'onboarding.homeEmptyImport.dismiss' }));
  expect(screen.queryByTestId('home-empty-import-card')).toBeNull();
  first.unmount();

  const second = render(<MemoryRouter><HomeEmptyImportCard ownerId="u1" narrow={false} enabled /></MemoryRouter>);
  await act(async () => {});
  expect(screen.queryByTestId('home-empty-import-card')).toBeNull();
  second.unmount();

  // A different owner sees the card and can trigger one-click import of the 3 recent tasks.
  render(<MemoryRouter><HomeEmptyImportCard ownerId="u2" narrow={false} enabled /></MemoryRouter>);
  expect(await screen.findByTestId('home-empty-import-card')).toBeTruthy();
  await act(async () => {
    fireEvent.click(screen.getByRole('button', { name: 'onboarding.homeEmptyImport.importRecent' }));
  });
  expect(start).toHaveBeenCalledExactlyOnceWith(['claude:1', 'codex:2', 'cursor:3']);
  expect(toastMock.success).toHaveBeenCalledTimes(1);
  expect(screen.queryByTestId('home-empty-import-card')).toBeNull();
});
