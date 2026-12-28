import { common } from '@kit.AbilityKit';
import { UIContext } from '@kit.ArkUI';
import { image } from '@kit.ImageKit';
import fs from '@ohos.file.fs';
import fileUri from '@ohos.file.fileuri';
import systemShare from '@hms.collaboration.systemShare';
import { cleanExpiredShares, newShareImagePath, scheduleShareCleanup } from '../services/nativeMedia';

export async function shareMessageImage(ui: UIContext, control: string,
  label?: (pixels: image.PixelMap, width: number, height: number) => void): Promise<void> {
  const snapshot = ui.getComponentSnapshot();
  const pixels = await snapshot.get(control);
  if (!label) return sharePixels(ui, pixels);
  let labeled: image.PixelMap;
  try {
    const size = (await pixels.getImageInfo()).size;
    labeled = await snapshot.createFromBuilder(() => label(pixels, ui.px2vp(size.width), ui.px2vp(size.height)), 150, true);
  } finally {
    await pixels.release();
  }
  await sharePixels(ui, labeled);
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
