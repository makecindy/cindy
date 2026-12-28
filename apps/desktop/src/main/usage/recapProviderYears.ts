import { createHash } from 'node:crypto';
import { recapProviderId, type ProviderYears } from '@cindy/maker-shared/recap-connections';

type Usage = {
  day: string;
  providerId?: string;
  inputTokens: number;
  outputTokens: number;
  cacheReadTokens: number;
  cacheCreateTokens: number;
};

export function usageYears(rows: readonly Usage[], today: string) {
  const years = new Set<string>();
  for (const row of rows) {
    if (
      row.day <= today &&
      row.inputTokens + row.outputTokens + row.cacheReadTokens + row.cacheCreateTokens > 0
    )
      years.add(row.day.slice(0, 4));
  }
  return years;
}

export function providerYears(
  rows: Iterable<Usage & { party?: string }>,
  today: string,
  recorded: ProviderYears = {},
): ProviderYears {
  const years = new Map<string, Set<string>>();
  for (const row of rows) {
    if (
      !row.providerId ||
      row.providerId === 'unknown' ||
      row.day > today ||
      row.party === 'relay' ||
      row.party === 'group' ||
      row.inputTokens + row.outputTokens + row.cacheReadTokens + row.cacheCreateTokens <= 0
    )
      continue;
    const year = row.day.slice(0, 4);
    const ids = years.get(year) ?? new Set<string>();
    ids.add(recapProviderId(row.providerId));
    years.set(year, ids);
  }
  const result = { ...recorded };
  for (const [year, ids] of years) {
    const keys = new Set(recorded[year]);
    for (const id of ids) {
      keys.add(
        createHash('sha256')
          .update(JSON.stringify([year, id]))
          .digest('hex')
          .slice(0, 24),
      );
    }
    result[year] = [...keys].sort();
  }
  return result;
}
