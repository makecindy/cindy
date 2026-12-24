interface KeepAwakeNativeModule {
  activate(tag: string): Promise<unknown>;
  deactivate(tag: string): Promise<unknown>;
}

let nextTag = 0;

async function activate(tag: string): Promise<KeepAwakeNativeModule | null> {
  try {
    const { requireOptionalNativeModule } = await import('expo-modules-core');
    const native = requireOptionalNativeModule<KeepAwakeNativeModule>('ExpoKeepAwake');
    await native?.activate(tag);
    return native;
  } catch {
    return null;
  }
}

export function keepScreenAwake(owner: string): () => void {
  const tag = `${owner}-${++nextTag}`;
  const activation = activate(tag);
  let released = false;
  return () => {
    if (released) return;
    released = true;
    void activation.then((native) => native?.deactivate(tag)).catch(() => undefined);
  };
}
