import '../boot-settings.ts';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import test from 'node:test';
import type { AgentEvent } from '@cindy/maker-core';
import { ownerScopedUserDataPath } from '../../../desktop/src/main/appSessionState.js';
import { createProviderPartyUsageStore } from '../../../desktop/src/main/usage/providerPartyUsageStore.js';
import { providerUsageLocalDay } from '../../../desktop/src/main/usage/providerUsageDates.js';
import { sharingHost } from '../test-support/provider-share-cutover-group.js';
import { MODEL_ALLOWED } from '../test-support/provider-share-device-link-owner.js';
import { until } from '../test-support/provider-share-relay.js';
import { PROVIDER } from '../test-support/provider-share-world.js';

const usageFile = () => ownerScopedUserDataPath('provider-usage-by-party.json');
const tokens = (party: { models: Array<{ inputTokens: number }> } | null | undefined) => party?.models.reduce((sum, model) => sum + model.inputTokens, 0) ?? 0;
const used = (inputTokens: number) => ({ kind: 'claude-code' as const, providerId: PROVIDER, memberKey: 'local',
  samples: [{ model: MODEL_ALLOWED, turns: 1, inputTokens, outputTokens: 0, cacheReadTokens: 0, cacheCreateTokens: 0, sdkCostUsd: 0 }] });
const reported = (inputTokens: number) => [{ day: providerUsageLocalDay(Date.now()), providerId: PROVIDER, memberKey: 'account-2', kind: 'claude-code', model: MODEL_ALLOWED,
  turns: 1, inputTokens, outputTokens: 0, cacheReadTokens: 0, cacheCreateTokens: 0, sdkCostUsd: 0, lastAt: Date.now() }];

test('with sharing on, what another computer of the account uses here still counts toward the limit its owner set', async t => {
  const h = await sharingHost(t);
  const run = await h.ownTask('my-laptop');
  run.emit({ type: 'done', source: 'claude-code', data: { modelUsageCumulativeStartsAtZero: true, modelUsage: { [MODEL_ALLOWED]: { inputTokens: 40, outputTokens: 2, cacheReadInputTokens: 0, cacheCreationInputTokens: 0, costUSD: 0 } } } } as unknown as AgentEvent);
  const counted = () => h.usage.tokenSnapshot(PROVIDER).models.reduce((sum, row) => sum + row.tokens, 0);
  await until(() => counted() > 0, 'the usage of the other computer to be counted', 5_000).catch(() => {});
  assert.equal(counted(), 42);
});

test('usage recorded here and usage reported by a group member are both kept, whichever is saved last', async t => {
  const h = await sharingHost(t);
  const sharing = h.cutover.partyUsage()!;
  const report = (seq: number, total: number) => sharing.acceptReport('mini', { seq, sinceDay: null, rows: reported(total) }, () => {});
  const onDisk = () => {
    const rows = (JSON.parse(fs.readFileSync(usageFile(), 'utf8')) as { rows: Array<{ party: string; inputTokens: number }> }).rows;
    return { laptop: tokens(createProviderPartyUsageStore(usageFile()).query(PROVIDER, 'all').devices.find(party => party.deviceId === 'laptop')),
      reported: rows.filter(row => row.party === 'reported').reduce((sum, row) => sum + row.inputTokens, 0) };
  };
  h.usage.recordDevice('laptop', used(30));
  await h.usage.flush();
  assert.equal(await report(1, 7), true);
  assert.deepEqual(onDisk(), { laptop: 30, reported: 7 });
  h.usage.recordDevice('laptop', used(5));
  await h.usage.flush();
  assert.deepEqual(onDisk(), { laptop: 35, reported: 7 });
  assert.equal(await report(2, 9), true);
  assert.deepEqual(onDisk(), { laptop: 35, reported: 9 });
  assert.equal(await report(1, 7), false);

  const saving = [report(3, 11), h.usage.flush()];
  h.usage.recordDevice('laptop', used(1));
  await Promise.all([...saving, h.usage.flush()]);
  assert.deepEqual(onDisk(), { laptop: 36, reported: 11 });
  assert.equal(tokens(sharing.views.partyUsage().query(PROVIDER, 'all').devices[0]), 36);
});
