import { useEffect } from 'react';
import { mountPage } from '../../ui-page/harness';
import { BotAvatar } from '../../../src/renderer/features/bots/BotAvatar';
import { BotGroupSidebarAvatar, BotGroupAvatarStack } from '../../../src/renderer/features/bots/BotGroupAvatars';
import { applyFontSettings } from '../../../src/renderer/hooks/useFontSettings';

const SIZES = ['xs', 'sm', 'md', 'row', 'strip', 'lg', 'xl'];
const NAMES = ['June', 'Gary', 'Yara', 'Peter', 'Quinn', 'Alice', 'Mia', 'Ivan'];
const GLYPHS = ['j', 'g', 'y', 'p', 'q', 'a', 'm'];

const MEMBER_JOIN = { botId: 'join', name: 'join', avatar: null, avatarColor: 'teal' };
const MEMBER_LIN = { botId: 'd', name: '林青', avatar: null, avatarColor: 'green' };
const FIVE_MEMBERS = [
  MEMBER_JOIN,
  { botId: 'a', name: 'Cindy', avatar: null, avatarColor: 'violet' },
  { botId: 'b', name: 'Nova', avatar: null, avatarColor: 'blue' },
  { botId: 'c', name: 'Chris', avatar: null, avatarColor: 'amber' },
  MEMBER_LIN,
];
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
        <Cell testId="cell-cluster-cjk">
          <BotGroupSidebarAvatar members={[MEMBER_LIN, ...FIVE_MEMBERS.slice(0, 4)]} compact />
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
