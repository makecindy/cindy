import i18next from 'i18next';
import { Alert } from 'react-native';
import { expect, it, vi } from 'vitest';
import session from '../i18n/locales/zh-CN/session.json';
import message from '../i18n/locales/zh-CN/message.json';
import { showForkConfirmation } from '../session/showForkConfirmation';

vi.mock('react-native', () => ({ Alert: { alert: vi.fn() } }));

it.each([
  { names: [], choice: undefined },
  { names: ['审阅员', 'AccessibilityReview'.repeat(6), '设计师'], choice: 'handoff' },
])('uses one native team confirmation and preserves the complete member names', async ({ names, choice }) => {
  const strings = i18next.createInstance();
  await strings.init({ lng: 'zh-CN', resources: { 'zh-CN': { translation: { session, message } } } });
  const alert = vi.spyOn(Alert, 'alert').mockImplementation(() => {});
  const onSelect = vi.fn();
  try {
    showForkConfirmation({
      t: strings.t, title: '打开新任务', ordinaryDescription: '', isLead: true,
      capabilities: { forkTeamContext: true, handoffMembers: names }, onSelect,
    });
    expect(alert).toHaveBeenCalledTimes(1);
    const [, description, buttons] = alert.mock.calls[0]!;
    expect(buttons?.map(button => button.text)).toEqual(['取消', '创建普通对话', '携带团队与上下文']);
    expect(buttons?.[0]?.style).toBe('cancel');
    expect(description).toBe(names.length
      ? session.screen.forkTeamDescription + '\n\n下次发言将带入可读历史的成员：' + names.join('、') + '。'
      : session.screen.forkTeamDescription);
    for (const name of names) expect(description).toContain(name);
    buttons?.[2]?.onPress?.();
    buttons?.[1]?.onPress?.();
    expect(onSelect).toHaveBeenCalledExactlyOnceWith(choice ?? true);
  } finally {
    alert.mockRestore();
  }
});
