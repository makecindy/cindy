export const CN_PHONE_LENGTH = 11;
export const CN_PHONE_PREFIX = '+86';
const CN_MOBILE_PATTERN = /^1[3-9]\d{9}$/;

export function sanitizeCnPhoneInput(raw: string): string {
  let digits = raw.replace(/\D/g, '');
  if (digits.length > CN_PHONE_LENGTH && digits.startsWith('86')) {
    digits = digits.slice(2);
  }
  return digits.slice(0, CN_PHONE_LENGTH);
}

export function isCompleteCnPhone(digits: string): boolean {
  return CN_MOBILE_PATTERN.test(digits);
}

export function toCnE164(digits: string): string {
  return `${CN_PHONE_PREFIX}${digits}`;
}
