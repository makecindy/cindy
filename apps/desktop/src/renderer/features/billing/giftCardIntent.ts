let pendingCode: string | null = null;

export function setPendingGiftCardCode(code: string): void {
  pendingCode = code;
}

export function takePendingGiftCardCode(): string | null {
  const code = pendingCode;
  pendingCode = null;
  return code;
}
