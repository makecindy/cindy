export function createControlRequestMarker() {
  const PREFIX = '\n<<CINDY_CONTROL_REQUEST_ID:';
  const BARE = '<<CINDY_CONTROL_REQUEST_ID:';
  const SUFFIX = '>>';
  const ID = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;
  const FIELD = 'cindyControlRequestId';

  type MarkerPart = { type?: string; text?: string };
  type MarkerMessage = { role?: string; content?: unknown; [key: string]: unknown };
  type MarkerEvent = { message?: MarkerMessage };

  function read(text: unknown): { requestId: string; text: string } | undefined {
    if (typeof text !== 'string' || !text.endsWith(SUFFIX)) return undefined;
    const index = text.lastIndexOf(PREFIX);
    if (index >= 0) {
      const requestId = text.slice(index + PREFIX.length, -SUFFIX.length);
      return ID.test(requestId) ? { requestId: requestId, text: text.slice(0, index) } : undefined;
    }
    const bare = text.lastIndexOf(BARE);
    if (bare < 0) return undefined;
    const requestId = text.slice(bare + BARE.length, -SUFFIX.length);
    return ID.test(requestId) ? { requestId: requestId, text: text.slice(0, bare) } : undefined;
  }

  function takeFromMessage(message: MarkerMessage | undefined): string | undefined {
    if (!message || message.role !== 'user') return undefined;
    const content = message.content;
    if (typeof content === 'string') {
      const found = read(content);
      if (!found) return undefined;
      message.content = found.text;
      return found.requestId;
    }
    if (Array.isArray(content)) {
      for (let index = content.length - 1; index >= 0; index -= 1) {
        const part = content[index] as MarkerPart | undefined;
        if (!part || part.type !== 'text' || typeof part.text !== 'string') continue;
        const found = read(part.text);
        if (!found) continue;
        part.text = found.text;
        return found.requestId;
      }
    }
    return undefined;
  }

  return {
    token: 'CINDY_CONTROL_REQUEST_ID',
    append(text: string, requestId: unknown): string {
      return typeof text === 'string' && ID.test(String(requestId)) ? text + PREFIX + requestId + SUFFIX : text;
    },
    strip(text: unknown): unknown {
      const found = read(text);
      return found ? found.text : text;
    },
    finalizeEchoMessage(message: MarkerMessage | undefined): MarkerMessage | undefined {
      const requestId = takeFromMessage(message);
      return requestId ? Object.assign({}, message, { [FIELD]: requestId }) : undefined;
    },
    takeFromEvent(event: MarkerEvent | undefined): string | undefined {
      const message = event && event.message;
      if (!message) return undefined;
      const carried = message[FIELD];
      const tagged = typeof carried === 'string' && ID.test(carried) ? carried : undefined;
      const marked = takeFromMessage(message);
      if (tagged) delete message[FIELD];
      return tagged || marked;
    },
  };
}
