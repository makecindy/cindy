import { inputHandoffQrContent, type InputHandoffQr } from '@cindy/device-link';

export function qrContent(text: string): InputHandoffQr | null {
  return inputHandoffQrContent(text);
}
