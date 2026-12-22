export async function sendTextChunks(
  chunks: readonly string[],
  send: (chunk: string, index: number) => Promise<unknown>,
): Promise<void> {
  for (const [index, chunk] of chunks.entries()) {
    try {
      await send(chunk, index);
    } catch (cause) {
      if (index === 0) throw cause;
      throw Object.assign(
        new Error("Message delivery was partially interrupted; check the chat before retrying.", { cause }),
        { code: "DELIVERY_UNKNOWN" },
      );
    }
  }
}
