// @vitest-environment jsdom

import { describe, expect, it, vi, beforeEach, afterEach } from 'vitest';
import { render, screen, fireEvent, waitFor, cleanup, act } from '@testing-library/react';

import { parseDelimitedPreview } from '../lib/csvParser';
import { delimiterForSpreadsheetPath, isCsvPath, isXlsxPath } from '../lib/spreadsheetExt';
import { FileBodyView } from '../FileBodyView';

vi.mock('react-i18next', async (importOriginal) => {
  const actual = await importOriginal<typeof import('react-i18next')>();
  return {
    ...actual,
    useTranslation: () => ({
      t: (key: string, params?: Record<string, unknown>) => {
        if (key === 'ccAgent.workdirBrowse.fileBody.spreadsheet.tableView') return '表格';
        if (key === 'ccAgent.workdirBrowse.fileBody.spreadsheet.sourceView') return '原文';
        if (key === 'ccAgent.workdirBrowse.fileBody.spreadsheet.viewModeAria') return '表格视图模式';
        if (key === 'ccAgent.workdirBrowse.fileBody.spreadsheet.sheetListAria') return '工作表列表';
        if (key === 'ccAgent.workdirBrowse.fileBody.spreadsheet.dimensions') {
          return `${params?.rows ?? 0} 行 · ${params?.cols ?? 0} 列`;
        }
        if (key === 'ccAgent.workdirBrowse.unrenderable.notSupported') {
          return '此文件类型不支持在应用内预览';
        }
        return key;
      },
    }),
  };
});

vi.mock('../lib/csvParser', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../lib/csvParser')>();
  return { ...actual, parseDelimitedPreview: vi.fn(actual.parseDelimitedPreview) };
});

vi.mock('@/components/markdown/PlaintextEditor', async () => {
  const React = await import('react');
  return {
    PlaintextEditor: React.forwardRef(function MockPlaintextEditor(
      props: { initialValue: string; readOnly?: boolean; onChange?: (value: string) => void },
      ref: React.ForwardedRef<unknown>,
    ) {
      React.useImperativeHandle(ref, () => ({
        getValue: () => props.initialValue,
        setValue: () => undefined,
        getSelectionText: () => null,
        getSelectionLineRange: () => null,
        insertMarkdownTableAt: () => undefined,
        search: {
          findAll: () => 0,
          setActive: () => undefined,
          clear: () => undefined,
          indexOfLine: () => 0,
        },
      }));
      return <textarea
        data-testid="mock-plaintext-editor"
        defaultValue={props.initialValue}
        readOnly={props.readOnly}
        onChange={(event) => props.onChange?.(event.currentTarget.value)}
      />;
    }),
  };
});

describe('spreadsheetExt & csvParser', () => {
  it('classifies spreadsheet extensions case-insensitively', () => {
    expect(isXlsxPath('/a/report.XLSX')).toBe(true);
    expect(isXlsxPath('/a/legacy.xls')).toBe(false);
    expect(isCsvPath('/a/data.csv')).toBe(true);
    expect(isCsvPath('/a/data.TSV')).toBe(true);
    expect(isCsvPath('/a/readme.txt')).toBe(false);
    expect(delimiterForSpreadsheetPath('a.tsv')).toBe('\t');
    expect(delimiterForSpreadsheetPath('a.csv')).toBe(',');
  });

  it('parses RFC 4180 CSV with BOM, quoted commas, escaped quotes, and embedded newlines', () => {
    const csv = '\uFEFF地点,数量,备注\r\n"上海,浦东",2,"含""引号""\n第二行"\r\n北京,5,正常\r\n';
    const parsed = parseDelimitedPreview(csv);
    expect(parsed.totalRows).toBe(3);
    expect(parsed.totalColumns).toBe(3);
    expect(parsed.truncatedRows).toBe(false);
    expect(parsed.truncatedColumns).toBe(false);
    expect(parsed.rows).toEqual([
      ['地点', '数量', '备注'],
      ['上海,浦东', '2', '含"引号"\n第二行'],
      ['北京', '5', '正常'],
    ]);
  });

  it('clips long fields without losing following cells or counting quoted newlines as rows', () => {
    const text = 'x'.repeat(5000);
    const data = parseDelimitedPreview(`Name,Notes,Count\nReport,"${text}\nContinued",2\nNext,OK,1`);
    expect(data.rows[1]?.[1]).toBe(`${'x'.repeat(4095)}…`);
    expect(data.rows[1]?.[2]).toBe('2');
    expect(data.rows[2]).toEqual(['Next', 'OK', '1']);
    expect(data.totalRows).toBe(3);
  });

  it('uses a leading CSV separator directive without counting it against preview limits', () => {
    const data = parseDelimitedPreview('\uFEFFSEP=;\r\n地点;数量\r\n"上海;浦东";2\r\n北京;5', { maxRows: 2 });
    expect(data.rows).toEqual([['地点', '数量'], ['上海;浦东', '2']]);
    expect(data.totalRows).toBe(3);
    expect(data.totalColumns).toBe(2);
    expect(data.truncatedRows).toBe(true);
    expect(parseDelimitedPreview('sep=|\na|b').rows).toEqual([['a', 'b']]);
    expect(parseDelimitedPreview('sep=\t\ra\tb').rows).toEqual([['a', 'b']]);
    expect(parseDelimitedPreview('sep=,\na,b').rows).toEqual([['a', 'b']]);
  });

  it('keeps ordinary CSV data and explicit TSV delimiters intact', () => {
    expect(parseDelimitedPreview('sep=;\na\tb', { delimiter: '\t' }).rows).toEqual([['sep=;'], ['a', 'b']]);
    expect(parseDelimitedPreview('sep=;,\nsep=;\na,b').rows).toEqual([['sep=;', ''], ['sep=;'], ['a', 'b']]);
    expect(parseDelimitedPreview('"sep=;"\na,b').rows).toEqual([['sep=;'], ['a', 'b']]);
    expect(parseDelimitedPreview('sep=;\r\n').rows).toEqual([['sep=;']]);
    expect(parseDelimitedPreview('sep=;\r\n\r\n').rows).toEqual([['sep=;'], ['']]);
    expect(parseDelimitedPreview('sep=;\n\na;b').rows).toEqual([[''], ['a', 'b']]);
  });

  it('stops retaining rows when their preview text reaches the cumulative budget', () => {
    const field = 'x'.repeat(4096);
    const csv = Array.from({ length: 130 }, () => field).join('\n');
    const data = parseDelimitedPreview(csv);
    expect(data.rows).toHaveLength(128);
    expect(data.totalRows).toBe(130);
    expect(data.truncatedRows).toBe(true);
  });

  it('enforces row and column bounds while reporting full dimensions', () => {
    const csv = 'a,b,c\n1,2,3\n4,5,6\n7,8,9\n';
    const parsed = parseDelimitedPreview(csv, { maxRows: 2, maxColumns: 2 });
    expect(parsed.rows).toEqual([
      ['a', 'b'],
      ['1', '2'],
    ]);
    expect(parsed.totalRows).toBe(4);
    expect(parsed.totalColumns).toBe(3);
    expect(parsed.truncatedRows).toBe(true);
    expect(parsed.truncatedColumns).toBe(true);
  });
});

describe('FileBodyView spreadsheet integration', () => {
  const origElectronApi = (window as unknown as { electronAPI?: unknown }).electronAPI;
  const writeFileMock = vi.fn();
  const readSpreadsheetPreviewMock = vi.fn();

  beforeEach(() => {
    vi.mocked(parseDelimitedPreview).mockClear();
    writeFileMock.mockReset();
    readSpreadsheetPreviewMock.mockReset();
    (window as unknown as { electronAPI: unknown }).electronAPI = {
      platform: 'darwin',
      readSpreadsheetPreview: readSpreadsheetPreviewMock,
      fileBrowser: {
        writeFile: writeFileMock,
      },
      appShortcuts: {
        getState: () => ({ platform: 'darwin', overrides: {}, globalFailures: [] }),
        onChanged: () => () => undefined,
      },
    };
  });

  afterEach(() => {
    cleanup();
    (window as unknown as { electronAPI?: unknown }).electronAPI = origElectronApi;
  });

  it('renders CSV as a table by default and toggles to source without mutating disk', () => {
    const csvText = '地点,数量\n"上海,浦东",2\n';
    render(
      <FileBodyView
        workdir="/workspace"
        relPath="sales.csv"
        content={{
          kind: 'text',
          relPath: 'sales.csv',
          content: csvText,
          size: csvText.length,
          mtimeMs: 1000,
          truncated: false,
        }}
      />,
    );

    expect(screen.getByRole('table')).toBeTruthy();
    expect(screen.getByText('地点')).toBeTruthy();
    expect(screen.getByText('上海,浦东')).toBeTruthy();
    expect(screen.getByText('2 行 · 2 列')).toBeTruthy();

    fireEvent.click(screen.getByRole('radio', { name: '原文' }));
    expect(screen.queryByRole('table')).toBeNull();
    expect((screen.getByTestId('mock-plaintext-editor') as HTMLTextAreaElement).value).toContain('"上海,浦东",2');

    vi.mocked(parseDelimitedPreview).mockClear();
    fireEvent.change(screen.getByTestId('mock-plaintext-editor'), { target: { value: '地点,数量\n成都,3' } });
    expect(parseDelimitedPreview).not.toHaveBeenCalled();
    fireEvent.click(screen.getByRole('radio', { name: '表格' }));
    expect(screen.getByRole('cell', { name: '成都' })).toBeTruthy();
    expect(writeFileMock).not.toHaveBeenCalled();
  });

  it('keeps the separator directive in the editable source only', () => {
    const content = 'sep=;\n地点;数量\n"上海;浦东";2\n';
    render(
      <FileBodyView workdir="/workspace" relPath="sales.csv" content={{
        kind: 'text', relPath: 'sales.csv', content, size: content.length, mtimeMs: 1, truncated: false,
      }} />,
    );
    expect(screen.getByRole('cell', { name: '上海;浦东' })).toBeTruthy();
    expect(screen.getByText('2 行 · 2 列')).toBeTruthy();
    fireEvent.click(screen.getByRole('radio', { name: '原文' }));
    expect((screen.getByTestId('mock-plaintext-editor') as HTMLTextAreaElement).value).toBe(content);
    expect(writeFileMock).not.toHaveBeenCalled();
  });

  it('keeps the CSV preview mounted and defers hidden text changes', () => {
    const view = (visible: boolean, text: string) => (
      <FileBodyView
        workdir="/workspace"
        relPath="report.csv"
        visible={visible}
        content={{
          kind: 'text', relPath: 'report.csv', content: text,
          size: text.length, mtimeMs: 0, truncated: false,
        }}
      />
    );
    const { rerender } = render(view(true, 'Name\nInitial'));
    const scroller = screen.getByRole('table').parentElement;
    vi.mocked(parseDelimitedPreview).mockClear();
    rerender(view(false, 'Name\nUpdated'));
    expect(screen.getByRole('table').parentElement).toBe(scroller);
    expect(parseDelimitedPreview).not.toHaveBeenCalled();
    rerender(view(true, 'Name\nUpdated'));
    expect(screen.getByRole('table').parentElement).toBe(scroller);
    expect(screen.getByRole('cell', { name: 'Updated' })).toBeTruthy();
  });

  it.each(['succeeds', 'fails'])('loads only the latest pending sheet when a superseded read %s', async (outcome) => {
    const data = (sheetIndex: number) => ({
      sheetNames: ['一月', '二月', '三月', '四月'],
      sheetIndex,
      sheetName: String(sheetIndex),
      rows: [[`结果 ${sheetIndex}`]],
      totalRows: 1,
      totalColumns: 1,
      truncatedRows: false,
      truncatedColumns: false,
    });
    let finishSecondSheet!: () => void;
    readSpreadsheetPreviewMock.mockImplementation(({ sheetIndex = 0 }: { sheetIndex?: number }) =>
      sheetIndex === 1
        ? new Promise<ReturnType<typeof data>>((resolve, reject) => {
            finishSecondSheet = () => {
              if (outcome === 'succeeds') resolve(data(1));
              else reject(new Error('superseded read failed'));
            };
          })
        : Promise.resolve(data(sheetIndex)),
    );
    render(<FileBodyView
      workdir="/workspace"
      relPath="sample.xlsx"
      content={{
        kind: 'binary',
        stat: { relPath: 'sample.xlsx', type: 'file', size: 7200, mtimeMs: 1000 },
      }}
    />);
    await screen.findByRole('cell', { name: '结果 0' });

    for (const name of ['二月', '三月', '四月']) {
      fireEvent.click(screen.getByRole('tab', { name }));
    }
    expect(readSpreadsheetPreviewMock.mock.calls.map(([request]) => request.sheetIndex)).toEqual([0, 1]);
    await act(async () => finishSecondSheet());
    expect(await screen.findByRole('cell', { name: '结果 3' })).toBeTruthy();
    expect(readSpreadsheetPreviewMock.mock.calls.map(([request]) => request.sheetIndex)).toEqual([0, 1, 3]);
  });

  it('pauses worksheet reads while the sidebar tab is hidden', async () => {
    const data = (sheetIndex: number) => ({
      sheetNames: ['一月', '二月', '三月'],
      sheetIndex,
      sheetName: String(sheetIndex),
      rows: [[`内容 ${sheetIndex}`]],
      totalRows: 1,
      totalColumns: 1,
      truncatedRows: false,
      truncatedColumns: false,
    });
    let finishSecond!: () => void;
    readSpreadsheetPreviewMock.mockImplementation(({ sheetIndex = 0 }: { sheetIndex?: number }) =>
      sheetIndex === 1
        ? new Promise<ReturnType<typeof data>>((resolve) => {
            finishSecond = () => resolve(data(1));
          })
        : Promise.resolve(data(sheetIndex)),
    );
    const view = (visible: boolean) => (
      <FileBodyView
        workdir="/workspace"
        relPath="sample.xlsx"
        visible={visible}
        content={{
          kind: 'binary',
          stat: { relPath: 'sample.xlsx', type: 'file', size: 7200, mtimeMs: 1000 },
        }}
      />
    );
    const { rerender } = render(view(false));
    const initialCalls = readSpreadsheetPreviewMock.mock.calls.length;
    rerender(view(true));
    await screen.findByRole('cell', { name: '内容 0' });
    fireEvent.click(screen.getByRole('tab', { name: '二月' }));
    fireEvent.click(screen.getByRole('tab', { name: '三月' }));
    rerender(view(false));
    await act(async () => finishSecond());
    expect(readSpreadsheetPreviewMock.mock.calls.map(([request]) => request.sheetIndex)).toEqual([0, 1]);
    expect(initialCalls).toBe(0);
    rerender(view(true));
    expect(await screen.findByRole('cell', { name: '内容 2' })).toBeTruthy();
    expect(readSpreadsheetPreviewMock.mock.calls.map(([request]) => request.sheetIndex)).toEqual([0, 1, 2]);
  });

  it('renders XLSX preview, switches worksheets with cache reuse, and falls back on error', async () => {
    let finishThirdSheet!: (data: unknown) => void;
    const pendingThirdSheet = new Promise((resolve) => { finishThirdSheet = resolve; });
    readSpreadsheetPreviewMock.mockImplementation(async ({ sheetIndex = 0 }: { sheetIndex?: number }) => {
      if (sheetIndex === 2) return pendingThirdSheet;
      if (sheetIndex === 0) {
        return {
          sheetNames: ['一月', '二月', '三月', '四月'],
          sheetIndex: 0,
          sheetName: '一月',
          rows: [
            ['一月', '金额'],
            ['华东', '48000'],
          ],
          totalRows: 2,
          totalColumns: 2,
          truncatedRows: false,
          truncatedColumns: false,
        };
      }
      return {
        sheetNames: ['一月', '二月', '三月', '四月'],
        sheetIndex: 1,
        sheetName: '二月',
        rows: [
          ['二月', '库存'],
          ['键盘', '45'],
        ],
        totalRows: 2,
        totalColumns: 2,
        truncatedRows: false,
        truncatedColumns: false,
      };
    });

    const { rerender } = render(
      <FileBodyView
        workdir="/workspace"
        relPath="sample.xlsx"
        content={{
          kind: 'binary',
          stat: { relPath: 'sample.xlsx', type: 'file', size: 7200, mtimeMs: 1000 },
        }}
      />,
    );

    await waitFor(() => {
      expect(screen.getByRole('cell', { name: '华东' })).toBeTruthy();
    });
    expect(screen.getByRole('tab', { name: '一月' }).getAttribute('aria-selected')).toBe('true');

    fireEvent.click(screen.getByRole('tab', { name: '二月' }));
    await waitFor(() => {
      expect(screen.getByRole('cell', { name: '键盘' })).toBeTruthy();
    });
    expect(screen.getByRole('tab', { name: '二月' }).getAttribute('aria-selected')).toBe('true');
    expect(readSpreadsheetPreviewMock).toHaveBeenCalledTimes(2);

    fireEvent.click(screen.getByRole('tab', { name: '三月' }));
    fireEvent.click(screen.getByRole('tab', { name: '四月' }));
    fireEvent.click(screen.getByRole('tab', { name: '一月' }));
    await waitFor(() => {
      expect(screen.getByRole('cell', { name: '华东' })).toBeTruthy();
    });
    expect(readSpreadsheetPreviewMock).toHaveBeenCalledTimes(3);

    await act(async () => {
      finishThirdSheet({
        sheetNames: ['一月', '二月', '三月', '四月'],
        sheetIndex: 2,
        sheetName: '三月',
        rows: [['三月数据']],
        totalRows: 1,
        totalColumns: 1,
        truncatedRows: false,
        truncatedColumns: false,
      });
    });
    expect(screen.getByRole('cell', { name: '华东' })).toBeTruthy();
    expect(readSpreadsheetPreviewMock).toHaveBeenCalledTimes(3);

    readSpreadsheetPreviewMock.mockRejectedValueOnce(new Error('[INVALID_PARAMS] invalid archive'));
    rerender(
      <FileBodyView
        workdir="/workspace"
        relPath="broken.xlsx"
        content={{
          kind: 'binary',
          stat: { relPath: 'broken.xlsx', type: 'file', size: 120, mtimeMs: 2000 },
        }}
      />,
    );
    await waitFor(() => {
      expect(screen.getByText('此文件类型不支持在应用内预览')).toBeTruthy();
    });
  });
});
