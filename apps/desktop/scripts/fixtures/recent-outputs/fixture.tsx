import { ctx, forbid, mountPage, subscription } from '../../ui-page/harness';
import { RecentOutputsPage } from '../../../src/renderer/features/recent-outputs';
import type {
  RecentOutputItem,
  RecentOutputsPage as OutputsPage,
  RecentOutputsPageOptions,
} from '../../../src/shared/recentOutputs';

const DAY = 86_400_000;
const today = new Date();
today.setHours(10, 24, 0, 0);

const chinese = ctx.locale === 'zh-CN';
const rows: [string, string, number, Partial<RecentOutputItem>?][] = chinese
  ? [
      ['秋季活动预算.xlsx', '整理社区花园秋季活动预算', 0],
      ['活动海报-竖版.png', '设计花园开放日海报', 0.05],
      ['开放日流程.docx', '设计花园开放日海报', 0.1],
      ['志愿者排班.csv', '安排十月志愿者', 1.02],
      ['花园导览.html', '做一页花园导览网页，要能在手机上看，还要包含每个种植区的负责人和联系方式', 1.1, { missing: true }],
      ['上半年收支汇总与种植区改造方案对比（第三版，含附录和图表）.pdf', '汇总上半年收支', 8],
      ['种子采购清单.xlsx', '比较三家种子供应商', 9.1],
    ]
  : [
      ['autumn-budget.xlsx', 'Plan the community garden budget', 0],
      ['open-day-poster.png', 'Design the open day poster', 0.05],
      ['open-day-schedule.docx', 'Design the open day poster', 0.1],
      ['volunteers.csv', 'Arrange volunteers for October', 1.02],
      ['garden-guide.html', 'Build a garden guide page that works on phones and lists who looks after each bed', 1.1, { missing: true }],
      ['half-year-summary-and-bed-renovation-comparison-third-draft-with-appendix.pdf', 'Summarize the first half of the year', 8],
      ['seed-orders.xlsx', 'Compare three seed suppliers', 9.1],
    ];

const items: RecentOutputItem[] = rows.map(([name, sessionTitle, daysAgo, fields], index) => ({
  key: `/fixture/garden/${name}`,
  path: `/fixture/garden/${name}`,
  name,
  createdAt: today.getTime() - daysAgo * DAY,
  missing: false,
  delivered: false,
  sessionId: `fixture-${index}`,
  sessionTitle,
  anchor: null,
  ...fields,
}));

async function recentOutputs(options: RecentOutputsPageOptions = {}): Promise<OutputsPage> {
  if (ctx.case === 'failed') throw new Error('fixture failure');
  if (ctx.case === 'empty') return { items: [], supersededKeys: [], nextCursor: null };
  if (ctx.case === 'looking-back' && options.before) return new Promise(() => {});
  const query = options.query?.toLowerCase();
  return {
    items: items.filter((item) => !query || item.name.toLowerCase().includes(query)),
    supersededKeys: [],
    nextCursor: ctx.case === 'looking-back' ? { createdAt: 1, id: 'fixture' } : null,
  };
}

mountPage({
  route: '/outputs',
  host: {
    localDb: { messages: { recentOutputs } },
    openPath: async (filePath: string) => {
      document.body.dataset.openedPath = filePath;
      return { success: true };
    },
    showItemInFolder: forbid('showItemInFolder'),
    copyMediaToClipboard: forbid('copyMediaToClipboard'),
    ghosts: {
      listSync: () => ({ ghosts: [] }),
      onChanged: subscription('installedGhosts'),
    },
  },
  render: () => (
    <div className="h-screen w-screen">
      <RecentOutputsPage />
    </div>
  ),
});
