// @vitest-environment jsdom
import { cleanup, fireEvent, render, screen } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { BotGroupMemberView } from '../../../../shared/botGroupChat';
import { BotGroupInlineFailureNote, BotGroupRuntimeFailureNotice } from '../BotGroupRuntimeFailureNotice';
import de from '../../../i18n/locales/de/common.json';
import en from '../../../i18n/locales/en/common.json';
import es from '../../../i18n/locales/es/common.json';
import fr from '../../../i18n/locales/fr/common.json';
import id from '../../../i18n/locales/id/common.json';
import ja from '../../../i18n/locales/ja/common.json';
import ko from '../../../i18n/locales/ko/common.json';
import ptBR from '../../../i18n/locales/pt-BR/common.json';
import ptPT from '../../../i18n/locales/pt-PT/common.json';
import zhCN from '../../../i18n/locales/zh-CN/common.json';
import zhHansLzh from '../../../i18n/locales/zh-Hans-x-lzh/common.json';
import zhHantLzh from '../../../i18n/locales/zh-Hant-x-lzh/common.json';
import zhTW from '../../../i18n/locales/zh-TW/common.json';

const mocks = vi.hoisted(() => ({ messages: {} as Record<string, unknown> }));

function text(key: string): string {
  const value = key.split('.').reduce<unknown>((node, part) => (node as Record<string, unknown> | undefined)?.[part], mocks.messages);
  if (typeof value !== 'string') throw new Error(`Missing ${key}`);
  return value;
}

vi.mock('react-i18next', () => ({ useTranslation: () => ({
  t: (key: string, params?: { name?: string }) => text(key).replace('{{name}}', params?.name ?? ''),
}) }));

afterEach(cleanup);

const member: BotGroupMemberView = {
  botId: 'b1', name: 'Nova', actorKind: 'bot', isOwned: true, avatar: '', avatarColor: 'gray', status: 'active',
};
const recovery = (target: string) => text(`bots.groupChat.notice.modelUnavailableRecovery.${target}`);

describe.each<[string, Record<string, unknown>]>([
  ['de', de],
  ['en', en],
  ['es', es],
  ['fr', fr],
  ['id', id],
  ['ja', ja],
  ['ko', ko],
  ['pt-BR', ptBR],
  ['pt-PT', ptPT],
  ['zh-CN', zhCN],
  ['zh-Hans-x-lzh', zhHansLzh],
  ['zh-Hant-x-lzh', zhHantLzh],
  ['zh-TW', zhTW],
])('group model recovery in %s', (_locale, messages) => {
  beforeEach(() => { mocks.messages = messages; });

  it.each([true, false])('names the real settings for a buddy when owned is %s', isOwned => {
    const path = ['settings.tabs.providers', 'modelGroups.title', 'modelGroups.buddies.title'].map(text).join(' → ');
    const groupSettings = text('bots.groupChat.server.settings.botControls.runtimeSectionTitle');
    render(<BotGroupRuntimeFailureNotice name={member.name} member={{ ...member, isOwned }} code="MODEL_UNAVAILABLE" />);
    const notice = screen.getByRole('alert').textContent ?? '';
    expect(notice).toContain(path);
    expect(notice).toContain(groupSettings);
    expect(notice.indexOf(groupSettings)).toBeLessThan(notice.indexOf(path));
    expect(recovery('buddy')).not.toMatch(/[;；\n]/);
  });

  it('keeps the inline summary short and leaves other members on their own guidance', () => {
    const failure = { executionId: 'e1', epoch: 1, sourceMessageId: 'm1', botId: 'b1', botName: member.name, code: 'MODEL_UNAVAILABLE' as const, planId: null };
    render(<BotGroupInlineFailureNote members={[member]} failures={[failure]} />);
    const trigger = screen.getByTestId('bot-group-inline-failure');
    expect(trigger.textContent).not.toContain(recovery('buddy'));
    fireEvent.click(trigger);
    expect(screen.getByTestId('bot-group-inline-failure-popover').textContent).toContain(recovery('buddy'));
    cleanup();
    for (const [target, responder] of [['assistant', { ...member, assistant: true }], ['unknown', undefined]] as const) {
      render(<BotGroupRuntimeFailureNotice name="Cindy" member={responder} code="MODEL_UNAVAILABLE" />);
      expect(screen.getByRole('alert').textContent).toContain(recovery(target));
      expect(screen.getByRole('alert').textContent).not.toContain(recovery('buddy'));
      cleanup();
    }
  });
});
