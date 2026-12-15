export const CHATGPT_APP_URL = 'codex://';

type OpenChatGPTAppDeps<TEvent> = {
  assertTrustedSender: (event: TEvent) => void;
  openExternal: (url: string) => Promise<void>;
};

export async function openChatGPTApp(
  openExternal: (url: string) => Promise<void>,
): Promise<{ success: boolean }> {
  try {
    await openExternal(CHATGPT_APP_URL);
    return { success: true };
  } catch {
    return { success: false };
  }
}

export async function handleOpenChatGPTApp<TEvent>(
  event: TEvent,
  deps: OpenChatGPTAppDeps<TEvent>,
): Promise<{ success: boolean }> {
  deps.assertTrustedSender(event);
  return openChatGPTApp(deps.openExternal);
}
