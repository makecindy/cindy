import { app } from 'electron';
if (process.platform === 'darwin' && !app.isPackaged && process.env.CINDY_PERSONAL_LAUNCH_SERVICES === '1') {
  process.chdir(app.getAppPath());
}
