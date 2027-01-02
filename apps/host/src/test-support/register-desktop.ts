import { registerHooks } from 'node:module';

export async function registerDesktop(profile: string) {
  const hook = registerHooks({ resolve(specifier, context, next) {
    return next(specifier === 'original-fs' ? 'node:fs' : specifier, context);
  } });
  try {
    const { beginDesktopDevInstance } = await import('../../../desktop/src/main/devStartupStatus.js');
    return await beginDesktopDevInstance({ userDataDir: profile, dbFilePrefix: 'cindy', rootDir: profile, passive: false, isolated: false });
  } finally { hook.deregister(); }
}
