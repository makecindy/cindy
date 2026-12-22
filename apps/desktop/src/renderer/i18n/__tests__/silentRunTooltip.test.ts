import { describe, expect, it } from 'vitest';

import de from '../locales/de/common.json';
import en from '../locales/en/common.json';
import es from '../locales/es/common.json';
import fr from '../locales/fr/common.json';
import id from '../locales/id/common.json';
import ja from '../locales/ja/common.json';
import ko from '../locales/ko/common.json';
import ptBR from '../locales/pt-BR/common.json';
import ptPT from '../locales/pt-PT/common.json';
import zhCN from '../locales/zh-CN/common.json';
import zhTW from '../locales/zh-TW/common.json';
import zhHansXlzh from '../locales/zh-Hans-x-lzh/common.json';
import zhHantXlzh from '../locales/zh-Hant-x-lzh/common.json';

const cases = [
  ["de", de, ["weder", "automatisch an Feishu, WeCom oder Gruppen", "kann die KI eine Benachrichtigung anfordern", "Fehler werden weiterhin gemäß den Benachrichtigungseinstellungen gemeldet; derselbe noch nicht behobene Fehler wird möglicherweise nicht erneut gemeldet."]],
  ["en", en, ["don't notify or auto-post to Feishu, WeCom, or groups by default", "AI can request a notification", "Failures still follow your notification settings; the same error may not notify again until it recovers."]],
  ["es", es, ["ni se envían automáticamente a Feishu, WeCom o grupos", "la IA puede solicitar una notificación", "Los fallos se siguen notificando según los ajustes de notificación; el mismo error puede no volver a notificarse hasta que se resuelva."]],
  ["fr", fr, ["ni envoyés automatiquement à Feishu, WeCom ou aux groupes", "l'IA peut demander une notification", "Les échecs restent notifiés selon les réglages de notification ; une même erreur peut ne pas être signalée à nouveau tant qu'elle n'est pas résolue."]],
  ["id", id, ["tidak dikirim otomatis ke Feishu, WeCom, atau grup", "AI dapat meminta notifikasi", "Kegagalan tetap diberitahukan sesuai pengaturan notifikasi; error yang sama mungkin tidak diberitahukan lagi sebelum pulih."]],
  ["ja", ja, ["Feishu、WeCom、グループにも自動送信されません", "AI が通知をリクエストできます", "失敗は引き続き通知設定に従って通知されますが、同じエラーは復旧するまで再通知されない場合があります。"]],
  ["ko", ko, ["Feishu, WeCom, 그룹에도 자동으로 전송되지 않습니다", "AI가 알림을 요청할 수 있습니다", "실패는 계속 알림 설정에 따라 알리지만, 같은 오류는 복구되기 전까지 다시 알리지 않을 수 있습니다."]],
  ["pt-BR", ptBR, ["nem são enviados automaticamente ao Feishu, WeCom ou grupos", "a IA pode solicitar uma notificação", "Falhas continuam sendo notificadas conforme as configurações de notificação; o mesmo erro pode não ser notificado novamente até ser resolvido."]],
  ["pt-PT", ptPT, ["nem são enviados automaticamente para o Feishu, WeCom ou grupos", "a IA pode solicitar uma notificação", "As falhas continuam a ser notificadas de acordo com as definições de notificação; o mesmo erro pode não voltar a ser notificado até ser resolvido."]],
  ["zh-CN", zhCN, ["默认不提醒，也不自动发到飞书、企业微信或群聊", "任务说明要求在特定情况提醒时，AI 可申请通知", "失败仍按通知设置提醒，相同错误未恢复前可能不再提醒。"]],
  ["zh-TW", zhTW, ["預設不提醒，也不自動傳送到飛書、企業微信或群組", "任務說明要求在特定情況提醒時，AI 可申請通知", "失敗仍依通知設定提醒，相同錯誤未恢復前可能不再提醒。"]],
  ["zh-Hans-x-lzh", zhHansXlzh, ["不自遣至飞书、企业微信、群聊", "任务所述有当告之情，AI 可请告", "败仍依通知之设而告；同一之误未复，或不再告。"]],
  ["zh-Hant-x-lzh", zhHantXlzh, ["不自遣至飛書、企業微信、群聊", "任務所述有當告之情，AI 可請告", "敗仍依通知之設而告；同一之誤未復，或不再告。"]],
] as const;

describe('silent run tooltip', () => {
  it.each(cases)('%s covers auto delivery, requested notification and failures', (_locale, messages, fragments) => {
    const tooltip = messages.scheduler.editor.fields.silentRunTooltip;
    for (const fragment of fragments) expect(tooltip).toContain(fragment);
  });
});
