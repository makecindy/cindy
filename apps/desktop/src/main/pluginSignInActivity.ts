let active = 0;

export function pluginSignInActive(): boolean {
  return active > 0;
}

export async function duringPluginSignIn<T>(run: () => Promise<T>): Promise<T> {
  active += 1;
  try {
    return await run();
  } finally {
    active -= 1;
  }
}
