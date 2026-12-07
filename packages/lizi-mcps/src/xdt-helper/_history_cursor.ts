export interface HistoryCursorPayload {
  createdAt: number;
  id: string;
  rowid?: number;
}

export function encodeCursor(payload: HistoryCursorPayload): string {
  const json = JSON.stringify({
    c: payload.createdAt,
    i: payload.id,
    ...(payload.rowid !== undefined ? { r: payload.rowid } : {}),
  });
  return Buffer.from(json, 'utf8').toString('base64url');
}

export function decodeCursor(raw: string | undefined | null): HistoryCursorPayload | null {
  if (!raw || typeof raw !== 'string') return null;
  try {
    const json = Buffer.from(raw, 'base64url').toString('utf8');
    const obj = JSON.parse(json) as { c?: unknown; i?: unknown; r?: unknown };
    if (typeof obj.c !== 'number' || !Number.isFinite(obj.c)) return null;
    if (typeof obj.i !== 'string' || obj.i.length === 0) return null;
    if (obj.r !== undefined && (typeof obj.r !== 'number' || !Number.isSafeInteger(obj.r) || obj.r < 1)) {
      return null;
    }
    return {
      createdAt: obj.c,
      id: obj.i,
      ...(obj.r !== undefined ? { rowid: obj.r } : {}),
    };
  } catch {
    return null;
  }
}
