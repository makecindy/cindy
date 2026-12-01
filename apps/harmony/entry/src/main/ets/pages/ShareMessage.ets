import { common } from '@kit.AbilityKit';
import { UIContext } from '@kit.ArkUI';
import { image } from '@kit.ImageKit';
import fs from '@ohos.file.fs';
import fileUri from '@ohos.file.fileuri';
import util from '@ohos.util';
import systemShare from '@hms.collaboration.systemShare';

// Only the message body is captured. Share targets receive a temporary system file grant.
export async function shareMessageImage(ui: UIContext, control: string): Promise<void> {
  await sharePixels(ui,await ui.getComponentSnapshot().get(control));
}

export async function sharePixels(ui:UIContext,pixels:image.PixelMap,current:() => boolean = () => true):Promise<void> {
  const context = ui.getHostContext() as common.UIAbilityContext;
  const packer = image.createImagePacker();
  const dir = context.cacheDir + '/attachment-staging';
  const path = dir + '/' + util.generateRandomUUID(true) + '.png';
  try {
    if (!fs.accessSync(dir)) fs.mkdirSync(dir,true);
    const file = await fs.open(path, fs.OpenMode.CREATE | fs.OpenMode.WRITE_ONLY);
    try { await packer.packToFile(pixels, file.fd, { format: 'image/png', quality: 100 }); }
    finally { await fs.close(file); }
  } finally { await packer.release(); await pixels.release(); }
  if (!current()) { await fs.unlink(path); return; }
  const data = new systemShare.SharedData({ utd: 'general.png', uri: fileUri.getUriFromPath(path), title: 'Cindy' });
  await new systemShare.ShareController(data).show(context, {});
}
