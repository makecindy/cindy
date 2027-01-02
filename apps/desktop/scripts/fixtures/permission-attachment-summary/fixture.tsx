import { useState } from 'react';
import { mountPage } from '../../ui-page/harness';
import { PermissionPrompt } from '../../../src/renderer/components/new-chat/PermissionPrompt';
import type { PendingPermission } from '../../../src/renderer/lib/makerChatStore';

const LONG_FILENAME =
  '2026年第四季度跨平台桌面端确认卡视觉规范与高保真交互组件评审归档综合参考手册_多语言排版与暗色主题适配专项核对清单_合成示例文档_第01卷_完整修订版_用于验证超长文件名中间省略展示效果_仅限界面演示验收参考全套说明汇编_v02.pdf';

const SIX_FILES = [
  { name: '示例页面结构图_01.pdf', size: 1_258_291 },
  { name: '示例组件标注稿_02.pdf', size: 963_072 },
  { name: '示例图标切图清单_03.pdf', size: 634_880 },
  { name: '示例暗色主题对照_04.pdf', size: 1_572_864 },
  { name: '示例交互流程图_05.pdf', size: 901_325 },
  { name: '示例验收对照说明_06.pdf', size: 420_659 },
];

type ScenarioKey = 'main-one' | 'topic-three' | 'external-six' | 'long-name' | 'no-attach';

const SCENARIOS: Record<ScenarioKey, PendingPermission> = {
  'main-one': {
    requestId: 'fixture-attach-main-1',
    toolName: 'mcp__cindy_helper__send_group_message',
    title: '确认任务操作',
    description: '请核对下面的目标、动作和完整内容。允许仅对本次操作生效。',
    input: {
      group_id: 'demo_grp_001',
      text: '已整理好本次示例文档，请大家查收。',
      attachment_refs: ['ref-1'],
    },
    attachmentSummary: {
      groupName: '产品设计与体验示例群',
      isExternal: false,
      files: [{ name: '组件样式走查记录_示例版.pdf', size: 862_822 }],
      totalBytes: 862_822,
    },
  },
  'topic-three': {
    requestId: 'fixture-attach-topic-3',
    toolName: 'mcp__cindy_helper__reply_group_thread',
    title: '确认任务操作',
    description: '请核对下面的目标、动作和完整内容。允许仅对本次操作生效。',
    input: {
      group_id: 'demo_grp_002',
      target_message_id: 'msg-1',
      text: '附上本轮评审的 3 份示例参考文件。',
      attachment_refs: ['ref-1', 'ref-2', 'ref-3'],
    },
    attachmentSummary: {
      groupName: '客户端交互评审示例群',
      isExternal: false,
      threadTitle: '桌面端确认卡信息层级讨论',
      files: [
        { name: '确认卡视觉规格说明_v1.pdf', size: 1_677_722 },
        { name: '键盘快捷键兼容对照表.pdf', size: 524_698 },
        { name: '动效与暗色模式检查清单.pdf', size: 2_202_010 },
      ],
      totalBytes: 4_404_430,
    },
  },
  'external-six': {
    requestId: 'fixture-attach-ext-6',
    toolName: 'mcp__cindy_helper__reply_group_thread',
    title: '确认任务操作',
    description: '请核对下面的目标、动作和完整内容。允许仅对本次操作生效。',
    input: {
      group_id: 'demo_grp_003',
      target_message_id: 'msg-2',
      text: '同步 6 份合成示例走查材料，请确认后发出。',
      attachment_refs: ['r1', 'r2', 'r3', 'r4', 'r5', 'r6'],
    },
    attachmentSummary: {
      groupName: '设计外协联调示例群',
      isExternal: true,
      threadTitle: '秋季版本界面走查同步',
      files: SIX_FILES,
      totalBytes: SIX_FILES.reduce((sum, item) => sum + item.size, 0),
    },
  },
  'long-name': {
    requestId: 'fixture-attach-long-name',
    toolName: 'mcp__cindy_helper__reply_group_thread',
    title: '确认任务操作',
    description: '请核对下面的目标、动作和完整内容。允许仅对本次操作生效。',
    input: {
      group_id: 'demo_grp_004',
      target_message_id: 'msg-3',
      text: '验证 120 字文件名中间省略与悬停看全名。',
      attachment_refs: ['r1', 'r2'],
    },
    attachmentSummary: {
      groupName: '多端体验规范示例群',
      isExternal: false,
      threadTitle: '长文件名省略与悬停提示验证',
      files: [
        { name: LONG_FILENAME, size: 3_984_589 },
        { name: '常规文件名参考_v1.pdf', size: 430_592 },
      ],
      totalBytes: 4_415_181,
    },
  },
  'no-attach': {
    requestId: 'fixture-no-attach-control',
    toolName: 'mcp__cindy_helper__send_group_message',
    title: '确认任务操作',
    description: '请核对下面的目标、动作和完整内容。允许仅对本次操作生效。',
    input: {
      group_id: 'demo_grp_001',
      text: '明早十点同步桌面端界面走查进度。',
    },
  },
};

function SplitPane() {
  const base = SCENARIOS['main-one'];
  const files = [{ name: '季度财务归档核对清单.pdf', size: 5120 }, { name: '短.pdf', size: 5120 }];
  const permission = {
    ...base,
    input: { ...base.input, attachment_refs: ['r1', 'r2'] },
    attachmentSummary: { ...base.attachmentSummary!, files, totalBytes: 10240 },
  };
  return (
    <section data-testid="split-pane" className="w-[280px] bg-[var(--surface)] p-3">
      <PermissionPrompt permission={permission} onRespond={() => {}} />
    </section>
  );
}

function ShortSession() {
  const base = SCENARIOS['external-six'];
  const files = Array.from({ length: 10 }, (_, i) => ({ name: `项目走查记录_${i + 1}.pdf`, size: 5120 }));
  const permission = {
    ...base,
    input: { ...base.input, text: '同步 10 份合成示例走查材料，请确认后发出。', attachment_refs: files.map((_, i) => `r${i + 1}`) },
    attachmentSummary: { ...base.attachmentSummary!, files, totalBytes: 51200 },
  };
  return (
    <section className="relative h-screen overflow-hidden bg-[var(--surface)] text-[var(--text-primary)]">
      <div className="absolute inset-x-5 bottom-0 pb-5" data-chat-composer-stack>
        <PermissionPrompt companion={{ id: 'starlight', name: '星澜' }} permission={permission} onRespond={() => {}} />
      </div>
    </section>
  );
}

function Fixture() {
  const [scenario, setScenario] = useState<ScenarioKey>('external-six');
  return (
    <main className="flex min-h-screen flex-col justify-between gap-4 bg-[var(--surface)] p-5 text-[var(--text-primary)]">
      <div className="flex flex-wrap gap-2" data-testid="fixture-scenario-bar">
        {(['main-one', 'topic-three', 'external-six', 'long-name', 'no-attach'] as const).map((key) => (
          <button
            key={key}
            type="button"
            data-testid={`scenario-${key}`}
            onClick={() => setScenario(key)}
            className="rounded-full border border-[var(--border-default)] bg-[var(--surface-elevated)] px-2.5 py-1 text-12 text-[var(--text-primary)]"
          >
            {key}
          </button>
        ))}
      </div>
      <PermissionPrompt
        companion={{ id: 'starlight', name: '星澜' }}
        permission={SCENARIOS[scenario]}
        onRespond={() => {}}
      />
    </main>
  );
}

void mountPage({
  route: '/chat/fixture-permission-attachment-summary',
  render: (ctx) => ctx.case === 'split' ? <SplitPane /> : ctx.case === 'short' ? <ShortSession /> : <Fixture />,
});
