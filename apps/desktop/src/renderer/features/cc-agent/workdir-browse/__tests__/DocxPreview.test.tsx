// @vitest-environment jsdom

import { act, cleanup, render, screen, waitFor } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { DocxPreview } from '../DocxPreview';
import { FileBodyView } from '../FileBodyView';
import { isDocxPath } from '../lib/docxExt';
import type { DocxPreviewData } from '../../../../../shared/docxPreview';

const electronBridge = vi.hoisted(() => ({
  expose: vi.fn(),
  invoke: vi.fn(),
  on: vi.fn(),
  removeListener: vi.fn(),
  send: vi.fn(),
  sendSync: vi.fn(() => null),
  getPathForFile: vi.fn(() => ''),
}));

vi.mock('electron', () => ({
  contextBridge: { exposeInMainWorld: electronBridge.expose },
  ipcRenderer: {
    invoke: electronBridge.invoke,
    on: electronBridge.on,
    removeListener: electronBridge.removeListener,
    send: electronBridge.send,
    sendSync: electronBridge.sendSync,
  },
  webUtils: { getPathForFile: electronBridge.getPathForFile },
}));

vi.mock('react-i18next', async (importOriginal) => {
  const actual = await importOriginal<typeof import('react-i18next')>();
  return {
    ...actual,
    useTranslation: () => ({
      t: (key: string) => {
        if (key === 'ccAgent.workdirBrowse.unrenderable.notSupported') {
          return '此文件类型不支持在应用内预览';
        }
        if (key === 'ccAgent.workdirBrowse.unrenderable.cachedLocally') {
          return '已取回到本地，可用系统应用打开';
        }
        if (key === 'ccAgent.workdirBrowse.fileBody.docx.loading') return '正在加载文档预览…';
        if (key === 'ccAgent.workdirBrowse.fileBody.docx.empty') return '文档内容为空';
        if (key === 'ccAgent.workdirBrowse.fileBody.docx.truncatedNotice') {
          return '文档内容较多，已截断显示部分内容';
        }
        if (key === 'ccAgent.workdirBrowse.fileBody.docx.numberingIncompleteNotice') {
          return '部分列表编号无法准确还原，未自动重排编号';
        }
        return key;
      },
    }),
  };
});

vi.mock('@/lib/logger', () => ({
  createLogger: () => ({ warn: vi.fn(), error: vi.fn(), info: vi.fn(), debug: vi.fn() }),
}));

const sampleData = {
  blocks: [
    { kind: 'heading' as const, level: 1, text: '年度报告' },
    { kind: 'paragraph' as const, text: '这是正文段落。' },
    { kind: 'listItem' as const, ordered: true, level: 0, text: '第一项', marker: '1.' },
    { kind: 'listItem' as const, ordered: true, level: 1, text: '子项', marker: '1.1.' },
    { kind: 'listItem' as const, ordered: false, level: 0, text: '要点说明' },
    { kind: 'heading' as const, level: 2, text: '数据表' },
    {
      kind: 'table' as const,
      rows: [
        ['地区', '金额'],
        ['华东', '48000'],
      ],
    },
  ],
  truncated: false,
};

describe('isDocxPath', () => {
  it('matches .docx case-insensitively and rejects other extensions', () => {
    expect(isDocxPath('/a/report.docx')).toBe(true);
    expect(isDocxPath('C:\\docs\\REPORT.DOCX')).toBe(true);
    expect(isDocxPath('/a/report.doc')).toBe(false);
    expect(isDocxPath('/a/docx')).toBe(false);
    expect(isDocxPath('/a/report.docx.txt')).toBe(false);
  });
});

describe('DocxPreview', () => {
  const origElectronApi = (window as unknown as { electronAPI?: unknown }).electronAPI;
  const readDocxPreview = vi.fn();
  const readCached = vi.fn();

  beforeEach(() => {
    readDocxPreview.mockReset();
    readCached.mockReset();
    readCached.mockResolvedValue({ ok: false, code: 'BINARY_FILE' });
    (window as unknown as { electronAPI: unknown }).electronAPI = {
      platform: 'darwin',
      readDocxPreview,
      openSystemPreview: vi.fn(async () => true),
      openPath: vi.fn(async () => ({ success: true })),
      showItemInFolder: vi.fn(async () => ({ success: true })),
      fileBrowser: {
        readCached,
        writeFile: vi.fn(),
      },
      appShortcuts: {
        getState: () => ({ platform: 'darwin', overrides: {}, globalFailures: [] }),
        onChanged: () => () => undefined,
      },
    };
  });

  afterEach(() => {
    cleanup();
    vi.useRealTimers();
    (window as unknown as { electronAPI?: unknown }).electronAPI = origElectronApi;
  });

  it('renders nested ordered clauses with exact markers across intervening paragraphs and tables', async () => {
    readDocxPreview.mockResolvedValue({
      blocks: [
        { kind: 'listItem', ordered: true, level: 0, text: '甲方付款', marker: '1.' },
        { kind: 'paragraph', text: '说明段落' },
        { kind: 'listItem', ordered: true, level: 0, text: '乙方交付', marker: '2.' },
        { kind: 'listItem', ordered: true, level: 1, text: '子项一', marker: '1.' },
        { kind: 'listItem', ordered: true, level: 1, text: '子项二', marker: '2.' },
        { kind: 'listItem', ordered: true, level: 0, text: '违约责任', marker: '3.' },
        { kind: 'table', rows: [['条', '内容']] },
        { kind: 'listItem', ordered: true, level: 0, text: '附件重启', marker: '1.' },
        { kind: 'listItem', ordered: true, level: 1, text: '子款', marker: '1.1.' },
      ],
      truncated: false,
    });
    render(<DocxPreview workdir="/workspace" relPath="contract.docx" size={1234} mtimeMs={1000} />);

    expect(await screen.findByText('甲方付款')).toBeTruthy();
    expect(screen.queryByText('部分列表编号无法准确还原，未自动重排编号')).toBeNull();
    const lists = screen.getAllByRole('list');
    expect(lists).toHaveLength(5);
    for (const list of lists) {
      expect(list.className).not.toContain('list-decimal');
      expect(list.className).toContain('list-none');
    }
    const items = screen.getAllByRole('listitem');
    expect(items.map((el) => el.querySelector(':scope > span')?.textContent)).toEqual([
      '1.',
      '2.',
      '1.',
      '2.',
      '3.',
      '1.',
      '1.1.',
    ]);
    expect(lists[2].closest('li')?.textContent).toContain('乙方交付');
  });

  it('keeps marker-less items unmarked between bullets at the same level', async () => {
    readDocxPreview.mockResolvedValue({
      blocks: [
        { kind: 'listItem', ordered: false, level: 0, text: '要点一' },
        { kind: 'listItem', ordered: false, level: 0, text: '说明', marker: '' },
        { kind: 'listItem', ordered: false, level: 0, text: '要点二' },
      ],
      truncated: false,
    });
    render(<DocxPreview workdir="/workspace" relPath="notes.docx" size={1234} mtimeMs={1000} />);

    const items = await screen.findAllByRole('listitem');
    const bullets = items.map((item) =>
      item.closest('.list-none, .list-disc')?.classList.contains('list-disc'),
    );
    expect(bullets).toEqual([true, false, true]);
  });

  it('does not guess numbers and shows a notice when ordered numbering is incomplete', async () => {
    readDocxPreview.mockResolvedValue({
      blocks: [
        { kind: 'listItem', ordered: true, level: 0, text: '未解析条款甲' },
        { kind: 'listItem', ordered: true, level: 0, text: '未解析条款乙' },
      ],
      truncated: false,
      numberingIncomplete: true,
    });
    render(<DocxPreview workdir="/workspace" relPath="complex.docx" size={1234} mtimeMs={1000} />);

    expect(await screen.findByText('部分列表编号无法准确还原，未自动重排编号')).toBeTruthy();
    const [list] = screen.getAllByRole('list');
    expect(list.className).not.toContain('list-decimal');
    expect(list.className).toContain('list-none');
    expect(screen.getAllByRole('listitem').map((el) => el.textContent)).toEqual([
      '未解析条款甲',
      '未解析条款乙',
    ]);
  });

  it('renders headings, paragraphs, lists, and tables from the parsed document', async () => {
    readDocxPreview.mockResolvedValue(sampleData);
    render(<DocxPreview workdir="/workspace" relPath="report.docx" size={1234} mtimeMs={1000} />);

    expect(await screen.findByRole('heading', { name: '年度报告', level: 1 })).toBeTruthy();
    expect(screen.getByRole('heading', { name: '数据表', level: 2 })).toBeTruthy();
    expect(screen.getByText('这是正文段落。')).toBeTruthy();
    expect(screen.getAllByRole('list')).toHaveLength(3);
    const items = screen.getAllByRole('listitem');
    expect(items).toHaveLength(3);
    expect(items[0].querySelector(':scope > span')?.textContent).toBe('1.');
    expect(items[0].textContent).toContain('第一项');
    expect(items[1].querySelector(':scope > span')?.textContent).toBe('1.1.');
    expect(items[1].textContent).toContain('子项');
    expect(items[2].textContent).toBe('要点说明');
    expect(screen.getByRole('table')).toBeTruthy();
    expect(screen.getByRole('cell', { name: '华东' })).toBeTruthy();
    expect(screen.getByRole('cell', { name: '48000' })).toBeTruthy();
    expect(readDocxPreview).toHaveBeenCalledWith({ filePath: '/workspace/report.docx' });
  });

  it('renders merged table cells so trailing numbers remain under their header column', async () => {
    readDocxPreview.mockResolvedValue({
      blocks: [
        {
          kind: 'table' as const,
          rows: [
            ['Label', 'Q1', 'Q2'],
            ['Combined', '999'],
          ],
          columnSpans: [
            [1, 1, 1],
            [2, 1],
          ],
        },
      ],
      truncated: false,
    });
    render(<DocxPreview workdir="/workspace" relPath="merged.docx" size={1234} mtimeMs={1000} />);
    const table = await screen.findByRole('table');
    const rows = Array.from(table.querySelectorAll('tr'));
    const headers = Array.from(rows[0].querySelectorAll('td')).map((cell) => cell.textContent);
    expect(headers).toEqual(['Label', 'Q1', 'Q2']);
    const valueCell = Array.from(rows[1].querySelectorAll('td')).find(
      (cell) => cell.textContent === '999',
    );
    const combinedCell = Array.from(rows[1].querySelectorAll('td')).find(
      (cell) => cell.textContent === 'Combined',
    );
    expect(combinedCell?.getAttribute('colspan')).toBe('2');
    const gridColumn = (row: HTMLTableRowElement, target: HTMLTableCellElement): number => {
      let column = 0;
      for (const cell of Array.from(row.querySelectorAll('td'))) {
        if (cell === target) return column;
        column += Number(cell.getAttribute('colspan') ?? '1');
      }
      return -1;
    };
    const q2Header = Array.from(rows[0].querySelectorAll('td'))[2] as HTMLTableCellElement;
    expect(valueCell).toBeInstanceOf(HTMLTableCellElement);
    expect(gridColumn(rows[1], valueCell as HTMLTableCellElement)).toBe(
      gridColumn(rows[0], q2Header),
    );
  });

  it('renders legacy table responses without column spans', async () => {
    readDocxPreview.mockResolvedValue({
      blocks: [
        {
          kind: 'table',
          rows: [
            ['A', 'B'],
            ['C', 'D'],
          ],
        },
      ],
      truncated: false,
    });
    render(<DocxPreview workdir="/workspace" relPath="legacy.docx" size={1234} mtimeMs={1000} />);
    const cells = await screen.findAllByRole('cell');
    expect(cells.map((cell) => cell.textContent)).toEqual(['A', 'B', 'C', 'D']);
    expect(cells.every((cell) => !cell.hasAttribute('colspan'))).toBe(true);
  });

  it('shows the truncated notice and empty state', async () => {
    readDocxPreview.mockResolvedValueOnce({ ...sampleData, truncated: true });
    const view = render(
      <DocxPreview workdir="/workspace" relPath="report.docx" size={1234} mtimeMs={1000} />,
    );
    expect(await screen.findByText('文档内容较多，已截断显示部分内容')).toBeTruthy();
    view.unmount();

    readDocxPreview.mockResolvedValueOnce({ blocks: [], truncated: false });
    render(<DocxPreview workdir="/workspace" relPath="empty.docx" size={10} mtimeMs={1000} />);
    expect(await screen.findByText('文档内容为空')).toBeTruthy();
  });

  it('shows the truncation notice instead of the empty state when no blocks survive', async () => {
    readDocxPreview.mockResolvedValueOnce({ blocks: [], truncated: true });
    render(<DocxPreview workdir="/workspace" relPath="truncated.docx" size={1234} mtimeMs={1000} />);
    expect(await screen.findByText('文档内容较多，已截断显示部分内容')).toBeTruthy();
    expect(screen.queryByText('文档内容为空')).toBeNull();
  });

  it('falls back to the unrenderable placeholder when parsing fails', async () => {
    readDocxPreview.mockRejectedValue(new Error('[INVALID_PARAMS] invalid archive'));
    render(<DocxPreview workdir="/workspace" relPath="broken.docx" size={12} mtimeMs={1000} />);
    expect(await screen.findByText('此文件类型不支持在应用内预览')).toBeTruthy();
  });

  it('waits until visible before reading and reuses the loaded preview', async () => {
    readDocxPreview.mockResolvedValue(sampleData);
    const view = (visible: boolean) => (
      <FileBodyView
        workdir="/workspace"
        relPath="report.docx"
        visible={visible}
        content={{
          kind: 'binary',
          stat: { relPath: 'report.docx', type: 'file', size: 1234, mtimeMs: 1000 },
        }}
      />
    );
    const { rerender } = render(view(false));
    expect(readDocxPreview).not.toHaveBeenCalled();

    rerender(view(true));
    expect(await screen.findByRole('heading', { name: '年度报告', level: 1 })).toBeTruthy();
    expect(readDocxPreview).toHaveBeenCalledTimes(1);

    rerender(view(false));
    rerender(view(true));
    expect(await screen.findByRole('heading', { name: '年度报告', level: 1 })).toBeTruthy();
    expect(readDocxPreview).toHaveBeenCalledTimes(1);
  });

  it('renders a local binary docx in FileBodyView instead of the unsupported placeholder', async () => {
    readDocxPreview.mockResolvedValue(sampleData);
    render(
      <FileBodyView
        workdir="/workspace"
        relPath="report.docx"
        content={{
          kind: 'binary',
          stat: { relPath: 'report.docx', type: 'file', size: 1234, mtimeMs: 1000 },
        }}
      />,
    );
    expect(await screen.findByRole('heading', { name: '年度报告', level: 1 })).toBeTruthy();
    expect(screen.queryByText('此文件类型不支持在应用内预览')).toBeNull();
    expect(readDocxPreview).toHaveBeenCalledWith({ filePath: '/workspace/report.docx' });
  });

  it('renders a remote cached docx through the cache copy path', async () => {
    readDocxPreview.mockResolvedValue(sampleData);
    render(
      <FileBodyView
        workdir="/remote/work"
        relPath="report.docx"
        deviceId="device-a"
        content={{
          kind: 'cached',
          stat: { relPath: 'report.docx', type: 'file', size: 1234, mtimeMs: 1000 },
          cachePath: '/cache/report.docx',
        }}
      />,
    );
    expect(await screen.findByRole('heading', { name: '年度报告', level: 1 })).toBeTruthy();
    expect(readDocxPreview).toHaveBeenCalledWith({ filePath: '/cache/report.docx' });
    expect(readCached).not.toHaveBeenCalled();
  });

  it('recovers plain text from a cached copy with a docx extension', async () => {
    readDocxPreview.mockRejectedValue(new Error('[INVALID_PARAMS] Invalid or unsupported document archive'));
    readCached.mockResolvedValue({ ok: true, kind: 'text', content: 'PLAINBODY', truncated: true });
    render(
      <FileBodyView
        workdir="/remote/work"
        relPath="report.docx"
        deviceId="device-a"
        content={{
          kind: 'cached',
          stat: { relPath: 'report.docx', type: 'file', size: 1234, mtimeMs: 1000 },
          cachePath: '/cache/report.docx',
        }}
      />,
    );
    expect(await screen.findByText('PLAINBODY')).toBeTruthy();
    expect(screen.getByText('ccAgent.workdirBrowse.fileBody.cachedTruncatedNotice')).toBeTruthy();
    expect(readCached).toHaveBeenCalledWith({ cachePath: '/cache/report.docx' });
  });

  it('falls back to the cached placeholder when a remote docx cannot be parsed', async () => {
    readDocxPreview.mockRejectedValue(new Error('[PRECONDITION_FAILED] document content exceeds the size limit'));
    render(
      <FileBodyView
        workdir="/remote/work"
        relPath="report.docx"
        deviceId="device-a"
        content={{
          kind: 'cached',
          stat: { relPath: 'report.docx', type: 'file', size: 1234, mtimeMs: 1000 },
          cachePath: '/cache/report.docx',
        }}
      />,
    );
    await waitFor(() => expect(screen.getByText('已取回到本地，可用系统应用打开')).toBeTruthy());
    expect(screen.queryByRole('heading')).toBeNull();
    expect(readCached).not.toHaveBeenCalled();
  });

  it('renders a local docx when FileBodyView uses the detached sidebar preload API', async () => {
    electronBridge.invoke.mockReset();
    electronBridge.invoke.mockResolvedValue(sampleData);
    await import('../../../../../preload/sidebarWindowPreload');
    const exposed = electronBridge.expose.mock.calls.find(([name]) => name === 'electronAPI')?.[1];
    expect(exposed).toBeDefined();
    (window as unknown as { electronAPI: unknown }).electronAPI = exposed;
    render(
      <FileBodyView
        workdir="/workspace"
        relPath="report.docx"
        content={{
          kind: 'binary',
          stat: { relPath: 'report.docx', type: 'file', size: 1234, mtimeMs: 1000 },
        }}
      />,
    );
    expect(await screen.findByRole('heading', { name: '年度报告', level: 1 })).toBeTruthy();
    expect(screen.queryByText('此文件类型不支持在应用内预览')).toBeNull();
    expect(electronBridge.invoke).toHaveBeenCalledWith('read-docx-preview', {
      filePath: '/workspace/report.docx',
    });
  });

  function deferred<T>() {
    let resolve!: (value: T) => void;
    let reject!: (reason?: unknown) => void;
    const promise = new Promise<T>((res, rej) => {
      resolve = res;
      reject = rej;
    });
    return { promise, resolve, reject };
  }

  const flushPromises = async () => {
    await act(async () => {
      await Promise.resolve();
      await Promise.resolve();
    });
  };

  const queueBusyError = () =>
    new Error('[PRECONDITION_FAILED] too many concurrent document previews');

  it('retries the current document when earlier slow documents fill the preview queue', async () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    const paths = ['one.docx', 'two.docx', 'three.docx', 'four.docx', 'five.docx'];
    const early = paths.slice(0, 4).map(() => deferred<typeof sampleData>());
    const current = deferred<typeof sampleData>();
    let call = 0;
    readDocxPreview.mockImplementation(({ filePath }: { filePath: string }) => {
      const index = call;
      call += 1;
      if (index < 4) return early[index].promise;
      if (index === 4) return Promise.reject(queueBusyError());
      expect(filePath).toBe('/workspace/five.docx');
      return current.promise;
    });
    const view = render(
      <DocxPreview workdir="/workspace" relPath={paths[0]} size={1} mtimeMs={1} />,
    );
    for (const path of paths.slice(1)) {
      view.rerender(<DocxPreview workdir="/workspace" relPath={path} size={1} mtimeMs={1} />);
    }
    await flushPromises();
    expect(readDocxPreview).toHaveBeenCalledTimes(5);

    const staleData = {
      blocks: [{ kind: 'paragraph' as const, text: 'stale' }],
      truncated: false,
    };
    await act(async () => {
      for (const item of early) item.resolve(staleData);
      await Promise.resolve();
      await Promise.resolve();
    });
    expect(screen.queryByText('stale')).toBeNull();

    await act(async () => {
      await vi.advanceTimersByTimeAsync(100);
    });
    expect(readDocxPreview).toHaveBeenCalledTimes(6);
    await act(async () => {
      current.resolve({
        blocks: [{ kind: 'heading', level: 1, text: 'Current' }],
        truncated: false,
      });
      await Promise.resolve();
      await Promise.resolve();
    });
    expect(screen.getByRole('heading', { name: 'Current', level: 1 })).toBeTruthy();
    expect(screen.queryByText('stale')).toBeNull();
  });

  it('cancels a pending queue retry when switching files', async () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    readDocxPreview
      .mockImplementationOnce(() => Promise.reject(queueBusyError()))
      .mockImplementationOnce(() => Promise.resolve(sampleData));
    const view = render(
      <DocxPreview workdir="/workspace" relPath="first.docx" size={1} mtimeMs={1} />,
    );
    await flushPromises();
    expect(readDocxPreview).toHaveBeenCalledTimes(1);
    view.rerender(
      <DocxPreview workdir="/workspace" relPath="second.docx" size={1} mtimeMs={1} />,
    );
    await flushPromises();
    expect(readDocxPreview).toHaveBeenCalledTimes(2);
    expect(screen.getByRole('heading', { name: '年度报告', level: 1 })).toBeTruthy();
    await act(async () => {
      await vi.advanceTimersByTimeAsync(60_000);
    });
    expect(readDocxPreview).toHaveBeenCalledTimes(2);
  });

  it.each([
    '[INVALID_PARAMS] Invalid or unsupported document archive',
    '[PRECONDITION_FAILED] document content exceeds the size limit',
  ])('does not retry non-queue failure %s', async (message) => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    readDocxPreview.mockRejectedValue(new Error(message));
    render(<DocxPreview workdir="/workspace" relPath="broken.docx" size={1} mtimeMs={1} />);
    await flushPromises();
    expect(readDocxPreview).toHaveBeenCalledTimes(1);
    expect(screen.getByText('此文件类型不支持在应用内预览')).toBeTruthy();
    await act(async () => {
      await vi.advanceTimersByTimeAsync(60_000);
    });
    expect(readDocxPreview).toHaveBeenCalledTimes(1);
  });

  it('bounds queue retries and settles on the final failure', async () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    readDocxPreview.mockRejectedValue(queueBusyError());
    render(<DocxPreview workdir="/workspace" relPath="busy.docx" size={1} mtimeMs={1} />);
    await flushPromises();
    expect(readDocxPreview).toHaveBeenCalledTimes(1);
    await act(async () => {
      await vi.advanceTimersByTimeAsync(120_000);
    });
    const calls = readDocxPreview.mock.calls.length;
    expect(calls).toBeGreaterThan(1);
    expect(calls).toBeLessThanOrEqual(100);
    expect(screen.getByText('此文件类型不支持在应用内预览')).toBeTruthy();
    await act(async () => {
      await vi.advanceTimersByTimeAsync(120_000);
    });
    expect(readDocxPreview).toHaveBeenCalledTimes(calls);
  });

  it('clears queue retry timers on unmount', async () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    readDocxPreview.mockRejectedValue(queueBusyError());
    const view = render(
      <DocxPreview workdir="/workspace" relPath="busy.docx" size={1} mtimeMs={1} />,
    );
    await flushPromises();
    view.unmount();
    await act(async () => {
      await vi.advanceTimersByTimeAsync(120_000);
    });
    expect(readDocxPreview).toHaveBeenCalledTimes(1);
  });

  const headingData = (text: string): DocxPreviewData => ({
    blocks: [{ kind: 'heading', level: 1, text }],
    truncated: false,
  });

  it('keeps the loaded preview through delayed first load, async refresh, and queued refresh', async () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    const initial = deferred<DocxPreviewData>();
    readDocxPreview.mockImplementationOnce(() => initial.promise);
    const view = render(
      <DocxPreview workdir="/workspace" relPath="refresh.docx" size={10} mtimeMs={100} />,
    );
    expect(screen.queryByText('正在加载文档预览…')).toBeNull();
    await act(async () => {
      await vi.advanceTimersByTimeAsync(300);
    });
    expect(screen.getByText('正在加载文档预览…')).toBeTruthy();
    await act(async () => {
      initial.resolve(headingData('初版正文'));
      await Promise.resolve();
      await Promise.resolve();
    });
    expect(screen.getByRole('heading', { name: '初版正文' })).toBeTruthy();
    expect(screen.queryByText('正在加载文档预览…')).toBeNull();
    expect(readDocxPreview).toHaveBeenCalledTimes(1);

    const refresh = deferred<DocxPreviewData>();
    readDocxPreview.mockImplementationOnce(() => refresh.promise);
    view.rerender(
      <DocxPreview workdir="/workspace" relPath="refresh.docx" size={11} mtimeMs={101} />,
    );
    expect(screen.getByRole('heading', { name: '初版正文' })).toBeTruthy();
    expect(screen.queryByText('正在加载文档预览…')).toBeNull();
    await act(async () => {
      await vi.advanceTimersByTimeAsync(1_000);
    });
    expect(screen.getByRole('heading', { name: '初版正文' })).toBeTruthy();
    expect(screen.queryByText('正在加载文档预览…')).toBeNull();
    expect(readDocxPreview).toHaveBeenCalledTimes(2);
    await act(async () => {
      refresh.resolve(headingData('刷新正文'));
      await Promise.resolve();
      await Promise.resolve();
    });
    expect(screen.getByRole('heading', { name: '刷新正文' })).toBeTruthy();
    expect(screen.queryByRole('heading', { name: '初版正文' })).toBeNull();

    const retried = deferred<DocxPreviewData>();
    readDocxPreview
      .mockImplementationOnce(() => Promise.reject(queueBusyError()))
      .mockImplementationOnce(() => retried.promise);
    view.rerender(
      <DocxPreview workdir="/workspace" relPath="refresh.docx" size={12} mtimeMs={102} />,
    );
    await flushPromises();
    expect(readDocxPreview).toHaveBeenCalledTimes(3);
    expect(screen.getByRole('heading', { name: '刷新正文' })).toBeTruthy();
    await act(async () => {
      await vi.advanceTimersByTimeAsync(100);
    });
    expect(readDocxPreview).toHaveBeenCalledTimes(4);
    expect(screen.getByRole('heading', { name: '刷新正文' })).toBeTruthy();
    await act(async () => {
      retried.resolve(headingData('再次刷新'));
      await Promise.resolve();
      await Promise.resolve();
    });
    expect(screen.getByRole('heading', { name: '再次刷新' })).toBeTruthy();
    expect(screen.queryByRole('heading', { name: '刷新正文' })).toBeNull();
  });

  it('hides the previous document immediately when the path changes and ignores stale responses', async () => {
    readDocxPreview.mockResolvedValueOnce(headingData('甲文档'));
    const view = render(
      <DocxPreview workdir="/workspace" relPath="a.docx" size={1} mtimeMs={1} />,
    );
    expect(await screen.findByRole('heading', { name: '甲文档' })).toBeTruthy();
    const slowRefresh = deferred<DocxPreviewData>();
    const nextDocument = deferred<DocxPreviewData>();
    readDocxPreview
      .mockImplementationOnce(() => slowRefresh.promise)
      .mockImplementationOnce(() => nextDocument.promise);
    view.rerender(
      <DocxPreview workdir="/workspace" relPath="a.docx" size={2} mtimeMs={2} />,
    );
    expect(screen.getByRole('heading', { name: '甲文档' })).toBeTruthy();
    view.rerender(
      <DocxPreview workdir="/workspace" relPath="b.docx" size={2} mtimeMs={2} />,
    );
    expect(screen.queryByRole('heading', { name: '甲文档' })).toBeNull();
    await act(async () => {
      slowRefresh.resolve(headingData('陈旧刷新'));
      await Promise.resolve();
      await Promise.resolve();
    });
    expect(screen.queryByRole('heading', { name: '陈旧刷新' })).toBeNull();
    expect(screen.queryByRole('heading', { name: '甲文档' })).toBeNull();
    await act(async () => {
      nextDocument.resolve(headingData('乙文档'));
      await Promise.resolve();
      await Promise.resolve();
    });
    expect(screen.getByRole('heading', { name: '乙文档' })).toBeTruthy();
    expect(readDocxPreview).toHaveBeenCalledTimes(3);
  });

  it('ignores an older same-file refresh that resolves after a newer one', async () => {
    readDocxPreview.mockResolvedValueOnce(headingData('初版'));
    const view = render(
      <DocxPreview workdir="/workspace" relPath="same.docx" size={1} mtimeMs={1} />,
    );
    expect(await screen.findByRole('heading', { name: '初版' })).toBeTruthy();
    const first = deferred<DocxPreviewData>();
    const second = deferred<DocxPreviewData>();
    readDocxPreview
      .mockImplementationOnce(() => first.promise)
      .mockImplementationOnce(() => second.promise);
    view.rerender(
      <DocxPreview workdir="/workspace" relPath="same.docx" size={2} mtimeMs={2} />,
    );
    view.rerender(
      <DocxPreview workdir="/workspace" relPath="same.docx" size={3} mtimeMs={3} />,
    );
    expect(screen.getByRole('heading', { name: '初版' })).toBeTruthy();
    await act(async () => {
      second.resolve(headingData('新版'));
      await Promise.resolve();
      await Promise.resolve();
    });
    expect(screen.getByRole('heading', { name: '新版' })).toBeTruthy();
    await act(async () => {
      first.resolve(headingData('过期版'));
      await Promise.resolve();
      await Promise.resolve();
    });
    expect(screen.getByRole('heading', { name: '新版' })).toBeTruthy();
    expect(screen.queryByRole('heading', { name: '过期版' })).toBeNull();
    expect(readDocxPreview).toHaveBeenCalledTimes(3);
  });

  it('hides a remote cached docx when the remote source changes at the same cache path', async () => {
    readDocxPreview.mockResolvedValueOnce(headingData('设备甲文档'));
    const content = {
      kind: 'cached' as const,
      stat: { relPath: 'report.docx', type: 'file' as const, size: 1234, mtimeMs: 1000 },
      cachePath: '/cache/report.docx',
    };
    const view = render(
      <FileBodyView
        workdir="/remote/work"
        relPath="report.docx"
        deviceId="device-a"
        content={content}
      />,
    );
    expect(await screen.findByRole('heading', { name: '设备甲文档' })).toBeTruthy();
    const nextSource = deferred<DocxPreviewData>();
    readDocxPreview.mockImplementationOnce(() => nextSource.promise);
    view.rerender(
      <FileBodyView
        workdir="/remote/work"
        relPath="report.docx"
        deviceId="device-b"
        content={content}
      />,
    );
    expect(screen.queryByRole('heading', { name: '设备甲文档' })).toBeNull();
    expect(readDocxPreview).toHaveBeenCalledTimes(2);
    await act(async () => {
      nextSource.resolve(headingData('设备乙文档'));
      await Promise.resolve();
      await Promise.resolve();
    });
    expect(screen.getByRole('heading', { name: '设备乙文档' })).toBeTruthy();
    expect(screen.queryByRole('heading', { name: '设备甲文档' })).toBeNull();
  });

  it('shows the failure notice when a same-file refresh fails and hides it on path switch', async () => {
    readDocxPreview.mockResolvedValueOnce(headingData('可用文档'));
    const view = render(
      <DocxPreview workdir="/workspace" relPath="a.docx" size={1} mtimeMs={1} />,
    );
    expect(await screen.findByRole('heading', { name: '可用文档' })).toBeTruthy();
    readDocxPreview.mockRejectedValueOnce(
      new Error('[PRECONDITION_FAILED] document content exceeds the size limit'),
    );
    view.rerender(
      <DocxPreview workdir="/workspace" relPath="a.docx" size={2} mtimeMs={2} />,
    );
    expect(await screen.findByText('此文件类型不支持在应用内预览')).toBeTruthy();
    expect(screen.queryByRole('heading', { name: '可用文档' })).toBeNull();
    const pending = deferred<DocxPreviewData>();
    readDocxPreview.mockImplementationOnce(() => pending.promise);
    view.rerender(
      <DocxPreview workdir="/workspace" relPath="b.docx" size={1} mtimeMs={1} />,
    );
    expect(screen.queryByText('此文件类型不支持在应用内预览')).toBeNull();
    await act(async () => {
      pending.resolve(headingData('新文档'));
      await Promise.resolve();
      await Promise.resolve();
    });
    expect(screen.getByRole('heading', { name: '新文档' })).toBeTruthy();
  });

  it('reuses the loaded preview while hidden and refreshes only after becoming visible again', async () => {
    readDocxPreview.mockResolvedValueOnce(headingData('初版'));
    const view = render(
      <DocxPreview workdir="/workspace" relPath="report.docx" size={1} mtimeMs={1} visible />,
    );
    expect(await screen.findByRole('heading', { name: '初版' })).toBeTruthy();
    view.rerender(
      <DocxPreview
        workdir="/workspace"
        relPath="report.docx"
        size={1}
        mtimeMs={1}
        visible={false}
      />,
    );
    view.rerender(
      <DocxPreview workdir="/workspace" relPath="report.docx" size={1} mtimeMs={1} visible />,
    );
    expect(screen.getByRole('heading', { name: '初版' })).toBeTruthy();
    expect(readDocxPreview).toHaveBeenCalledTimes(1);
    view.rerender(
      <DocxPreview
        workdir="/workspace"
        relPath="report.docx"
        size={2}
        mtimeMs={2}
        visible={false}
      />,
    );
    expect(readDocxPreview).toHaveBeenCalledTimes(1);
    const refresh = deferred<DocxPreviewData>();
    readDocxPreview.mockImplementationOnce(() => refresh.promise);
    view.rerender(
      <DocxPreview workdir="/workspace" relPath="report.docx" size={2} mtimeMs={2} visible />,
    );
    expect(screen.getByRole('heading', { name: '初版' })).toBeTruthy();
    expect(readDocxPreview).toHaveBeenCalledTimes(2);
    await flushPromises();
    view.unmount();
    await act(async () => {
      refresh.resolve(headingData('卸载后'));
      await Promise.resolve();
      await Promise.resolve();
    });
    expect(readDocxPreview).toHaveBeenCalledTimes(2);
  });

  it('clears a same-file refresh retry timer on unmount', async () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    readDocxPreview.mockResolvedValueOnce(headingData('已载入'));
    const view = render(
      <DocxPreview workdir="/workspace" relPath="refresh.docx" size={1} mtimeMs={1} />,
    );
    await flushPromises();
    expect(screen.getByRole('heading', { name: '已载入' })).toBeTruthy();
    expect(readDocxPreview).toHaveBeenCalledTimes(1);
    readDocxPreview.mockRejectedValueOnce(queueBusyError());
    view.rerender(
      <DocxPreview workdir="/workspace" relPath="refresh.docx" size={2} mtimeMs={2} />,
    );
    await flushPromises();
    expect(readDocxPreview).toHaveBeenCalledTimes(2);
    expect(screen.getByRole('heading', { name: '已载入' })).toBeTruthy();
    view.unmount();
    await act(async () => {
      await vi.advanceTimersByTimeAsync(120_000);
    });
    expect(readDocxPreview).toHaveBeenCalledTimes(2);
  });
});
