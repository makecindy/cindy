import { mountPage } from '../../ui-page/harness';
import { ContextCapacityRing } from '../../../src/renderer/components/status/ContextCapacityRing';

// 伙伴主聊天底栏只用真实 ContextCapacityRing 渲染: 左侧工作目录、项目上下文、
// 任务费用与插件引擎用量 chip 在伙伴态不显示, 因此这里不复刻它们。
const RING = {
  model: 'deepseek-v4.1-flash',
  providerId: 'open-design-2',
  vendorKey: 'pi' as const,
  sdkContextWindow: 1_000_000,
  showWindowBudget: false,
  visible: true,
  isRunning: false,
} as const;

mountPage({
  cases: ['known', 'unknown'],
  render: (ctx) => {
    const known = ctx.case !== 'unknown';
    return (
      <div className="min-h-[200px] w-[720px] bg-[var(--bg-primary)] p-6 text-[var(--text-primary)]">
        <p className="mb-3 text-12 text-[var(--text-secondary)]">
          伙伴主聊天底栏 · {known ? '已收到有效用量快照' : '尚无可信用量读数'}
        </p>
        <div className="flex items-center justify-end rounded-xl border border-[var(--border-default)] px-3 py-2">
          <ContextCapacityRing
            {...RING}
            contextTokens={known ? 262_000 : 0}
            contextUsageKnown={known}
          />
        </div>
      </div>
    );
  },
});
