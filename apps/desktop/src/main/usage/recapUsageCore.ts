import { gzip } from 'node:zlib';
import { promisify } from 'node:util';
import {
  isRecapDay, projectRecapRow, RECAP_MAX_COMPRESSED, RECAP_MAX_JSON,
  RECAP_ROWS_FORMAT, RECAP_START, RECAP_YEAR, type RecapRowsResponse,
} from '@cindy/maker-shared/recap-usage';
import { parseProviderYears } from '@cindy/maker-shared/recap-connections';
import { getRecapModelUsage } from '../localDb/dailyModelUsage.js';
import { localDayKey } from '../localDb/dailySpend.js';
import { throwIpcError } from '../utils/ipcValidate.js';
import { displayModelName } from './usageModelKeys.js';
import { providerYears } from './recapProviderYears.js';
import { currentProviderPartyUsageStore } from './providerPartyUsageStore.js';

const compress = promisify(gzip);

type RecapUsageDeps = {
  today(): string;
  readModelUsage: typeof getRecapModelUsage;
  readProviders(start: string, throughDay: string): ReturnType<typeof providerYears>;
};

export async function readRecapUsageRows(
  throughDay: unknown,
  deps: RecapUsageDeps = {
    today: localDayKey,
    readModelUsage: getRecapModelUsage,
    readProviders: (start, through) => currentProviderPartyUsageStore().recapProviderYears(start, through),
  },
): Promise<RecapRowsResponse> {
  if (!isRecapDay(throughDay)) throwIpcError('INVALID_PARAMS', 'Invalid 2026 recap cutoff');
  const today = deps.today();
  const through = throughDay < today ? throughDay : today;
  const recorded = deps.readProviders(RECAP_START, through);
  const rows = through >= RECAP_START ? await deps.readModelUsage(RECAP_START, through) : [];
  const modelRows = rows.flatMap((row) => {
    const projected = projectRecapRow(row, through);
    return projected ? [{ ...projected, model: displayModelName(projected.model) }] : [];
  });
  const ids = parseProviderYears(providerYears(rows.filter((row) => row.day >= RECAP_START), through, recorded))?.[RECAP_YEAR];
  const body = Buffer.from(JSON.stringify({ modelRows, ...(ids ? { providerYears: { [RECAP_YEAR]: ids } } : {}) }));
  if (body.length <= RECAP_MAX_JSON) {
    const rowsGz = (await compress(body)).toString('base64');
    if (rowsGz.length <= RECAP_MAX_COMPRESSED) return { format: RECAP_ROWS_FORMAT, throughDay, rowsGz };
  }
  return { format: RECAP_ROWS_FORMAT, oversize: true };
}
