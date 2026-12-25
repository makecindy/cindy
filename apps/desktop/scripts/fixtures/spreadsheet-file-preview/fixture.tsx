import { useState } from 'react';
import { FileBodyView, type FileBodyViewProps } from '../../../src/renderer/features/cc-agent/workdir-browse/FileBodyView';
import { mountPage, subscription } from '../../ui-page/harness';

const csvContent = [
  '地点,数量,销售额,备注',
  '"上海,浦东",2,12800.5,"含逗号,和""引号"""',
  '北京,5,32000,正常记录',
  '"深圳,南山",3,18900.0,"第二行\n换行内容"',
  '杭州,4,21500,重点客户',
].join('\n');

const multilineCsv = [
  '地点,备注',
  ...Array.from({ length: 230 }, (_, i) => `仓库 ${i + 1},"第一行\n第二行\n第三行"`),
].join('\n');

const xlsxSheets = [
  {
    sheetNames: ['一月', '二月', '季度汇总'],
    sheetIndex: 0,
    sheetName: '一月',
    rows: [
      ['一月', '区域', '数量', '金额'],
      ['华东', '上海, 浦东', '12', '48000'],
      ['华北', '北京', '8', '32000'],
      ['合计', '', '20', '80000'],
    ],
    totalRows: 4,
    totalColumns: 4,
    truncatedRows: false,
    truncatedColumns: false,
  },
  {
    sheetNames: ['一月', '二月', '季度汇总'],
    sheetIndex: 1,
    sheetName: '二月',
    rows: [
      ['二月', '产品', '单价', '库存'],
      ['A001', '键盘', '299.5', '45'],
      ['A002', '鼠标', '149', '120'],
    ],
    totalRows: 3,
    totalColumns: 4,
    truncatedRows: false,
    truncatedColumns: false,
  },
  {
    sheetNames: ['一月', '二月', '季度汇总'],
    sheetIndex: 2,
    sheetName: '季度汇总',
    rows: [],
    totalRows: 0,
    totalColumns: 0,
    truncatedRows: false,
    truncatedColumns: false,
  },
];

const longXlsxRows = Array.from({ length: 230 }, (_, i) => [`仓库 ${i + 1}`, '第一行\n第二行\n第三行']);

function PreviewFixture({ scenario }: { scenario: string }) {
  const [visible, setVisible] = useState(true);
  const multiline = scenario === 'multiline' || scenario === 'xlsx-multiline';
  const relPath = scenario.startsWith('xlsx') ? 'sample.xlsx' : 'sample.csv';
  const text = scenario === 'multiline' ? multilineCsv : csvContent;
  const stat = { type: 'file' as const, relPath, size: text.length, mtimeMs: 1700000000000 };
  const content: FileBodyViewProps['content'] =
    scenario === 'cached'
      ? { kind: 'cached', stat, cachePath: '/fixture/cache-copy' }
      : relPath.endsWith('.xlsx')
        ? { kind: 'binary', stat }
        : { kind: 'text', relPath, content: text, size: stat.size, mtimeMs: stat.mtimeMs, truncated: false };
  return (
    <main className="flex h-screen flex-col">
      {multiline ? (
        <button data-ui-page-control onClick={() => setVisible((value) => !value)}>
          Toggle file tab
        </button>
      ) : null}
      <div className={visible ? 'flex min-h-0 flex-1 flex-col' : 'hidden'}>
        <FileBodyView workdir="/fixture" relPath={relPath} visible={visible} allowEdit={false} content={content} />
      </div>
    </main>
  );
}

mountPage({
  host: (ctx) => ({
    appShortcuts: {
      getState: () => ({ platform: ctx.platform, overrides: {}, globalFailures: [] }),
      onChanged: subscription('shortcuts'),
    },
    fileBrowser: {
      readCached: async () => ({ ok: true, kind: 'text', content: csvContent }),
    },
    readSpreadsheetPreview: async ({ sheetIndex = 0 }: { sheetIndex?: number }) =>
      ctx.case === 'xlsx-multiline'
        ? { ...xlsxSheets[0], rows: longXlsxRows, totalRows: longXlsxRows.length, totalColumns: 2 }
        : (xlsxSheets[sheetIndex] ?? xlsxSheets[0]),
  }),
  render: (ctx) => <PreviewFixture scenario={ctx.case} />,
});
