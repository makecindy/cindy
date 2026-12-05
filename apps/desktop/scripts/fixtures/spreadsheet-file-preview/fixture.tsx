import { FileBodyView } from '../../../src/renderer/features/cc-agent/workdir-browse/FileBodyView';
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

mountPage({
  host: (ctx) => ({
    appShortcuts: {
      getState: () => ({ platform: ctx.platform, overrides: {}, globalFailures: [] }),
      onChanged: subscription('shortcuts'),
    },
    readSpreadsheetPreview: async ({ sheetIndex = 0 }: { sheetIndex?: number }) =>
      xlsxSheets[sheetIndex] ?? xlsxSheets[0],
  }),
  render: (ctx) =>
    ctx.case === 'xlsx' ? (
      <main className="flex h-screen flex-col">
        <FileBodyView
          workdir="/fixture"
          relPath="sample.xlsx"
          allowEdit={false}
          content={{
            kind: 'binary',
            stat: { relPath: 'sample.xlsx', type: 'file', size: 7342, mtimeMs: 1700000000000 },
          }}
        />
      </main>
    ) : (
      <main className="flex h-screen flex-col">
        <FileBodyView
          workdir="/fixture"
          relPath="sample.csv"
          allowEdit={false}
          content={{
            kind: 'text',
            relPath: 'sample.csv',
            content: ctx.case === 'multiline' ? multilineCsv : csvContent,
            size: ctx.case === 'multiline' ? multilineCsv.length : csvContent.length,
            mtimeMs: 1700000000000,
            truncated: false,
          }}
        />
      </main>
    ),
});
