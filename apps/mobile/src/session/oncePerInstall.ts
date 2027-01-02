const SWEPT = '1';

interface OncePerInstallStorage {
  getItem(key: string): Promise<string | null>;
  setItem(key: string, value: string): Promise<void>;
}

export async function oncePerInstall(
  storage: OncePerInstallStorage,
  markerKey: string,
  sweep: () => Promise<boolean | void>,
): Promise<void> {
  if ((await storage.getItem(markerKey)) === SWEPT) return;
  if ((await sweep()) === false) return;
  await storage.setItem(markerKey, SWEPT);
}
