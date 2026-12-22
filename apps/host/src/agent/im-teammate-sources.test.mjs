import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import test from 'node:test';
import { acquireHostAdmission } from '@cindy/maker-core/handover-gate';
import { commitVolatileAppSession, ownerScopedUserDataPath } from '../../../desktop/src/main/appSessionState.ts';
import { withCrossProcessLock } from '../../../desktop/src/main/device-link/crossProcessLock.ts';
import { listBotImConnections } from '../../../desktop/src/main/im/shared/botImConnectionStore.ts';
import { configureUserDataDir } from '../../../desktop/src/main/userDataPath.ts';
import { createImTeammateStage5 } from '../assembly/im-teammate-stage5.ts';
import { createTeammateAddLedger } from './im-teammate-sources.ts';

for (const cut of ['valid', 'revoke-before-write', 'hold-after-commit', 'owner-after-commit']) {
  test('teammate add via the owner ledger: ' + cut, async () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'im-teammate-add-'));
    const occupancy = await acquireHostAdmission(root, { verifyRetirement: async () => {}, fenceDatabases: async () => {} }, true);
    const db = new DatabaseSync(path.join(root, 'fixture.sqlite'));
    try {
      db.exec("CREATE TABLE bots(id TEXT PRIMARY KEY, status TEXT); INSERT INTO bots VALUES ('bot','active')");
      configureUserDataDir(root);
      commitVolatileAppSession('cloud', 'fixture-A', true);
      const ledger = ownerScopedUserDataPath('bot-im-connections.json');
      const rows = () => fs.existsSync(ledger) ? Object.values(JSON.parse(fs.readFileSync(ledger, 'utf8')).connections) : [];
      fs.mkdirSync(path.dirname(ledger), { recursive: true });
      let ownerId = 'fixture-A', holdGeneration = 1;
      const admission = occupancy.admission;
      const checkOwner = () => { admission.assertCurrent(); assert.equal(ownerId, 'fixture-A'); };
      const checkWrite = () => { checkOwner(); assert.equal(holdGeneration, 1); };
      const store = createTeammateAddLedger(checkWrite, checkOwner);
      const entered = Promise.withResolvers();
      const counts = { starts: 0, configs: 0, releases: 0, purges: 0 };
      const status = { kind: 'connected', appId: 'fixture-route' };
      const port = {
        ...store,
        assertWritable: checkWrite,
        readBotStatus: async id => db.prepare('SELECT status FROM bots WHERE id = ?').get(id)?.status,
        identityInUse: () => listBotImConnections().length > 0,
        addRecord(input) {
          const result = store.addRecord(input);
          entered.resolve();
          return result;
        },
        async updateRecord(id, patch) {
          const row = await store.updateRecord(id, patch);
          assert.equal(rows()[0].botContextId, status.appId);
          if (cut === 'hold-after-commit') holdGeneration++;
          if (cut === 'owner-after-commit') ownerId = 'fixture-B';
          return row;
        },
        instantiate() {
          counts.starts++;
          return { kind: 'telegram', im: {
            setConfig: async () => { counts.configs++; return { status }; },
            getStatus: () => status, getConfigState: () => ({ botUsername: 'test', ownerUserId: '42' }),
          } };
        },
        release: async () => { counts.releases++; },
        purgeSecrets: () => { counts.purges++; },
        broadcast() {}, listPayload: () => ({ connections: listBotImConnections() }),
      };
      const { bindings } = createImTeammateStage5({ admission: () => admission, holder: () => ({ ownerId, holdGeneration }), connections: () => port });
      let result;
      await withCrossProcessLock(ledger + '.lock', { label: 'test-ledger', waitMs: 3000 }, async lock => {
        assert.ok(lock.held);
        result = bindings['botImConnection:add']([{ channel: 'telegram', botId: 'bot', token: '123456:fixture_token_for_test_only', ownerUserId: '42' }])
          .then(value => ({ value }), error => ({ error }));
        await entered.promise;
        assert.equal(rows().length, 0);
        if (cut === 'revoke-before-write') admission.release();
      });
      const { value, error } = await result;
      const revoked = cut === 'revoke-before-write';
      if (revoked || cut === 'owner-after-commit') assert.equal(error?.code, revoked ? 'HANDOVER_UNVERIFIED' : 'PRECONDITION_FAILED');
      else assert.equal(value?.connection.botContextId, status.appId);
      assert.equal(rows().length, revoked ? 0 : 1);
      assert.deepEqual(counts, { starts: revoked ? 0 : 1, configs: revoked ? 0 : 1, releases: 0, purges: 0 });
    } finally {
      db.close();
      occupancy.release();
      fs.rmSync(root, { recursive: true, force: true });
    }
  });
}
