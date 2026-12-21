import { countYearlyProviders, parseProviderYears, type ProviderYears } from './recapConnections.js';

export const RECAP_YEAR = 2026;
export const RECAP_START = '2026-01-01';
export const RECAP_END = '2026-12-31';
export const RECAP_ROWS_CHANNEL = 'maker:usage:recap-rows';
export const RECAP_ROWS_FORMAT = 'recap-usage-rows-v1';
export const RECAP_MAX_COMPRESSED = 1_500_000;
export const RECAP_MAX_JSON = 32 * 1024 * 1024;

const noticeVersion = '2026-12-21';
export const RECAP_CONSENT_DAYS = 90;
const consentMs = RECAP_CONSENT_DAYS * 86_400_000;

export const RECAP_PRIVACY_NOTICE = {
  cn: {
    language: 'zh-CN',
    title: '年度回顾隐私说明',
    dates: '2026 年 12 月 21 日发布并生效',
    usage: '你可以选择是否生成年度回顾。Cindy 使用页面所示期间的用量日期、模型、助手或引擎类别、输入、输出、缓存读取和写入 Token 数，以及可识别的模型服务商汇总，生成你的回顾。',
    transfer: '生成跨设备回顾时，Cindy 会先请你确认来源电脑，再通过设备连接将所选电脑的用量同步到当前设备。连接和校验权限时会使用必要的账号与设备信息。无法直连时，数据可能经过中继。',
    retention: `回顾在当前设备上生成。关闭回顾或撤回同意会清除本次回顾会话的数据。同意记录在当前设备上有效 ${RECAP_CONSENT_DAYS} 天。你可以在「数据与授权」提前撤回同意，停止为回顾读取和同步用量。你可以跳过回顾，继续使用 Cindy。你主动保存或分享的海报、视频，请在各自的保存位置或分享应用中管理。`,
    contact: '心动网络股份有限公司负责处理这些信息。你可发邮件至 privacy@cindy.cn，行使查阅、复制、更正、删除等权利。',
    policy: 'Cindy 隐私政策',
    policyUrl: 'https://cindy.cn/privacy/index.html',
  },
  global: {
    language: 'en',
    title: 'Year in Review Privacy Notice',
    dates: 'Published and effective December 21, 2026',
    usage: 'Your recap is optional. Cindy uses usage dates, models, assistant or engine categories, input, output, cache read and cache write Token counts, and a summary of identifiable model providers for the period shown to create your recap.',
    transfer: 'For a cross-device recap, Cindy asks you to confirm the source computers before using Device Link to sync their usage data to this device. Cindy uses the account and device information needed to connect and verify access. Data may pass through a relay when a direct connection is unavailable.',
    retention: `Cindy creates the recap on this device. Closing the recap or withdrawing consent clears its session data. Consent lasts ${RECAP_CONSENT_DAYS} days on this device. You can withdraw it sooner in Data and consent to stop further recap reads and sync. You can skip the recap and keep using Cindy. If you save or share a poster or video, you can manage those copies where you saved or shared them.`,
    contact: 'XD Entertainment Pte. Ltd. processes this data. Contact privacy@cindy.app to exercise your privacy rights, including access, correction and deletion.',
    policy: 'Cindy Privacy Policy',
    policyUrl: 'https://cindy.app/privacy/index.html',
  },
} as const;

type Consent = {
  version: string;
  sources: string[];
  throughDay: string;
  agreedAt: number;
  receiver?: string;
};

export function recapConsentKey(account: string, receiver: string) {
  return 'cindy.recap.consent.' + JSON.stringify([RECAP_YEAR, account, receiver]);
}

export function recapConsent(sources: string[], throughDay: string, receiver?: string): Consent {
  return { version: noticeVersion, sources, throughDay, agreedAt: Date.now(), receiver };
}

export function parseRecapConsent(raw: string | null): Consent | null {
  if (!raw) return null;
  try {
    const value = JSON.parse(raw);
    if (
      value?.version === noticeVersion && Array.isArray(value.sources) && value.sources.length > 0 &&
      value.sources.every((id: unknown) => typeof id === 'string' && id.length > 0) &&
      isRecapDay(value.throughDay) && typeof value.agreedAt === 'number' &&
      value.agreedAt <= Date.now() && Date.now() - value.agreedAt < consentMs
    ) return value;
  } catch {
    return null;
  }
  return null;
}

export function recapConsentCovers(consent: Consent | null, sources: readonly string[]) {
  return !!consent && sources.length > 0 && sources.every((id) => consent.sources.includes(id));
}

export function isRecapDay(value: unknown): value is string {
  return typeof value === 'string' && /^2026-[0-9]{2}-[0-9]{2}$/.test(value) &&
    Number.isFinite(Date.parse(value)) && new Date(value).toISOString().slice(0, 10) === value;
}

export function recapThroughDay(now = new Date()) {
  const today = [now.getFullYear(), String(now.getMonth() + 1).padStart(2, '0'),
    String(now.getDate()).padStart(2, '0')].join('-');
  return today > RECAP_END ? RECAP_END : today;
}

const agentKinds = ['claude-code', 'codex', 'pi', 'acp', 'media', 'auxiliary'] as const;
export type RecapAgentKind = (typeof agentKinds)[number];

export type RecapUsageRow = {
  day: string;
  agentKind: RecapAgentKind;
  model: string;
  inputTokens: number;
  outputTokens: number;
  cacheReadTokens: number;
  cacheCreateTokens: number;
};

export type RecapUsageSource = { modelRows: RecapUsageRow[]; providerYears?: ProviderYears };
export type RecapRowsResponse =
  | { format: typeof RECAP_ROWS_FORMAT; throughDay: string; rowsGz: string }
  | { format: typeof RECAP_ROWS_FORMAT; oversize: true };

export function projectRecapRow(value: unknown, throughDay: string): RecapUsageRow | null {
  if (!value || typeof value !== 'object') return null;
  const row = value as RecapUsageRow;
  const { day, model, agentKind, inputTokens, outputTokens, cacheReadTokens, cacheCreateTokens } = row;
  if (!isRecapDay(day) || day > throughDay || typeof model !== 'string' || !model || model.length > 2048 ||
    !agentKinds.includes(agentKind) || ![inputTokens, outputTokens, cacheReadTokens, cacheCreateTokens]
      .every((n) => Number.isSafeInteger(n) && n >= 0)) return null;
  return { day, model, agentKind, inputTokens, outputTokens, cacheReadTokens, cacheCreateTokens };
}

export async function decodeRecapRows(
  value: unknown,
  throughDay: string,
  inflate: (text: string, max: number) => Promise<string>,
): Promise<RecapUsageSource> {
  const reply = value as Partial<{ format: string; throughDay: string; rowsGz: string }> | null;
  if (reply?.format !== RECAP_ROWS_FORMAT || reply.throughDay !== throughDay ||
    typeof reply.rowsGz !== 'string' || reply.rowsGz.length > RECAP_MAX_COMPRESSED) {
    throw new Error('Invalid recap response');
  }
  const json = await inflate(reply.rowsGz, RECAP_MAX_JSON);
  if (json.length > RECAP_MAX_JSON) throw new Error('Recap response too large');
  const data = JSON.parse(json);
  if (!Array.isArray(data?.modelRows)) throw new Error('Missing recap usage rows');
  const modelRows = data.modelRows.map((row: unknown) => {
    const projected = projectRecapRow(row, throughDay);
    if (!projected) throw new Error('Invalid recap usage row');
    return projected;
  });
  const ids = parseProviderYears(data.providerYears)?.[RECAP_YEAR];
  return { modelRows, ...(ids ? { providerYears: { [RECAP_YEAR]: ids } } : {}) };
}

export function aggregateRecapUsage(sources: RecapUsageSource[], todayKey: string) {
  const days = new Map<string, number>();
  const modelDaily = [];
  let computers = 0;
  const providers = [];
  for (const source of sources) {
    let active = false;
    for (const row of source.modelRows) {
      const tokens = row.inputTokens + row.outputTokens + row.cacheReadTokens + row.cacheCreateTokens;
      if (row.day > todayKey || !tokens) continue;
      active = true;
      modelDaily.push({ day: row.day, model: row.model, agentKind: row.agentKind, tokens,
        cacheReadTokens: row.cacheReadTokens });
      days.set(row.day, (days.get(row.day) ?? 0) + tokens);
    }
    if (active) computers++;
    providers.push({ years: active ? new Set([String(RECAP_YEAR)]) : new Set<string>(), providers: source.providerYears });
  }
  return {
    todayKey,
    days: Array.from(days, ([day, tokens]) => ({ day, tokens })),
    modelDaily,
    activeComputersByYear: { [RECAP_YEAR]: computers },
    providersByYear: countYearlyProviders(providers),
  };
}

export async function readRecapSources<T>(
  sources: readonly T[],
  current: () => boolean,
  read: (source: T) => Promise<RecapUsageSource>,
) {
  const pending = [...sources];
  const rows: RecapUsageSource[] = [];
  let partial = false;
  async function worker() {
    while (current() && pending.length > 0) {
      const source = pending.shift()!;
      try {
        const data = await read(source);
        if (current()) rows.push(data);
      } catch {
        partial = true;
      }
    }
  }
  await Promise.all([worker(), worker(), worker()]);
  return { rows: current() ? rows : [], partial };
}
