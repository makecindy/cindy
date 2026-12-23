import { MODEL_FAMILY_RE, normalizeHarness } from './dimensions.js';
import { reportingWindowId } from './enrollmentCore.js';
import { contribution, inferPublicModelFamily, readAccountFirstDay, type Grant, type ModelFamily, type readLedger } from './ledger.js';

interface AccountGrant extends Grant {
  startsAt: number;
  choices: Record<string, string[]>;
}
export type Participation = Grant & { account?: AccountGrant };
function decodeChoiceEntry(entry: string): {
  model: string;
  harness: string;
  modelFamily: ModelFamily;
} {
  let raw = entry;
  let explicitFamily: ModelFamily | undefined;
  const familyMatch = /^(.+):f:([a-z0-9_-]+)$/.exec(raw);
  if (familyMatch && MODEL_FAMILY_RE.test(familyMatch[2]!)) {
    raw = familyMatch[1]!;
    explicitFamily = familyMatch[2] as ModelFamily;
  }
  const match = /^h:(plugin:[a-z0-9][a-z0-9._-]{0,80}|[a-z0-9][a-z0-9._-]{0,119}):(.+)$/.exec(raw);
  const harness = normalizeHarness(match?.[1]);
  const model = match ? match[2]! : raw;
  const modelFamily = explicitFamily ?? inferPublicModelFamily(model);
  return { model, harness, modelFamily };
}

export async function* usageBatches(
  client: Parameters<typeof readAccountFirstDay>[0], grant: Participation,
  rows: Awaited<ReturnType<typeof readLedger>>, oldest: string, today: string,
  contributionOpts?: Parameters<typeof contribution>[2],
) {
  const partialDay =
    grant.account && grant.account.day >= oldest
      ? await readAccountFirstDay(
          client,
          grant.account.day,
          grant.account.startsAt,
          reportingWindowId(grant.account.secret),
        )
      : [];
  for (const version of [1, 2] as const) {
    const stream = version === 1 ? grant : grant.account;
    if (!stream) continue;
    const streamRows =
      version === 1 ? rows : [...partialDay, ...rows.filter((row) => row.day > stream.day)];
    const dirty = streamRows.flatMap((row) => {
      if (row.day < stream.day || row.day > today) return [];
      const c = contribution(stream, row, contributionOpts);
      return c && stream.acknowledged[c.day + ':' + c.cell] !== c.counts.join(',') ? [c] : [];
    });
    const choices =
      version === 2
        ? Object.entries(grant.account!.choices).flatMap(([day, entries]) =>
            day >= oldest && day <= today
              ? entries
                  .filter((entry) => !stream.acknowledged[day + ':choice:' + entry])
                  .map((entry) => ({ entry, payload: { day, ...decodeChoiceEntry(entry) } }))
              : [],
          )
        : [];
    for (
      let cellOffset = 0, choiceOffset = 0;
      cellOffset < dirty.length || choiceOffset < choices.length;
    ) {
      const cells = dirty.slice(cellOffset, cellOffset + 64);
      const selected = choices.slice(choiceOffset, choiceOffset + 64 - cells.length);
      yield {
        body: version === 1
          ? { version, cells }
          : { version, cells, choices: selected.map((item) => item.payload) },
        acknowledge(current: Participation) {
          const stored = version === 1 ? current : current?.account;
          if (!stored || stored.secret !== stream.secret) throw new Error('Statistics grant changed');
          for (const key of Object.keys(stored.acknowledged)) {
            if (key.slice(0, 10) < oldest) delete stored.acknowledged[key];
          }
          if (stored.day < oldest) stored.baseline = {};
          if (version === 2) {
            const history = current.account!.choices;
            for (const d of Object.keys(history)) if (d < oldest) delete history[d];
          }
          for (const c of cells) stored.acknowledged[c.day + ':' + c.cell] = c.counts.join(',');
          for (const c of selected) stored.acknowledged[c.payload.day + ':choice:' + c.entry] = '1';
          return current;
        },
      };
      cellOffset += cells.length;
      choiceOffset += selected.length;
    }
  }
}
