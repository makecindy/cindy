import path from 'node:path';
import { LibraryBindingStore } from '../../../../desktop/src/main/cindy-brain/libraryBinding.ts';
import { createLibraryDrainEndpoint } from '../../../../desktop/src/main/cindy-brain/libraryDrain.ts';
import { LibraryOperationStore } from '../../../../desktop/src/main/localDb/libraryOperationStore.ts';
import { beginLibraryRecovery, discoverLibraryRecovery } from '../../../../desktop/src/main/cindy-brain/libraryRecovery.ts';

const [root, phase] = process.argv.slice(2);
const writer = { ownerId: 'owner', contentRoot: root!, generation: 7 };
const paths = {
  bindingFile: path.join(root!,'old-bindings.json'),
  reattachFile: path.join(root!,'reattach.json'),
  defaultRoot: (id: string) => path.join(root!,'library',id),
  stagingRoot: (id: string) => path.join(root!,'staging',id),
  trashRoot: path.join(root!,'trash'),
};
const unused = (): never => { throw new Error('Unexpected slot access'); };
const endpoint = () => createLibraryDrainEndpoint({
  getGhost: () => null, getDefaultRoot: paths.defaultRoot, captureOwnerScope: () => 'owner',
  bindingStore: new LibraryBindingStore({ getFile: () => paths.bindingFile, getDefaultRoot: paths.defaultRoot,
    getManagedRoots: () => [] }), createVault: unused, createSqlService: unused, workerScriptPath: unused,
  betterSqliteModulePath: unused,
}, generation => generation === writer.generation);

class InterruptedStore extends LibraryOperationStore {
  override publish(...args: Parameters<LibraryOperationStore['publish']>) {
    if (phase === 'before') process.kill(process.pid,'SIGKILL');
    super.publish(...args);
    if (phase === 'after') process.kill(process.pid,'SIGKILL');
  }
}
const operations = new InterruptedStore(path.join(root!,'receipts.db'),'owner',() => ({ owner: 'owner', generation: 7 }));
const deps = { ...paths, writer, operations, currentWriter: () => writer,
  records: () => ['previous-painter','new-painter'].map(id => ({ instanceKey: id, contentRelId: id })),
  desktop: endpoint(), host: endpoint() };
const transaction = beginLibraryRecovery(deps,await discoverLibraryRecovery(deps));
if (!transaction) throw new Error('Fixture could not acquire the two installation locks');
await transaction.finish();
throw new Error('Fixture did not interrupt the writer');
