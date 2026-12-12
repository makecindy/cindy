import { app } from 'electron';

export function isRunningUnderArm64Translation(): boolean {
  if (!app.isPackaged && process.env.XDT_SIMULATE_ARM64_TRANSLATION === '1') return true;
  return app.runningUnderARM64Translation === true;
}
