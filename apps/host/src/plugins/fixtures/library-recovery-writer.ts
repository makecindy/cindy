import path from 'node:path';
import fs, { writeSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { LibraryBindingStore } from '../../../../desktop/src/main/cindy-brain/libraryBinding.ts';
import { createLibraryDrainEndpoint } from '../../../../desktop/src/main/cindy-brain/libraryDrain.ts';
import { LibraryOperationStore } from '../../../../desktop/src/main/localDb/libraryOperationStore.ts';
import { beginLibraryRecovery, discoverLibraryRecovery, readLibraryDirectoryIdentity } from '../../../../desktop/src/main/cindy-brain/libraryRecovery.ts';

export function fixtureIdentityKey(identity: { dev: bigint; ino: bigint }): string {
  return identity.dev.toString() + ':' + identity.ino.toString();
}

export function fixtureIdentityReader(keys: readonly string[]): typeof readLibraryDirectoryIdentity {
  if (!keys.length) return readLibraryDirectoryIdentity;
  return async dir => {
    const identity = await readLibraryDirectoryIdentity(dir);
    if (!identity) return null;
    const index = keys.indexOf(fixtureIdentityKey(identity));
    return index === -1 ? { ...identity, dev: identity.dev + 1n } : { dev: 0n, ino: BigInt(index + 1) };
  };
}

async function run(root: string, phase: string, keys: string[]) {
  const writer = { ownerId: 'owner', contentRoot: root, generation: 7 };
  const paths = {
    bindingFile: path.join(root,'old-bindings.json'),
    reattachFile: path.join(root,'reattach.json'),
    defaultRoot: (id: string) => path.join(root,'library',id),
    stagingRoot: (id: string) => path.join(root,'staging',id),
    trashRoot: path.join(root,'trash'),
  };
  const captureOwnerScope = () => 'local:owner:7';
  const unused = (): never => { throw new Error('Unexpected slot access'); };
  const endpoint = () => createLibraryDrainEndpoint({
    getGhost: () => null, getDefaultRoot: paths.defaultRoot, captureOwnerScope,
    bindingStore: new LibraryBindingStore({ getFile: () => paths.bindingFile, getDefaultRoot: paths.defaultRoot,
      getManagedRoots: () => [] }), createVault: unused, createSqlService: unused, workerScriptPath: unused,
    betterSqliteModulePath: unused,
  }, generation => generation === writer.generation);
  const interrupt = () => {
    writeSync(process.stderr.fd, 'fixture interrupted ' + phase + ' publication\n');
    process.kill(process.pid,'SIGKILL');
  };
  if (phase === 'rename') {
    const rename = fs.promises.rename;
    fs.promises.rename = async (from,to) => {
      if (to === path.join(root,'custom','new-painter')) interrupt();
      return rename(from,to);
    };
  }
  class InterruptedStore extends LibraryOperationStore {
    override publish(...args: Parameters<LibraryOperationStore['publish']>) {
      if (phase === 'before') interrupt();
      super.publish(...args);
      if (phase === 'after') interrupt();
    }
  }
  using operations = new InterruptedStore(path.join(root,'receipts.db'),'owner',() => ({ owner: 'owner', generation: 7 }));
  const deps = { ...paths, writer, operations, currentWriter: () => writer, captureOwnerScope,
    records: () => ['previous-painter','new-painter'].map(id => ({ instanceKey: id, contentRelId: id })),
    desktop: endpoint(), host: endpoint(), readIdentity: fixtureIdentityReader(keys) };
  const transaction = beginLibraryRecovery(deps,await discoverLibraryRecovery(deps));
  if (!transaction) throw new Error('Fixture could not acquire the two installation locks');
  await transaction.finish();
  throw new Error('Fixture did not interrupt the writer');
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  const [root, phase, ...keys] = process.argv.slice(2);
  await run(root!, phase!, keys);
}
