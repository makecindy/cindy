import { once } from 'node:events';
import { BRAND_IDENTITY } from '@cindy/maker-shared/brand-identity';
import { registerHooks } from 'node:module';
import { authenticatedClientSingleton } from '../../../desktop/src/main/host-cutover-launch.ts';
import { attachUnattendedDesktop } from '../../../desktop/src/main/unattendedDesktop.ts';

const hook = registerHooks({
  resolve(specifier, context, next) { return next(specifier === 'original-fs' ? 'node:fs' : specifier, context); },
});
const { beginDesktopDevInstance } = await import('../../../desktop/src/main/devStartupStatus.ts');
hook.deregister();
const { id, release } = JSON.parse(process.argv[2]);
await attachUnattendedDesktop(id, release, process.env);
const userDataDir = authenticatedClientSingleton(id.profile, process.env);
const cleanup = await beginDesktopDevInstance({
  userDataDir, dbFilePrefix: BRAND_IDENTITY.dbFilePrefix, rootDir: process.cwd(), mode: 'local',
  region: id.region, passive: false, isolated: false, runtime: 'client',
});
try {
  process.send(process.env.CINDY_HOST_INSTANCE);
  await once(process, 'disconnect');
} finally {
  cleanup();
}
