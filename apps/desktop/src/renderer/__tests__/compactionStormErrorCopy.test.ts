import { describe, it, expect } from 'vitest';
import { createInstance } from 'i18next';

import { ERROR_REASON_I18N_KEYS } from '@/components/chat/errorReasonI18n';
import en from '@/i18n/locales/en/common.json';
import zhCN from '@/i18n/locales/zh-CN/common.json';
import ja from '@/i18n/locales/ja/common.json';
import ko from '@/i18n/locales/ko/common.json';
import zhTW from '@/i18n/locales/zh-TW/common.json';
import de from '@/i18n/locales/de/common.json';
import es from '@/i18n/locales/es/common.json';
import fr from '@/i18n/locales/fr/common.json';
import id from '@/i18n/locales/id/common.json';
import itCommon from '@/i18n/locales/it/common.json';
import ptBR from '@/i18n/locales/pt-BR/common.json';
import ptPT from '@/i18n/locales/pt-PT/common.json';
import lzhHant from '@/i18n/locales/zh-Hant-x-lzh/common.json';
import lzhHans from '@/i18n/locales/zh-Hans-x-lzh/common.json';
import { SUPPORTED_LOCALES } from '../../shared/locale';

const REASON_GENERIC = 'codex_compaction_not_converging';
const REASON_MODEL_SWITCH = 'codex_compaction_not_converging_model_switch';

const LOCALES = {
  en, 'zh-CN': zhCN, 'zh-TW': zhTW, ja, ko, de, es, fr, id, it: itCommon,
  'pt-BR': ptBR, 'pt-PT': ptPT, 'zh-Hant-x-lzh': lzhHant, 'zh-Hans-x-lzh': lzhHans,
} as Record<
  string,
  { logic: { errors: Record<string, string> } }
>;
const translator = createInstance();
void translator.init({
  initAsync: false,
  fallbackLng: false,
  resources: Object.fromEntries(Object.entries(LOCALES).map(([locale, common]) => [locale, { common }])),
  defaultNS: 'common',
});

const SWITCH_CLAIMS: Record<string, readonly string[]> = {
  en: ['switched model', 'Switch back', 'previous model'],
  'zh-CN': ['切换过模型', '切回原模型', '切换前'],
  'zh-TW': ['切換過模型', '切回原模型', '切換前'],
  ja: ['モデルを切り替え', '元のモデルに戻す', '切り替え前'],
  ko: ['모델을 변경', '원래 모델로', '변경 전'],
  de: ['Modell gewechselt', 'ursprünglichen Modell'],
  es: ['cambió de modelo', 'modelo original'],
  fr: ['changé de modèle', 'modèle d\'origine'],
  id: ['berganti model', 'model awal'],
  it: ['modello di questa attività è cambiato', 'modello originale'],
  'pt-BR': ['trocou de modelo', 'modelo original'],
  'pt-PT': ['mudou de modelo', 'modelo original'],
  'zh-Hant-x-lzh': ['易過模型', '易回原模型'],
  'zh-Hans-x-lzh': ['易过模型', '易回原模型'],
};

const GENERIC_EVIDENCE: Record<string, readonly [string, string, string]> = {
  en: ['not been determined', 'tool definitions', 'new task'],
  'zh-CN': ['尚未确定', '工具定义', '新开'],
  'zh-TW': ['尚未確定', '工具定義', '新開'],
  ja: ['特定されていません', 'ツール定義', '新しいセッション'],
  ko: ['확인되지 않았습니다', '도구 정의', '새 세션'],
  de: ['nicht ermittelt', 'Tool-Definitionen', 'neue Aufgabe'],
  es: ['no se ha determinado', 'definiciones de herramientas', 'nueva tarea'],
  fr: ['pas été déterminée', 'définitions d\'outils', 'nouvelle tâche'],
  id: ['belum diketahui', 'definisi tool', 'tugas baru'],
  it: ['non è stata determinata', 'definizioni degli strumenti', 'nuova attività'],
  'pt-BR': ['não foi determinada', 'definições de ferramentas', 'nova tarefa'],
  'pt-PT': ['não foi determinada', 'definições de ferramentas', 'nova tarefa'],
  'zh-Hant-x-lzh': ['其因未明', '工具定義', '新開'],
  'zh-Hans-x-lzh': ['其因未明', '工具定义', '新开'],
};

function copyFor(locale: string, reason: string): string {
  const key = ERROR_REASON_I18N_KEYS[reason];
  expect(key, `${reason} 必须有 i18n 映射`).toBeTruthy();
  const text = translator.getFixedT(locale)(key);
  expect(text, `${locale} 缺少 ${key}`).toBeTruthy();
  expect(text).not.toBe(key);
  return text;
}

describe('压缩风暴熔断的 reason → 文案映射', () => {
  it('覆盖全部已支持语言', () => {
    expect(Object.keys(LOCALES).sort()).toEqual([...SUPPORTED_LOCALES].sort());
  });
  it('两条 reason 各有独立的 i18n key', () => {
    const generic = ERROR_REASON_I18N_KEYS[REASON_GENERIC];
    const modelSwitch = ERROR_REASON_I18N_KEYS[REASON_MODEL_SWITCH];
    expect(generic).toBeTruthy();
    expect(modelSwitch).toBeTruthy();
    expect(generic).not.toBe(modelSwitch);
  });

  it.each(Object.keys(LOCALES))('%s:通用文案不得断言切过模型', (locale) => {
    const text = copyFor(locale, REASON_GENERIC);
    for (const claim of SWITCH_CLAIMS[locale]) {
      expect(text, `${locale} 的通用文案不该出现「${claim}」—— 熔断时并没有切换证据`).not.toContain(
        claim,
      );
    }
  });

  it.each(Object.keys(LOCALES))('%s:切模型文案要点明切换并给出切回的出路', (locale) => {
    const text = copyFor(locale, REASON_MODEL_SWITCH);
    const claims = SWITCH_CLAIMS[locale];
    expect(
      claims.some((c) => text.includes(c)),
      `${locale} 的切模型文案应当点名切换过模型`,
    ).toBe(true);
  });

  it.each(Object.keys(LOCALES))('%s:原因未知时如实说明，不归因工具或保证新任务恢复', (locale) => {
    const text = copyFor(locale, REASON_GENERIC);
    const [unknown, tools, freshTask] = GENERIC_EVIDENCE[locale];
    expect(text).toContain(unknown);
    expect(text.toLowerCase()).not.toContain(tools.toLowerCase());
    expect(text.toLowerCase()).not.toContain(freshTask.toLowerCase());
  });
});
