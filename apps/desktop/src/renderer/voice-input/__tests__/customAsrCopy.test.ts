import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';

import { validateVoiceInputCustomAsrWebsocketUrl } from '../../../shared/voiceInputCustomAsr';

const locales = [
  ['de', 'Sprachdienst', 'Gateway', '#Fragment', 'nicht unterstützte Abfrageparameter'],
  ['en', 'speech service', 'gateway', '#fragment', 'unsupported query parameters'],
  ['es', 'servicio de voz', 'puerta de enlace', '#fragmento', 'parámetros de consulta no admitidos'],
  ['fr', 'service vocal', 'passerelle', '#fragment', 'paramètres de requête non pris en charge'],
  ['id', 'Layanan suara', 'Gateway', '#fragmen', 'parameter kueri yang tidak didukung'],
  ['ja', '音声サービス', 'ゲートウェイ', '#フラグメント', '未対応のクエリパラメーター'],
  ['ko', '음성 서비스', '게이트웨이', '#프래그먼트', '지원하지 않는 쿼리 매개변수'],
  ['pt-BR', 'serviço de voz', 'gateway', '#fragmento', 'parâmetros de consulta não suportados'],
  ['pt-PT', 'serviço de voz', 'gateway', '#fragmento', 'parâmetros de consulta não suportados'],
  ['zh-CN', '语音服务', '网关', '#片段', '不支持的查询参数'],
  ['zh-TW', '語音服務', '閘道', '#片段', '不支援的查詢參數'],
  ['zh-Hans-x-lzh', '语音服务', '网关', '#片段', '不支持之查询参数'],
  ['zh-Hant-x-lzh', '語音服務', '閘道', '#片段', '不支援之查詢參數'],
] as const;

function customAsrCopy(locale: string): { unavailable: string; invalidUrl: string } {
  const file = new URL(`../../i18n/locales/${locale}/common.json`, import.meta.url);
  const source = JSON.parse(readFileSync(file, 'utf8')).settings.voiceInput.serviceSource;
  return {
    unavailable: source.connectionTest.failure.routeUnavailable,
    invalidUrl: source.customAsr.websocketUrl.invalid,
  };
}

describe('custom ASR copy', () => {
  it.each(locales)('%s names the speech service instead of a gateway for unavailable routes', (locale, service, gateway) => {
    const { unavailable } = customAsrCopy(locale);
    expect(unavailable).toContain(service);
    expect(unavailable.toLowerCase()).not.toContain(gateway.toLowerCase());
  });

  it.each(locales)('%s explains rejected fragments and query parameters', (locale, _service, _gateway, fragment, query) => {
    const { invalidUrl } = customAsrCopy(locale);
    expect(invalidUrl).toContain(fragment);
    expect(invalidUrl).toContain(query);
    expect(invalidUrl).toContain('wss://');
    expect(invalidUrl).toContain('ws://');
  });

  it('keeps the address boundary the copy describes', () => {
    const base = 'wss://asr.example.invalid/v1/realtime';
    expect(validateVoiceInputCustomAsrWebsocketUrl(`${base}#part`)).not.toBeNull();
    expect(validateVoiceInputCustomAsrWebsocketUrl(`${base}?version=1`)).not.toBeNull();
    expect(validateVoiceInputCustomAsrWebsocketUrl(`${base}?model=synthetic`)).toBeNull();
  });
});
