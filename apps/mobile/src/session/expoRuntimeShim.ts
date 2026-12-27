const runtime = globalThis as unknown as { expo?: Record<string, unknown> };

if (process.env.NODE_ENV === 'test' && !runtime.expo) {
  runtime.expo = {
    EventEmitter: class {},
    NativeModule: class {},
    SharedObject: class {},
    SharedRef: class {},
    modules: { CindyIncomingShare: {} },
  };
}
