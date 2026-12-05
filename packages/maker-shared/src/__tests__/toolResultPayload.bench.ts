/**
 * Cost of reading every tool result of a long task as a structured payload.
 * Desktop does this for the whole visible transcript whenever a session has
 * ask-user rows (toAskQuestionContextMessages, on every 32ms streaming flush),
 * and mobile on every transcript normalization (extractPayloadTurnEndCardIds per
 * tool row). Most tool output is plain text: shell output, file reads, search
 * hits. A small share are JSON envelopes from Cindy tools.
 *
 * Run: pnpm --dir packages/maker-shared exec vitest bench --run src/__tests__/toolResultPayload.bench.ts
 */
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
