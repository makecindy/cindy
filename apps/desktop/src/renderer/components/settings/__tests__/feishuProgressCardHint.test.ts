import { describe, expect, it } from 'vitest';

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
import lzhHans from '../../../i18n/locales/zh-Hans-x-lzh/common.json';
import lzhHant from '../../../i18n/locales/zh-Hant-x-lzh/common.json';
import zhTW from '../../../i18n/locales/zh-TW/common.json';

const CASES = [
  ['de', de, ['meist', 'neue Nachricht', 'Frage', 'Bestätigung', 'ein Teil des Antworttexts']],
  ['en', en, ['usually', 'new message', 'asking a question', 'requesting confirmation', 'some of the reply text']],
  ['es', es, ['suele', 'mensaje nuevo', 'pregunta', 'pedir confirmación', 'parte del texto']],
  ['fr', fr, ['généralement', 'nouveau message', 'question', 'demander une confirmation', 'une partie du texte']],
  ['id', id, ['biasanya', 'pesan baru', 'pertanyaan', 'meminta konfirmasi', 'sebagian teks']],
  ['ja', ja, ['通常', '新しいメッセージ', '質問', '確認の依頼', '一部の文章']],
  ['ko', ko, ['보통', '새 메시지', '질문', '확인을 요청', '텍스트의 일부']],
  ['pt-BR', ptBR, ['geralmente', 'nova mensagem', 'pergunta', 'pedir confirmação', 'parte do texto']],
  ['pt-PT', ptPT, ['Normalmente', 'nova mensagem', 'pergunta', 'pedir confirmação', 'parte do texto']],
  ['zh-CN', zhCN, ['通常', '新消息', '提问', '请求确认', '部分回复文字']],
  ['zh-Hans-x-lzh', lzhHans, ['常', '新讯', '发问', '请确认', '复文之一部']],
  ['zh-Hant-x-lzh', lzhHant, ['常', '新訊', '發問', '請確認', '覆文之一部']],
  ['zh-TW', zhTW, ['通常', '新訊息', '提問', '要求確認', '部分回覆文字']],
] as const;

describe('Feishu progress card setting hint', () => {
  it.each(CASES)('%s says replies usually wait and part of the text may be sent before input', (_locale, messages, facts) => {
    const hint = messages.bots.channels.feishuReply.progressCardHint;
    for (const fact of facts) expect(hint).toContain(fact);
  });
});
