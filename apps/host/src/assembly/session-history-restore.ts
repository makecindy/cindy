import { captureDomainAdmission, type DomainAdmissionLease } from './domain-admission.js';
import { runRewindAtHead } from '../agent/rewind-command.js';
import { writeNativeRewindPoint } from '../agent/m10/nativeRewindPoint.js';
import { bindHistoryRoot, digestHistoryBytes } from '../../../desktop/src/main/turn-change-set/workspaceHistoryWriteCore.js';
import { applyTurnChangeSetAction } from '../../../desktop/src/main/turn-change-set/store.js';
import { getCurrentDbClientSnapshot } from '../../../desktop/src/main/localDb/client/current.js';
import { getUserDataDir } from '../../../desktop/src/main/userDataPath.js';
import path from 'node:path';
import { lstatSync, realpathSync } from 'node:fs';
import { readRewindHistoryState, tx } from '../../../desktop/src/main/localDb/worker/opHandlers/tx.js';

export function bindSessionHistoryRestore(profile: string, lease: DomainAdmissionLease, assertOwner: () => void) {
  const assertLease = captureDomainAdmission(profile, lease);
  const profileRoot = bindHistoryRoot(profile);
  const check = () => { assertOwner(); assertLease(); profileRoot.check(); };
  return {
    applyRecorded(sessionId: string, id: string, action: 'undo' | 'reapply', assertPhysicalWorkspaceExclusive: () => void) {
      const snapshot = getCurrentDbClientSnapshot();
      const assertWrite = () => {
        check();
        if (!snapshot || snapshot !== getCurrentDbClientSnapshot() || realpathSync.native(getUserDataDir()) !== lease.profile)
          throw new Error('History account changed');
        assertPhysicalWorkspaceExclusive();
      };
      assertWrite();
      return applyTurnChangeSetAction(sessionId, id, action, undefined, undefined, assertWrite);
    },
    rewind<S>(request: Omit<Parameters<typeof runRewindAtHead<S>>[0], 'records' | 'record' | 'effects'> & {
      effects: Omit<Parameters<typeof runRewindAtHead<S>>[0]['effects'], 'commit' | 'historyState'>;
    }, drain: () => Promise<void>) {
      check();
      const snapshot = getCurrentDbClientSnapshot();
      if (!snapshot?.client.withMemberDatabase) throw new Error('Original history database unavailable');
      const withDatabase = snapshot.client.withMemberDatabase.bind(snapshot.client);
      const filename = withDatabase(db => db.name);
      const relative = path.relative(lease.profile, filename);
      if (!relative || relative === '..' || relative.startsWith('..' + path.sep) || path.isAbsolute(relative))
        throw new Error('Rewind database is outside the profile');
      const original = lstatSync(filename, { bigint: true });
      const assertWriter = () => {
        check();
        request.authority.assertWriter();
        if (snapshot !== getCurrentDbClientSnapshot()) throw new Error('Rewind database owner changed');
        const current = lstatSync(filename, { bigint: true });
        if (!current.isFile() || current.nlink !== 1n || !current.ino || current.dev !== original.dev || current.ino !== original.ino)
          throw new Error('Rewind database changed');
      };
      assertWriter();
      const record = path.join(path.dirname(relative), '.rewind-' + digestHistoryBytes(JSON.stringify([relative, request.args.sessionId])));
      return runRewindAtHead({
        ...request, records: bindHistoryRoot(profile), record,
        authority: { ...request.authority, assertWriter },
        effects: { ...request.effects, historyState: ({ anchor, clear, requireLatestUser }) =>
          withDatabase(database => readRewindHistoryState(database, { ...anchor, clear, requireLatestUser })),
        async commit({ nativeRewindPoint, ...args }, beforeCommit) {
          return withDatabase(database => database.transaction(() => {
            const ids = tx(database, { name: 'rewind.commit', args }, beforeCommit) as string[];
            if (nativeRewindPoint) writeNativeRewindPoint(database, args.targetMessageId!, nativeRewindPoint);
            return ids;
          }).immediate());
        } },
      }, drain);
    },
  };
}
