import { app } from 'electron';
import fs from 'node:fs';
import path from 'node:path';

export function writeHostDirectionDrillMarker(): void {
  fs.writeFileSync(path.join(app.getPath('userData'), 'host-direction-drill.json'), '{}');
}
