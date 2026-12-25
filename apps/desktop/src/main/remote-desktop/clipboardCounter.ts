import { NativeClipboardCounter } from './nativeClipboardCounter';
import { linuxClipboardVersion } from './linuxClipboard';
import { stopGnomeClipboard } from './linuxGnomeClipboard';

export class ClipboardCounter extends NativeClipboardCounter {
  override stop(): void {
    if (process.platform === 'linux') stopGnomeClipboard();
    super.stop();
  }

  override async read(portable = false): Promise<string> {
    if (process.platform === 'linux') return linuxClipboardVersion();
    return super.read(portable);
  }
}
