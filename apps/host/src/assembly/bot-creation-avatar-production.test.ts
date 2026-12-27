import assert from 'node:assert/strict';
import test, { type TestContext } from 'node:test';
import { createHostModelAccess } from '../agent/model-access.js';
import { createHostUsagePricing } from '../agent/usage-pricing.js';
import { type AvatarFixtureEnv, fixture, modelAccessHost, ownerA, ownerB, report, waitFor } from './bot-creation-avatar.fixture.js';
import { createMaintenanceServices } from './maintenance-services.js';
import { createModelServices } from './model-services.js';
import { createModelOperationScope } from './wiring/services.js';

type Currency = 'CNY' | 'USD' | null;
const model = (currency: Currency) => ({ id: `fixture-${currency ?? 'none'}`, name: 'Fixture', mode: 'chat', availability: 'available',
  ...(currency ? { currency } : {}), agents: [], modalities: { input: ['text'], output: ['text'] } });

function productionChain(env: AvatarFixtureEnv) {
  const keys = new Map<string, string>();
  const reports: Array<{ owner: string; key: string | null | undefined }> = [];
  const newLease = () => ({ retired: false, assertCurrent() { if (this.retired) throw new Error('lease retired'); }, assertDeliveryCurrent() {} });
  let lease = newLease();
  let modelAccess: ReturnType<typeof createHostModelAccess> | null = null;
  const operation = createModelOperationScope();
  const maintenance = createMaintenanceServices({
    scheduler: { createFromTemplate: () => assert.fail('no schedules here'), getSchedulerIfInitialized: () => null } as never,
    current: () => lease, holdGeneration: () => env.hold.generation, assertWritable: () => env.assertWritable(),
    provisioning: () => null, receiver: () => null,
  });
  const pricing = createHostUsagePricing({ profileDir: env.root, modelAccessApiBaseUrl: () => modelAccessHost, onLedgerCurrencyChanged() {} });
  const services = createModelServices({ maintenance, operation, modelAccess: () => modelAccess, pricing });
  return {
    services, reports,
    current: () => modelAccess,
    priceCatalog(owner: string, currencies: Currency[]) {
      pricing.replaceGatewayModelPricing(currencies.map(model) as never, owner);
    },
    async signIn(owner: string) {
      const access = createHostModelAccess({ ownerId: owner, region: 'cn', cloudAuthenticated: true,
        readKey: () => keys.get(owner) ?? null,
        writeKey: value => { operation.current()?.(); keys.set(owner, value); return true; },
        request: (route, method, signal) => env.serverApi(route, { method, signal }),
        publish() {}, onKeyChanged() {},
        isProfileHeld: () => env.hold.held, profileHoldGeneration: () => env.hold.generation,
      });
      const reportRejectedKey = access.reportRejectedKey;
      access.reportRejectedKey = key => { reports.push({ owner, key }); reportRejectedKey(key); };
      modelAccess = access;
      await access.start();
    },
    signOut() {
      lease.retired = true;
      lease = newLease();
      modelAccess?.close();
      modelAccess = null;
    },
    revokeLease() { lease.retired = true; },
    key: (owner: string) => keys.get(owner),
  };
}

async function chained(t: TestContext) {
  let chain: ReturnType<typeof productionChain> | null = null;
  const f = await fixture(t, { media: env => (chain = productionChain(env)).services.gatewayMedia });
  return { f, chain: chain! };
}

const spend = (f: Awaited<ReturnType<typeof fixture>>) =>
  f.a.db.prepare('SELECT cost_currency AS currency, cost_amount AS amount FROM daily_spend').all() as Array<{ currency: string; amount: number }>;
const refusal = (pending: Promise<unknown>) => pending.then(() => 'delivered', error => String((error as { code?: string }).code ?? error));

test('the default model services never settle a portrait in a guessed currency when the account currency is conflicting or unknown', async t => {
  const { f, chain } = await chained(t);
  await chain.signIn(ownerA);
  const win = f.openWindow();

  chain.priceCatalog(ownerA, [null]);
  const unknown = await win.draft();
  assert.ok((await win.avatar(unknown.token)).avatarImageBase64.length > 0, 'the portrait itself is still delivered');
  assert.deepEqual(spend(f), [], 'an account with no declared or remembered currency records no spend');

  chain.priceCatalog(ownerA, ['CNY', 'USD']);
  const conflict = await win.draft();
  assert.ok((await win.avatar(conflict.token)).avatarImageBase64.length > 0);
  assert.deepEqual(spend(f), [], 'mixed catalog currencies are not resolved by guessing');
  assert.equal(f.gw.posts, 2);
  report(t, f, 'currency-unknown-conflict');
});

test('a Host that starts signed out wires the portrait through the default model services, and after sign-in drafts, generates and creates with the live key and CNY ledger', async t => {
  const { f, chain } = await chained(t);
  const win = f.openWindow();
  const draft = await win.draft();
  assert.notEqual(await refusal(win.avatar(draft.token)), 'delivered', 'signed out there is no gateway to pay');
  assert.equal(f.gw.posts, 0);
  assert.equal(f.gw.credentialReads, 0);

  await chain.signIn(ownerA);
  assert.equal(f.gw.credentialReads, 1, 'sign-in synchronizes the gateway key through the real model access service');
  chain.priceCatalog(ownerA, ['CNY']);
  const portrait = await win.avatar(draft.token);
  assert.ok(portrait.avatarImageBase64.length > 0, 'the wiring made while signed out follows the signed-in service');
  assert.equal(f.gw.posts, 1);
  assert.deepEqual(spend(f), [{ currency: 'CNY', amount: 0.25 }]);
  const created = await win.create({ name: draft.name, description: draft.description,
    creationDraftToken: draft.token, avatarImageBase64: portrait.avatarImageBase64 });
  const row = f.a.db.prepare('SELECT avatar FROM bot_profiles WHERE id = ?').get(created.id) as { avatar: string };
  assert.match(row.avatar, /^cindy-media:\/\//);
  assert.deepEqual(chain.reports, []);
  report(t, f, 'cold-start-sign-in');
});

test('a USD account settles the portrait in USD through the same pricing service', async t => {
  const { f, chain } = await chained(t);
  await chain.signIn(ownerA);
  chain.priceCatalog(ownerA, ['USD']);
  const win = f.openWindow();
  const draft = await win.draft();
  await win.avatar(draft.token);
  assert.deepEqual(spend(f), [{ currency: 'USD', amount: 0.25 }]);
  report(t, f, 'usd');
});

test('a gateway 401 reaches only the model service, key, account and hold that sent the request', async t => {
  const { f, chain } = await chained(t);
  await chain.signIn(ownerA);
  chain.priceCatalog(ownerA, ['CNY']);
  const win = f.openWindow();
  const usedKey = chain.key(ownerA)!;

  f.gw.reply = 'reject';
  assert.notEqual(await refusal(win.avatar((await win.draft()).token)), 'delivered');
  assert.deepEqual(chain.reports, [{ owner: ownerA, key: usedKey }], 'a current 401 goes to the service that issued the key');
  await waitFor(() => f.gw.credentialReads === 2, 'the rejected key to be re-synchronized');

  const lateAfterHold = async (interrupt: () => unknown, resume: () => void) => {
    f.gw.reply = 'ok';
    const draft = await win.draft();
    const held = f.holdGateway();
    const pending = refusal(win.avatar(draft.token));
    await f.gw.received.opened;
    await interrupt();
    f.gw.reply = 'reject';
    held.open();
    assert.notEqual(await pending, 'delivered');
    resume();
  };
  await lateAfterHold(() => f.hold(), () => f.release());
  assert.equal(chain.reports.length, 1, 'a 401 that lands after a profile hold is not reported');

  await lateAfterHold(() => chain.revokeLease(), () => {});
  assert.equal(chain.reports.length, 1, 'a 401 that lands after the writer lost its lease is not reported');
  chain.signOut();
  await chain.signIn(ownerA);
  const reads = f.gw.credentialReads;

  f.gw.issuedKey = 'fixture-rotated-key';
  await lateAfterHold(async () => {
    await chain.services.modelAccessSync()!.rotate();
    f.gw.acceptedKey = 'fixture-rotated-key';
  }, () => {});
  assert.equal(chain.key(ownerA), 'fixture-rotated-key');
  assert.equal(f.gw.credentialReads, reads, 'a late 401 for the replaced key does not re-sync the new one');

  await lateAfterHold(async () => {
    chain.signOut();
    await f.switchAccount();
    await chain.signIn(ownerB);
  }, () => {});
  assert.equal(chain.key(ownerB), 'fixture-rotated-key');
  assert.equal(f.gw.credentialReads, reads + 1, 'only the next account sign-in reads credentials; the late 401 triggers no re-sync');
  assert.equal(chain.reports.filter(entry => entry.owner === ownerB).length, 0, 'the old account 401 never reaches the next account');
  report(t, f, 'late-401');
});

test('a rotation captured before the account changed refuses to run against the next model service', async t => {
  const { f, chain } = await chained(t);
  await chain.signIn(ownerA);
  const stale = chain.services.modelAccessSync()!;
  chain.signOut();
  await chain.signIn(ownerA);
  await assert.rejects(stale.rotate(), (error: { code?: string }) => error.code === 'PRECONDITION_FAILED');
  assert.equal(f.gw.rotations, 0, 'the retired service never asks the server for a new key');

  f.gw.issuedKey = 'fixture-next-key';
  await chain.services.modelAccessSync()!.rotate();
  assert.equal(f.gw.rotations, 1);
  assert.equal(chain.key(ownerA), 'fixture-next-key', 'the live service still rotates through the same operation scope');
  f.hold();
  assert.equal(chain.services.modelAccessSync(), null, 'no rotation is handed out while the profile is held');
  f.release();
  report(t, f, 'rotation-guard');
});
