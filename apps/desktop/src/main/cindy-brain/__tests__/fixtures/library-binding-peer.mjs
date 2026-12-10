import fs from 'node:fs';
import { createRequire } from 'node:module';
import path from 'node:path';

const require = createRequire(import.meta.url);
const [op, file, managed, defaultBase, ghostId, candidate] = process.argv.slice(2);

const open = fs.promises.open;
let reported = false;
fs.promises.open = async function (target, flags, ...rest) {
  try {
    return await open.call(this, target, flags, ...rest);
  } catch (error) {
    if (!reported && target === `${file}.lock` && flags === 'wx' && error?.code === 'EEXIST') {
      reported = true;
      process.stdout.write('blocked\n');
    }
    throw error;
  }
};

const { LibraryBindingStore } = require('../../libraryBinding.ts');
const store = new LibraryBindingStore({
  getFile: () => file,
  getManagedRoots: () => [managed],
  getDefaultRoot: (id) => path.join(defaultBase, id),
});

if (op === 'ready') {
  await store.markLibraryReady(ghostId);
} else if (op === 'bind') {
  const result = await store.setBinding(ghostId, candidate);
  if (!result.ok) throw new Error(JSON.stringify(result));
} else {
  throw new Error(`unknown op ${op}`);
}
