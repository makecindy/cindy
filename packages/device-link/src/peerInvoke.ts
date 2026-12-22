import { REMOTE_DESKTOP_CHANNEL } from "./remoteDesktop.js";
import { FILE_PEER_CHANNEL } from "./filePeer.js";

export function canUsePeerInvoke(channel: string, args: unknown[]): boolean {
  if (args.length !== 1 || !args[0] || typeof args[0] !== "object")
    return false;
  const r = args[0] as Record<string, unknown>;
  if (channel === "file-browser:remote-op")
    return r.op === "listDir" || r.op === "readFile";
  return (
    channel === REMOTE_DESKTOP_CHANNEL &&
    (r.op === "clipboardContent" || (r.op === "desktopFiles" && r.direct === undefined)) &&
    (r.action === "read" || r.action === "write")
  );
}

export function canServePeerInvoke(channel: string, args: unknown[]): boolean {
  return canUsePeerInvoke(channel, args) || (channel === FILE_PEER_CHANNEL && args.length === 1 &&
    !!args[0] && typeof args[0] === 'object' && ((args[0] as { action?: unknown }).action === 'attachment' ||
      ((args[0] as { action?: unknown }).action === 'open' && (args[0] as { range?: unknown }).range !== undefined)));
}
