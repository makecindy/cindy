import { open, writeFile } from 'node:fs/promises';
import { createHash } from 'node:crypto';
import path from 'node:path';
import { pathToFileURL } from 'node:url';

export async function readPackageIdentity(packageDir) {
  const files = {};
  for (const [name, rel] of [['executable','Cindy.exe'],['asar','resources/app.asar']]) {
    const handle = await open(path.join(packageDir,rel),'r');
    try {
      const before = await handle.stat({ bigint:true });
      const hash = createHash('sha256');
      for await (const chunk of handle.createReadStream({autoClose:false})) hash.update(chunk);
      const after = await handle.stat({ bigint:true });
      if (before.size !== after.size || before.mtimeNs !== after.mtimeNs) throw new Error('Package changed while reading');
      files[name] = { bytes:Number(after.size), sha256:hash.digest('hex') };
    } finally { await handle.close(); }
  }
  return {files, sourceRevision:null, buildSourceDigest:null};
}
if (process.argv[1] && pathToFileURL(path.resolve(process.argv[1])).href === import.meta.url) {
  const [dir,out] = process.argv.slice(2);
  await writeFile(out,JSON.stringify(await readPackageIdentity(dir),null,2),{flag:'wx'});
}
