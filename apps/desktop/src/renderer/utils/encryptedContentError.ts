export function isInvalidEncryptedContentError(message: string | null | undefined): boolean {
  return /invalid_encrypted_content|invalid-argument[\s\S]{0,160}encrypted_content|could not decrypt(?: the provided)? encrypted_content|encrypted content could not be (?:decrypted|verified|parsed)/i.test(message ?? '');
}
