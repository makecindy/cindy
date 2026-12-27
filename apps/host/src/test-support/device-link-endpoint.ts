import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import type { TestContext } from 'node:test';

export function useDeviceLinkEndpoint(t: TestContext, deviceLinkApiBaseUrl: string) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'cindy-device-link-endpoint-'));
  const manifest = JSON.stringify({ authApiBaseUrl: 'https://auth.example.test', deviceLinkApiBaseUrl });
  fs.writeFileSync(path.join(dir, 'endpoint.json'), manifest);
  fs.writeFileSync(path.join(dir, 'endpoint.global.json'), manifest);
  const previous = process.env.CINDY_HOST_ENDPOINT_DIR;
  process.env.CINDY_HOST_ENDPOINT_DIR = dir;
  t.after(() => {
    if (previous === undefined) delete process.env.CINDY_HOST_ENDPOINT_DIR;
    else process.env.CINDY_HOST_ENDPOINT_DIR = previous;
    fs.rmSync(dir, { recursive: true, force: true });
  });
}
