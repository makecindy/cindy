import { mountPage } from '../../ui-page/harness';
import { RichAnswer } from '../../../src/renderer/components/chat/RichAnswer';

const source = JSON.stringify({
  seq: 1, version: 1, op: 'create', id: 'quote-qa', kind: 'evidence',
  props: {
    label: '验收步骤', filterLabel: '只看失败', detailLabel: '证据对照',
    expectedLabel: '预期', actualLabel: '实际', emptyLabel: '没有匹配的记录',
    items: [
      { id: 'pass', label: '标准报价 · 添加库存商品', status: 'passed', statusLabel: '通过',
        expected: '选中的库存商品出现在报价明细。', actual: '库存商品已加入报价。' },
      { id: 'catalog', label: '供应库 · 搜索已有商品', status: 'failed', statusLabel: '失败',
        expected: '搜索应该返回目录中已有的对应商品。', actual: '目录里有商品，查询却返回无匹配。' },
    ],
  },
});

void mountPage({
  route: '/cc-agent/preview',
  cases: ['default'],
  render: () => (
    <main className="mx-auto flex min-h-screen max-w-3xl flex-col gap-4 px-5 py-6">
      <h1 className="text-18 font-semibold">报价系统 · 验收证据</h1>
      <RichAnswer complete source={source} stateKey="quote-qa" renderMarkdown={text => text} />
    </main>
  ),
});
