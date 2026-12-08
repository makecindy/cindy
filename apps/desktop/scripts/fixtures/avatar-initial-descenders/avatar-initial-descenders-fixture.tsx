/**
 * 群成员首字母头像回归：所有 BotAvatar 尺寸 × 带下伸部的首字母（J/G/Y/P/Q）
 * 与无下伸部对照（A/M/W），以及成员把头像设成单个小写字母的字形路径；
 * 另外按真实群聊表面（侧栏聚拢、设置页 hero、话题预览、成员列表、点名菜单）
 * 渲染 5 人聚拢头像，覆盖默认字号与放大的界面字号（--text-N 随 uiSize 缩放而
 * 圆形容器固定，是「首字母 j 被截断」的触发条件）。check 对每个单元格做像素级
 * 测量，断言字形不被圆形容器的 overflow-hidden 裁掉下伸部。
 */
import { useEffect } from 'react';
import { mountPage } from '../../ui-page/harness';
import { BotAvatar } from '../../../src/renderer/features/bots/BotAvatar';
import { BotGroupSidebarAvatar, BotGroupAvatarStack } from '../../../src/renderer/features/bots/BotGroupAvatars';
import { applyFontSettings } from '../../../src/renderer/hooks/useFontSettings';

const SIZES = ['xs', 'sm', 'md', 'row', 'strip', 'lg', 'xl'];
/** 首字母带下伸部的成员名（首字母大写渲染）与对照名。 */
const NAMES = ['June', 'Gary', 'Yara', 'Peter', 'Quinn', 'Alice', 'Mia', 'Ivan'];
/** 头像字段直接是单个小写字形的路径。 */
const GLYPHS = ['j', 'g', 'y', 'p', 'q', 'a', 'm'];

/** 真实群「Cindy反馈交流」成员 join（小写名）：首字母带下伸部。 */
const MEMBER_JOIN = { botId: 'join', name: 'join', avatar: null, avatarColor: 'teal' };
const FIVE_MEMBERS = [
  MEMBER_JOIN,
  { botId: 'a', name: 'Cindy', avatar: null, avatarColor: 'violet' },
  { botId: 'b', name: 'Nova', avatar: null, avatarColor: 'blue' },
  { botId: 'c', name: 'Chris', avatar: null, avatarColor: 'amber' },
  { botId: 'd', name: '林青', avatar: null, avatarColor: 'green' },
];
/** join 的头像字段就是单个小写字母 j 的字形路径（与首字母回退同框对照）。 */
const FIVE_GLYPH_MEMBERS = [
  { ...MEMBER_JOIN, avatar: 'j' },
  ...FIVE_MEMBERS.slice(1),
];

function Cell({ testId, children }: { testId: string; children: React.ReactNode }) {
  return (
    <div data-testid={testId} style={{ display: 'flex', flexDirection: 'column', alignItems: 'center', gap: 8 }}>
      {children}
      <span style={{ fontSize: 11, color: '#888' }}>{testId.replace(/^cell-/, '')}</span>
    </div>
  );
}

function Grid() {
  const data = (window as unknown as { __uiPage: { ctx: { data?: { uiSize?: number; tallFont?: boolean } } } }).__uiPage.ctx.data;
  const uiSize = data?.uiSize;
  useEffect(() => {
    if (typeof uiSize === 'number') {
      // FontSettingsProvider 的 effect 在子组件之后执行，会把初始字号写回；
      // 推迟到下一个宏任务再应用，模拟用户在设置里放大界面字号后的真实状态。
      const timer = setTimeout(() => applyFontSettings({ uiFamily: '', codeFamily: '', uiSize, codeSize: 14 }), 0);
      return () => clearTimeout(timer);
    }
  }, [uiSize]);
  return (
    <div style={{ padding: 32, background: 'var(--bg-content-area)',
      ...(data?.tallFont ? { fontFamily: "'Hiragino Sans', 'PingFang SC', sans-serif" } : {}) }}>
      <div style={{ display: 'grid', gridTemplateColumns: 'repeat(8, 72px)', gap: 24 }}>
        {SIZES.flatMap((size) =>
          NAMES.map((name) => (
            <Cell key={size + '-' + name} testId={'cell-' + size + '-' + name.toLowerCase()}>
              <BotAvatar bot={{ name, avatar: null, avatarColor: 'teal' }} size={size} />
            </Cell>
          )),
        )}
      </div>
      <div style={{ height: 24 }} />
      <div style={{ display: 'grid', gridTemplateColumns: 'repeat(7, 72px)', gap: 24 }}>
        {GLYPHS.map((glyph) => (
          <Cell key={'glyph-' + glyph} testId={'cell-glyph-' + glyph}>
            <BotAvatar bot={{ name: 'Fixture', avatar: glyph, avatarColor: 'teal' }} size="sm" />
          </Cell>
        ))}
      </div>
      <div style={{ height: 24 }} />
      <div style={{ display: 'grid', gridTemplateColumns: 'repeat(8, 72px)', gap: 24, alignItems: 'start' }}>
        <Cell testId="cell-cluster-glyph">
          <BotGroupSidebarAvatar members={FIVE_GLYPH_MEMBERS} compact />
        </Cell>
        <Cell testId="cell-cluster-compact">
          <BotGroupSidebarAvatar members={FIVE_MEMBERS} compact />
        </Cell>
        <Cell testId="cell-cluster-row">
          <BotGroupSidebarAvatar members={FIVE_MEMBERS} />
        </Cell>
        <Cell testId="cell-stack-header">
          <BotGroupAvatarStack members={FIVE_MEMBERS.slice(0, 3)} size="xs" />
        </Cell>
        <Cell testId="cell-thread-18">
          <BotAvatar bot={MEMBER_JOIN} size="xs" className="h-[18px] w-[18px] text-11" />
        </Cell>
        <Cell testId="cell-members-32">
          <BotAvatar bot={MEMBER_JOIN} size="sm" className="h-8 w-8" />
        </Cell>
        <Cell testId="cell-mention-24">
          <BotAvatar bot={MEMBER_JOIN} size="xs" className="h-6 w-6 text-12" />
        </Cell>
        <Cell testId="cell-header-sm">
          <BotAvatar bot={MEMBER_JOIN} size="sm" />
        </Cell>
      </div>
    </div>
  );
}

void mountPage({
  render: () => <Grid />,
});
