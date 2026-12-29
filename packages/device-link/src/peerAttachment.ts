import { isValidAttachmentIntegrity } from "./attachmentOssRef.js";

export interface PeerAttachment {
  ticket: string;
  size: number;
  sha256: string;
  mimeType?: string;
  originalName?: string;
}
export const OSS_ATTACHMENT_MAX_BYTES = 2 * 1024 ** 3;
export function canSendPeerAttachment(
  caps: { attachments?: boolean; largeAttachments?: boolean } | null | undefined,
  size: number,
): boolean {
  return (
    !!caps?.attachments &&
    (size <= OSS_ATTACHMENT_MAX_BYTES || !!caps.largeAttachments)
  );
}
const prefix = "cindy-peer-attach://";
export const isPeerAttachmentRef = (value: unknown): value is string =>
  typeof value === "string" && value.startsWith(prefix);
export function parsePeerAttachmentRef(value: string): PeerAttachment | null {
  if (!isPeerAttachmentRef(value) || value.length > 16384) return null;
  try {
    const r = JSON.parse(
      decodeURIComponent(value.slice(prefix.length)),
    ) as PeerAttachment;
    if (
      !r ||
      !/^[a-f0-9-]{36}$/.test(r.ticket) ||
      !isValidAttachmentIntegrity(r) ||
      (r.mimeType !== undefined &&
        (typeof r.mimeType !== "string" ||
          !/^[\w.+-]+\/[\w.+-]+$/.test(r.mimeType))) ||
      (r.originalName !== undefined &&
        (typeof r.originalName !== "string" || r.originalName.length > 1024))
    )
      return null;
    return {
      ticket: r.ticket,
      size: r.size,
      sha256: r.sha256,
      mimeType: r.mimeType,
      originalName: r.originalName,
    };
  } catch {
    return null;
  }
}
export function buildPeerAttachmentRef(value: PeerAttachment): string {
  const result = prefix + encodeURIComponent(JSON.stringify(value));
  if (!parsePeerAttachmentRef(result))
    throw new Error("INVALID_PEER_ATTACHMENT");
  return result;
}

export function peerAttachmentFinishTimeoutMs(size: number): number {
  return 15_000 + Math.ceil(Math.max(0, size) / (20 * 1024 ** 2)) * 1000;
}

export const PEER_ATTACHMENT_STREAM_WINDOW = 3;

export async function uploadPeerAttachment(
  metadata: Omit<PeerAttachment, "ticket">,
  read: (offset: number, length: number) => Promise<string>,
  invoke: (
    request: Record<string, unknown>,
    timeoutMs?: number,
    body?: string,
  ) => Promise<unknown>,
  check: () => void,
  onProgress?: (bytes: number) => void,
  stream = false,
  assertDeliveryCurrent?: () => void,
): Promise<string> {
  let committed = false;
  check();
  const { ticket } = (await invoke({ op: "begin", ...metadata })) as {
    ticket: string;
  };
  if (typeof ticket !== "string" || !/^[a-f0-9-]{36}$/.test(ticket))
    throw new Error("INVALID_PEER_ATTACHMENT");
  const window = stream ? PEER_ATTACHMENT_STREAM_WINDOW : 1;
  const writeTimeoutMs = stream ? 15_000 * window : undefined;
  const inFlight: Promise<number>[] = [];
  let failed = false;
  const settleOldest = async () => {
    const end = await inFlight.shift()!;
    onProgress?.(end);
  };
  try {
    for (let offset = 0; offset < metadata.size; offset += 1024 * 1024) {
      check();
      const end = Math.min(offset + 1024 * 1024, metadata.size);
      const data = await read(offset, end - offset);
      check();
      while (inFlight.length >= window || (failed && inFlight.length))
        await settleOldest();
      if (assertDeliveryCurrent) check();
      const write = (
        stream
          ? invoke({ op: "write", ticket, offset }, writeTimeoutMs, data)
          : invoke({ op: "write", ticket, offset, data })
      ).then(() => end);
      write.catch(() => {
        failed = true;
      });
      inFlight.push(write);
    }
    while (inFlight.length) await settleOldest();
    check();
    await invoke(
      { op: "finish", ticket },
      peerAttachmentFinishTimeoutMs(metadata.size),
    );
    committed = true;
    (assertDeliveryCurrent ?? check)();
    return buildPeerAttachmentRef({ ...metadata, ticket });
  } catch (error) {
    if (!committed || !assertDeliveryCurrent)
      void invoke({ op: "cancel", ticket }).catch(() => {});
    throw error;
  }
}
