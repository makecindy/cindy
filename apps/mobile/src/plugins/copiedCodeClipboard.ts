import { Platform } from "react-native";
import * as Clipboard from "expo-clipboard";
import { remotePresentation } from "../../modules/cindy-remote-presentation/src";

interface CopiedCode {
  code: string;
  version?: string;
}

const iosVersion = () =>
  remotePresentation?.clipboardVersion?.().catch(() => undefined) ??
  Promise.resolve(undefined);

let pending: Promise<unknown> = Promise.resolve();

function enqueue<T>(operation: () => Promise<T>): Promise<T> {
  const result = pending.then(operation);
  pending = result.catch(() => {});
  return result;
}

export function createCopiedCodeClipboard() {
  let copied: CopiedCode | undefined;
  return {
    copy: (code: string) =>
      enqueue(async () => (copied = await writeCode(code))),
    clear: () =>
      enqueue(async () => {
        const token = copied;
        copied = undefined;
        if (token) await clearCopiedCode(token);
      }),
  };
}

async function writeCode(code: string): Promise<CopiedCode> {
  if (Platform.OS !== "ios") {
    await Clipboard.setStringAsync(code);
    return { code };
  }
  const before = await iosVersion();
  await Clipboard.setStringAsync(code);
  const after = await iosVersion();
  const owned =
    before !== undefined &&
    after !== undefined &&
    Number(after) === Number(before) + 1;
  return owned ? { code, version: after } : { code };
}

async function clearCopiedCode(copied: CopiedCode): Promise<void> {
  if (Platform.OS === "ios") {
    if (copied.version !== undefined)
      await remotePresentation
        ?.syncClipboard?.(JSON.stringify({ text: "" }), copied.version)
        .catch(() => {});
    return;
  }
  if ((await Clipboard.getStringAsync().catch(() => "")) === copied.code)
    await Clipboard.setStringAsync("").catch(() => {});
}
