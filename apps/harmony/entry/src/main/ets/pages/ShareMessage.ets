import { common } from '@kit.AbilityKit';
import { UIContext } from '@kit.ArkUI';
import { image } from '@kit.ImageKit';
import fs from '@ohos.file.fs';
import fileUri from '@ohos.file.fileuri';
import systemShare from '@hms.collaboration.systemShare';
import { cleanExpiredShares, newShareImagePath, scheduleShareCleanup } from '../services/nativeMedia';

// Only the message body is captured. Share targets receive a temporary system file grant
// backed by a staging PNG kept during the share retention window and swept afterward.
export async function shareMessageImage(ui: UIContext, control: string): Promise<void> {
  await sharePixels(ui, await ui.getComponentSnapshot().get(control));
}

export async function sharePixels(ui: UIContext, pixels: image.PixelMap, current: () => boolean = () => true): Promise<void> {
  const context = ui.getHostContext() as common.UIAbilityContext;
  await cleanExpiredShares(context).catch(() => {});
  const packer = image.createImagePacker();
  const dir = context.cacheDir + '/attachment-staging';
  const path = newShareImagePath(context);
  let created = false;
  try {
    if (!fs.accessSync(dir)) fs.mkdirSync(dir, true);
    const file = await fs.open(path, fs.OpenMode.CREATE | fs.OpenMode.WRITE_ONLY);
    created = true;
    try { await packer.packToFile(pixels, file.fd, { format: 'image/png', quality: 100 }); }
    finally { await fs.close(file); }
  } catch (error) {
    if (created) await fs.unlink(path).catch(() => {});
    throw error as Error;
  } finally { await packer.release(); await pixels.release(); }
  if (!current()) { await fs.unlink(path).catch(() => {}); return; }
  const data = new systemShare.SharedData({ utd: 'general.png', uri: fileUri.getUriFromPath(path), title: 'Cindy' });
  try {
    await new systemShare.ShareController(data).show(context, {});
  } catch (error) {
    await fs.unlink(path).catch(() => {});
    throw error as Error;
  }
  scheduleShareCleanup(context);
}
