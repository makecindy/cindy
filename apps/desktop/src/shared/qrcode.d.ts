declare module 'qrcode' {
  interface QRCodeOptions {
    errorCorrectionLevel?: 'L' | 'M' | 'Q' | 'H';
    margin?: number;
    width?: number;
    color?: {
      dark?: string;
      light?: string;
    };
  }

  export function toBuffer(text: string, options: QRCodeOptions): Promise<Buffer>;
  export function toDataURL(text: string, options: QRCodeOptions): Promise<string>;
  export function toDataURL(canvas: HTMLCanvasElement, text: string, options: QRCodeOptions): Promise<string>;
}
