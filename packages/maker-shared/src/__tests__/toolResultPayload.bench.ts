import { bench, describe } from 'vitest';

import { extractPayloadTurnEndCardIds, parseToolResultPayload } from '../payloadSummary.js';

function toolResults(count: number): string[] {
  const results: string[] = [];
  for (let index = 0; index < count; index++) {
    if (index % 10 === 0) {
      results.push(JSON.stringify({ ok: true, result: { xdt_card_id: `card-${index}`, summary: 'Saved the report.' } }));
    } else if (index % 3 === 0) {
      results.push(`     1\timport { describe } from 'vitest';\n${'     2\tconst value = compute(input);\n'.repeat(60)}`);
    } else if (index % 3 === 1) {
      results.push(`src/file-${index}.ts:12: export function helper${index}() {\n`.repeat(20));
    } else {
      results.push(`Exit code 0\n${'added 1 package, audited 812 packages in 2s\n'.repeat(10)}`);
    }
  }
  return results;
}

for (const count of [300, 1200]) {
  const results = toolResults(count);
  describe(`${count} tool results (10% JSON envelopes)`, () => {
    bench('parseToolResultPayload', () => {
      for (const text of results) parseToolResultPayload(text);
    });
    bench('extractPayloadTurnEndCardIds', () => {
      for (const text of results) extractPayloadTurnEndCardIds(text);
    });
  });
}
