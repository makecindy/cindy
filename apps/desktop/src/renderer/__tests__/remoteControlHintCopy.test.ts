import { describe, expect, it } from 'vitest';

import de from '@/i18n/locales/de/common.json';
import en from '@/i18n/locales/en/common.json';
import es from '@/i18n/locales/es/common.json';
import fr from '@/i18n/locales/fr/common.json';
import id from '@/i18n/locales/id/common.json';
import ja from '@/i18n/locales/ja/common.json';
import ko from '@/i18n/locales/ko/common.json';
import ptBR from '@/i18n/locales/pt-BR/common.json';
import ptPT from '@/i18n/locales/pt-PT/common.json';
import zhCN from '@/i18n/locales/zh-CN/common.json';
import zhHansLzh from '@/i18n/locales/zh-Hans-x-lzh/common.json';
import zhHantLzh from '@/i18n/locales/zh-Hant-x-lzh/common.json';
import zhTW from '@/i18n/locales/zh-TW/common.json';

describe('same-account remote control hint', () => {
  it.each([
    ['de', de, ['auf diesem Computer gespeichert', 'für jedes Konto separat', 'aktuellen Konto', 'ohne Freigabe', 'sichtbarer Hinweis', 'trennen']],
    ['en', en, ['saved on this machine', 'separately for each account', 'current account', 'without per-connection approval', 'visible indicator', 'disconnect']],
    ['es', es, ['se guarda en esta computadora', 'por separado para cada cuenta', 'cuenta actual', 'sin aprobación', 'indicador visible', 'desconectar']],
    ['fr', fr, ['enregistré sur cette machine', 'séparément pour chaque compte', 'compte actuel', 'sans approbation', 'indicateur visible', 'déconnecter']],
    ['id', id, ['disimpan di komputer ini', 'secara terpisah untuk setiap akun', 'akun saat ini', 'tanpa konfirmasi', 'indikator', 'memutusnya']],
    ['ja', ja, ['このマシンに保存', 'アカウントごとに', '現在のアカウント', '毎回の承認なし', 'インジケーター', '切断']],
    ['ko', ko, ['이 컴퓨터에 저장', '계정별로', '현재 계정', '매번 승인 없이', '상태 표시', '연결을 끊을']],
    ['pt-BR', ptBR, ['salva nesta máquina', 'separadamente para cada conta', 'conta atual', 'sem aprovação', 'indicador visível', 'desconectar']],
    ['pt-PT', ptPT, ['guardada nesta máquina', 'separadamente para cada conta', 'conta atual', 'sem aprovação', 'indicador visível', 'desligar']],
    ['zh-CN', zhCN, ['保存在本机', '按账号分别', '当前账号', '无需逐次确认', '远程控制提示', '断开']],
    ['zh-Hans-x-lzh', zhHansLzh, ['存于本机', '各依名籍', '当前名籍', '无须逐次确认', '远程操控之示', '断开']],
    ['zh-Hant-x-lzh', zhHantLzh, ['存於本機', '各依名籍', '當前名籍', '無須逐次確認', '遠端操控之示', '斷開']],
    ['zh-TW', zhTW, ['儲存在本機', '依帳號分別', '目前帳號', '無需逐次確認', '遠端控制提示', '斷開']],
  ])('%s states that the setting is saved locally per account and who can connect', (_locale, messages, fragments) => {
    for (const fragment of fragments) {
      expect(messages.settings.devices.allowControlHint).toContain(fragment);
    }
  });
});
