import {
  clipboardWriteDigests,
  transferClipboardContent as transfer,
  type RemoteDesktopRequest,
} from "@cindy/device-link";
import { remotePresentation } from "../../modules/cindy-remote-presentation/src";
import { clipboardDigest } from "./clipboardSync";

export async function transferClipboardContent(
  action: "copy" | "paste",
  lease: string,
  request: <T>(message: RemoteDesktopRequest) => Promise<T>,
  check: () => void,
  syncPlatform?: string,
) {
  const native = remotePresentation;
  if (!native?.readClipboard || !native.writeClipboard)
    throw new Error("CLIPBOARD_UPGRADE");
  let pasted: string | undefined;
  await transfer(action, lease, request, check, {
    read: async () => {
      pasted = await native.readClipboard!();
      return pasted;
    },
    write: native.writeClipboard.bind(native),
  });
  if (pasted && syncPlatform === "darwin")
    return clipboardWriteDigests(pasted, clipboardDigest, syncPlatform);
}
