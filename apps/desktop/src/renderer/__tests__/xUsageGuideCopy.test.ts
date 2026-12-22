import { describe, expect, it } from 'vitest';

import en from '../i18n/locales/en/common.json';
import ja from '../i18n/locales/ja/common.json';
import ko from '../i18n/locales/ko/common.json';
import zhCN from '../i18n/locales/zh-CN/common.json';
import zhTW from '../i18n/locales/zh-TW/common.json';

const BOT_HANDLE = '@askmycindy';

type GuideCopy = {
  usageLabel: string;
  usageBody: string;
  usageBodyOnDevice: string;
  riskLabel: string;
  riskPublicBody: string;
  riskWorkdirBody: string;
  withdrawLabel: string;
  withdrawBody: string;
  ackTitle: string;
  ackConfirm: string;
};

const LOCALES: Record<string, GuideCopy> = {
  'zh-CN': (zhCN as never as { settings: { remoteControl: { hook: { x: { guide: GuideCopy } } } } })
    .settings.remoteControl.hook.x.guide,
  'zh-TW': (zhTW as never as { settings: { remoteControl: { hook: { x: { guide: GuideCopy } } } } })
    .settings.remoteControl.hook.x.guide,
  en: (en as never as { settings: { remoteControl: { hook: { x: { guide: GuideCopy } } } } })
    .settings.remoteControl.hook.x.guide,
  ja: (ja as never as { settings: { remoteControl: { hook: { x: { guide: GuideCopy } } } } })
    .settings.remoteControl.hook.x.guide,
  ko: (ko as never as { settings: { remoteControl: { hook: { x: { guide: GuideCopy } } } } })
    .settings.remoteControl.hook.x.guide,
};

describe('X 用法与风险告知的多语言文案', () => {
  it('所有 locale 都齐全, 没有空串', () => {
    for (const [loc, guide] of Object.entries(LOCALES)) {
      for (const [key, value] of Object.entries(guide)) {
        expect(typeof value, `${loc}.${key}`).toBe('string');
        expect(value.trim().length, `${loc}.${key} 不能为空`).toBeGreaterThan(0);
      }
    }
  });

  it('每份 locale 的用法说明都写出 bot handle: 漏一份就让那个语言的用户 @ 错账号', () => {
    for (const [loc, guide] of Object.entries(LOCALES)) {
      expect(guide.usageBody, `${loc}.usageBody 必须含 ${BOT_HANDLE}`).toContain(BOT_HANDLE);
      expect(guide.usageBodyOnDevice, `${loc}.usageBodyOnDevice 必须含 ${BOT_HANDLE}`).toContain(
        BOT_HANDLE,
      );
    }
  });

  it('撤回说明都写出正文中需要输入的完整 @ 和 /delete 命令', () => {
    for (const [loc, guide] of Object.entries(LOCALES)) {
      expect(guide.withdrawBody, `${loc}.withdrawBody 必须含完整撤回命令`).toContain(
        `${BOT_HANDLE} /delete`,
      );
    }
  });

  it('中文命令词保持服务端接受的原文, 不翻译命令, 对非中文用户不产生噪音', () => {
    expect(LOCALES['zh-CN'].withdrawBody).toContain('/删除');
    expect(LOCALES['zh-TW'].withdrawBody).toContain('/删除');
    expect(LOCALES['zh-TW'].withdrawBody).not.toContain('/刪除');
    for (const loc of ['en', 'ja', 'ko']) {
      expect(LOCALES[loc].withdrawBody, `${loc} 不该提 /删除`).not.toContain('删除');
    }
  });

  it('风险那两条都点明了公开可见与默认项目', () => {
    expect(LOCALES['zh-CN'].riskPublicBody).toContain('公开');
    expect(LOCALES['zh-CN'].riskWorkdirBody).toContain('默认项目');
    for (const [loc, guide] of Object.entries(LOCALES)) {
      expect(guide.riskPublicBody, `${loc} 两条风险不得相同`).not.toBe(guide.riskWorkdirBody);
    }
  });

  it('确认按钮必须点名确认对象, 不能是泛化应答词', () => {
    const BANNED: Record<string, readonly string[]> = {
      'zh-CN': ['我明白', '知道了', '确定', '提交'],
      'zh-TW': ['我明白', '知道了', '確定', '提交'],
      en: ['Got it', 'Got It', 'OK', 'Confirm'],
      ja: ['了解しました', 'OK'],
      ko: ['이해했어요', '확인'],
    };
    const OBJECT: Record<string, string> = {
      'zh-CN': '风险',
      'zh-TW': '風險',
      en: 'Risk',
      ja: 'リスク',
      ko: '위험',
    };
    for (const [loc, guide] of Object.entries(LOCALES)) {
      for (const word of BANNED[loc]) {
        expect(guide.ackConfirm, `${loc}.ackConfirm 不能是泛化应答词「${word}」`).not.toContain(
          word,
        );
      }
      expect(guide.ackConfirm, `${loc}.ackConfirm 必须点名确认对象（${OBJECT[loc]}）`).toContain(
        OBJECT[loc],
      );
    }
  });

  it('工作目录那条不能用方位指代: 同一份文案也渲染在弹窗里, 弹窗里没有目录选择器', () => {
    const BANNED: Record<string, readonly string[]> = {
      'zh-CN': ['下面', '下方', '以下'],
      'zh-TW': ['下面', '下方', '以下'],
      en: ['below'],
      ja: ['下で', '以下'],
      ko: ['아래'],
    };
    for (const [loc, guide] of Object.entries(LOCALES)) {
      for (const word of BANNED[loc]) {
        expect(
          guide.riskWorkdirBody,
          `${loc}.riskWorkdirBody 不能出现方位指代「${word}」—— 弹窗里指不到东西`,
        ).not.toContain(word);
      }
    }
  });

  it('公开风险那条必须给出「适合 / 不适合」的判断, 不能只陈述事实', () => {
    expect(LOCALES['zh-CN'].riskPublicBody).toContain('不适合');
    expect(LOCALES['zh-CN'].riskPublicBody).toContain('隐私');
    for (const [loc, guide] of Object.entries(LOCALES)) {
      expect(
        guide.riskPublicBody.length,
        `${loc}.riskPublicBody 短到不可能同时讲清事实与适用性`,
      ).toBeGreaterThan(40);
    }
  });
});
