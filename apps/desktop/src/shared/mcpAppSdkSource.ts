let sourcePromise: Promise<string> | undefined;

async function readMcpAppSdkSource(): Promise<string> {
  try {
    return (await import('@modelcontextprotocol/ext-apps/app-with-deps?raw')).default;
  } catch (error) {
    sourcePromise = undefined;
    throw error;
  }
}

export function loadMcpAppSdkSource(): Promise<string> {
  return sourcePromise ??= readMcpAppSdkSource();
}
