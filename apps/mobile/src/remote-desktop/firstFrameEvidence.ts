export type FirstFrameMedia = "unknown" | "not-growing" | "receiving" | "decoding";
export type FirstFramePath = "unknown" | "direct" | "relay";
export type FirstFrameEvidence = { path: FirstFramePath; media: FirstFrameMedia };

const MEDIA_ORDER: readonly FirstFrameMedia[] = ["unknown", "not-growing", "receiving", "decoding"];

function mediaFrom(message: Record<string, unknown>): FirstFrameMedia {
  if (typeof message.decodedFps === "number" && message.decodedFps > 0) return "decoding";
  if (typeof message.bytesPerSecond !== "number") return "unknown";
  return message.bytesPerSecond > 0 ? "receiving" : "not-growing";
}

export function createFirstFrameWatch() {
  let attempt: unknown;
  let path: FirstFramePath = "unknown";
  let media: FirstFrameMedia = "unknown";
  return {
    observe(message: Record<string, unknown>) {
      if (message.attemptId !== attempt) {
        attempt = message.attemptId;
        path = media = "unknown";
      }
      if (message.transport === "direct" || message.transport === "relay") path = message.transport;
      const next = mediaFrom(message);
      if (MEDIA_ORDER.indexOf(next) > MEDIA_ORDER.indexOf(media)) media = next;
    },
    read(attemptId: unknown): FirstFrameEvidence {
      return attemptId !== undefined && attemptId === attempt
        ? { path, media }
        : { path: "unknown", media: "unknown" };
    },
  };
}
