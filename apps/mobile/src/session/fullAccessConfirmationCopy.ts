import esInteraction from "@/i18n/locales/es/interaction.json";
import frInteraction from "@/i18n/locales/fr/interaction.json";
import deInteraction from "@/i18n/locales/de/interaction.json";
import ptPTInteraction from "@/i18n/locales/pt-PT/interaction.json";
import ptBRInteraction from "@/i18n/locales/pt-BR/interaction.json";
import idInteraction from "@/i18n/locales/id/interaction.json";
import itInteraction from "@/i18n/locales/it/interaction.json";
import type { SupportedLocale } from "@/i18n/locale";
import { BRAND_NAME } from "@cindy/maker-shared/branding";

import enInteraction from "@/i18n/locales/en/interaction.json";
import jaInteraction from "@/i18n/locales/ja/interaction.json";
import koInteraction from "@/i18n/locales/ko/interaction.json";
import zhCNInteraction from "@/i18n/locales/zh-CN/interaction.json";
import zhTWInteraction from "@/i18n/locales/zh-TW/interaction.json";
import lzhInteraction from "@/i18n/locales/zh-Hant-x-lzh/interaction.json";
import lzhHansInteraction from "@/i18n/locales/zh-Hans-x-lzh/interaction.json";

export type FullAccessConfirmationCopy = Readonly<{
  title: string;
  description: string;
  confirm: string;
  cancel: string;
}>;

type FullAccessConfirmationSource = { permission: { fullAccessConfirm: FullAccessConfirmationCopy } };

function project(source: FullAccessConfirmationSource): FullAccessConfirmationCopy {
  const copy = source.permission.fullAccessConfirm;
  const fill = (value: string) => value.replace(/\{\{appName\}\}/g, BRAND_NAME);
  return {
    title: fill(copy.title),
    description: fill(copy.description),
    confirm: fill(copy.confirm),
    cancel: fill(copy.cancel),
  };
}

export const FULL_ACCESS_CONFIRMATION_COPY: Record<
  SupportedLocale,
  FullAccessConfirmationCopy
> = {
  "es": project(esInteraction),
  "fr": project(frInteraction),
  "de": project(deInteraction),
  "pt-PT": project(ptPTInteraction),
  "pt-BR": project(ptBRInteraction),
  "id": project(idInteraction),
  "it": project(itInteraction),
  en: project(enInteraction),
  ja: project(jaInteraction),
  ko: project(koInteraction),
  "zh-CN": project(zhCNInteraction),
  "zh-TW": project(zhTWInteraction),
  "zh-Hant-x-lzh": project(lzhInteraction),
  "zh-Hans-x-lzh": project(lzhHansInteraction),
};
