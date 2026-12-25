import { app } from 'electron';

export function shouldAnnounceFeishuLifecycle(): boolean {
  return app.isPackaged || process.env.XDT_PASSIVE_SHARED_USER_DATA !== '1';
}
