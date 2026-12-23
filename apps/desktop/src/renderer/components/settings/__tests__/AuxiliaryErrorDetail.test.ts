import i18next, { type TFunction } from 'i18next';
import { beforeAll, describe, expect, it } from 'vitest';
import en from '@/i18n/locales/en/common.json';
import zh from '@/i18n/locales/zh-CN/common.json';
import { auxiliaryErrorSummary } from '../AuxiliaryErrorDetail';

let zhT: TFunction;
let enT: TFunction;

beforeAll(async () => {
  const i18n = i18next.createInstance();
  await i18n.init({ lng: 'zh-CN', resources: { 'zh-CN': { translation: zh }, en: { translation: en } } });
  zhT = i18n.getFixedT('zh-CN');
  enT = i18n.getFixedT('en');
});

describe('auxiliaryErrorSummary', () => {
  it.each([429, 402])('shows the quota hint when HTTP %i is confirmed as exhausted quota', (httpStatus) => {
    const zhSummary = auxiliaryErrorSummary({ reason: 'quota', httpStatus }, zhT);
    expect(zhSummary).toBe(`HTTP ${httpStatus} · ${zh.settings.auxiliaryModels.healthReasons.quota}`);
    expect(zhSummary).not.toContain(zh.settings.auxiliaryModels.http['429']);
    expect(zhSummary).not.toContain(zh.settings.auxiliaryModels.http.other);
    expect(auxiliaryErrorSummary({ reason: 'quota', httpStatus }, enT))
      .toBe(`HTTP ${httpStatus} · ${en.settings.auxiliaryModels.healthReasons.quota}`);
  });

  it('keeps the quota hint without a status code', () => {
    expect(auxiliaryErrorSummary({ reason: 'quota' }, zhT)).toBe(zh.settings.auxiliaryModels.healthReasons.quota);
  });

  it('keeps status wording when there is no quota evidence', () => {
    const http = zh.settings.auxiliaryModels.http;
    expect(auxiliaryErrorSummary({ reason: 'http_error', httpStatus: 429 }, zhT)).toBe(`HTTP 429 · ${http['429']}`);
    expect(auxiliaryErrorSummary({ reason: 'http_error', httpStatus: 402 }, zhT)).toBe(`HTTP 402 · ${http.other}`);
    expect(auxiliaryErrorSummary({ reason: 'permission_denied', httpStatus: 403 }, zhT)).toBe(`HTTP 403 · ${http['403']}`);
    expect(auxiliaryErrorSummary({ reason: 'not_authenticated', httpStatus: 401 }, zhT)).toBe(`HTTP 401 · ${http['401']}`);
    expect(auxiliaryErrorSummary({ reason: 'model_unavailable', httpStatus: 404 }, zhT)).toBe(`HTTP 404 · ${http['404']}`);
    expect(auxiliaryErrorSummary({ reason: 'http_error', httpStatus: 503 }, zhT)).toBe(`HTTP 503 · ${http.server}`);
    expect(auxiliaryErrorSummary({ reason: 'http_error', httpStatus: 429 }, enT)).toBe('HTTP 429 · Request limited');
  });

  it('keeps reason wording for errors without a status code', () => {
    const reasons = zh.settings.auxiliaryModels.healthReasons;
    expect(auxiliaryErrorSummary({ reason: 'timeout' }, zhT)).toBe(reasons.timeout);
    expect(auxiliaryErrorSummary({ reason: 'request_failed' }, zhT)).toBe(reasons.request_failed);
  });

  it('never repeats the provider message in the summary', () => {
    const summary = auxiliaryErrorSummary({ reason: 'quota', httpStatus: 429, upstreamMessage: 'sk-secret insufficient_quota' }, zhT);
    expect(summary).not.toContain('sk-secret');
    expect(summary).not.toContain('insufficient_quota');
  });
});
