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
  const pasted = await transfer(action, lease, request, check, {
    version: syncPlatform === "darwin" ? native.clipboardVersion?.bind(native) : undefined,
    read: native.readClipboard.bind(native),
    write: native.writeClipboard.bind(native),
  });
  if (pasted)
    return { local: pasted.local, ...clipboardWriteDigests(pasted.json, clipboardDigest, syncPlatform) };
}
