import fs from 'node:fs';
import {
  createCrossRegionMarkerStore, nodeCrossRegionMarkerFs, type CrossRegion,
} from '../../../desktop/src/main/device-link/providerShareCrossRegionCore.js';

const [file, stage, account, region] = process.argv.slice(2);
const hang = () => new Promise<void>(() => {});
const announce = () => process.send!('mid-write');
const store = createCrossRegionMarkerStore({
  file: () => file,
  preserve: true,
  fs: {
    ...nodeCrossRegionMarkerFs,
    writeFile: stage === 'half-written'
      ? async (target, text) => { fs.writeFileSync(target, text.slice(0, Math.floor(text.length / 2))); announce(); await hang(); }
      : nodeCrossRegionMarkerFs.writeFile,
    rename: stage === 'before-rename'
      ? async () => { announce(); await hang(); }
      : nodeCrossRegionMarkerFs.rename,
  },
});
void store.write(account, region as CrossRegion, true).then(() => process.exit(0), () => process.exit(2));
