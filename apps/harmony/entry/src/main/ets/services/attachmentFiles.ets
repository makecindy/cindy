import fs from '@ohos.file.fs';
import fileUri from '@ohos.file.fileuri';
import picker from '@ohos.file.picker';
import photo from '@ohos.file.photoAccessHelper';
import util from '@ohos.util';
import utd from '@ohos.data.uniformTypeDescriptor';
import systemShare from '@hms.collaboration.systemShare';
import { common } from '@kit.AbilityKit';
import { filePreview } from '@kit.PreviewKit';
import { MediaInfo, PreviewAsset } from './workspace';
import { stageFilePreview, downloadFilePreview } from './nativeMedia';

export async function originalAsset(context: common.UIAbilityContext, file: MediaInfo, source: string,
  cancel: (abort: () => void) => void): Promise<PreviewAsset> {
  if (source.startsWith('file://')) return { url: source, path: new fileUri.FileUri(source).path };
  if (/^data:(?:image\/[\w.+-]+|application\/octet-stream);base64,/i.test(source)) {
    return stageFilePreview(context, file.name, source.slice(source.indexOf(',') + 1));
  }
  if (source.startsWith('https://')) return downloadFilePreview(context, file.name, source, file.size || undefined, cancel);
  throw new Error('INVALID_PREVIEW');
}

export async function shortText(asset: PreviewAsset): Promise<string> {
  const stream = await fs.open(asset.url, fs.OpenMode.READ_ONLY);
  try {
    const bytes = new ArrayBuffer(64 * 1024);
    const length = await fs.read(stream.fd, bytes);
    return util.TextDecoder.create('utf-8').decodeToString(new Uint8Array(bytes, 0, length));
  } finally { await fs.close(stream); }
}

export async function useOriginal(context: common.UIAbilityContext, file: MediaInfo, asset: PreviewAsset, action: string): Promise<void> {
  const name = (file.name.split(/[\\/]/).pop() || 'attachment').replace(/[\u0000-\u001f]/g, '').slice(0, 190) || 'attachment';
  if (action === 'open') {
    await filePreview.openPreview(context, { uri: asset.url, title: name, mimeType: file.mimeType || '' });
    return;
  }
  const ext = name.match(/\.([a-z0-9]{1,10})$/i)?.[1] || '';
  if (action === 'share') {
    const type = (ext && utd.getUniformDataTypeByFilenameExtension('.' + ext)) ||
      (file.mimeType && utd.getUniformDataTypeByMIMEType(file.mimeType)) || 'general.file';
    const data = new systemShare.SharedData({ utd: type, uri: asset.url, title: name });
    await new systemShare.ShareController(data).show(context, {});
    return;
  }
  let targets: string[];
  if (file.mimeType?.startsWith('image/') && /^(png|jpe?g|webp|gif|heic|bmp)$/i.test(ext)) {
    targets = await photo.getPhotoAccessHelper(context).showAssetsCreationDialog([asset.url],
      [{ title: name.slice(0, -(ext.length + 1)), fileNameExtension: ext, photoType: photo.PhotoType.IMAGE }]);
  } else {
    targets = await new picker.DocumentViewPicker(context).save({ newFileNames: [name] });
  }
  if (!targets?.length) return;
  const input = await fs.open(asset.url, fs.OpenMode.READ_ONLY);
  try {
    const output = await fs.open(targets[0], fs.OpenMode.WRITE_ONLY);
    try { await fs.copyFile(input.fd, output.fd); } finally { await fs.close(output); }
  } finally { await fs.close(input); }
}
