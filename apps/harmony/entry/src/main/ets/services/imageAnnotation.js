import fs from '@ohos.file.fs';
import util from '@ohos.util';
import image from '@ohos.multimedia.image';
import drawing from '@ohos.graphics.drawing';
import { newPreviewAsset } from './nativeMedia';
import { normalizeAnnotationPoint, shouldAppendAnnotationPoint, drawAnnotationStrokes, summarizeAnnotationRegions, ANNOTATION_STROKE_COLOR } from './protocol.generated';

export class AnnotationInk {
  strokes = [];
  active = null;
  baseline = [];
  restore(strokes) {
    this.end();
    this.baseline = strokes || [];
    this.strokes = this.baseline.slice();
  }
  unchanged() {
    return this.strokes.length === this.baseline.length && this.strokes.every((stroke,i) => stroke === this.baseline[i]);
  }
  point(x, y, width, height, start) {
    const p = normalizeAnnotationPoint(x, y, { left: 0, top: 0, width, height });
    if (!p) return;
    if (start) { this.active = {points:[p]}; this.strokes.push(this.active); }
    else if (this.active && shouldAppendAnnotationPoint(this.active,p)) this.active.points.push(p);
  }
  end() { this.active = null; }
  undo() { this.end(); this.strokes.pop(); }
  clear() { this.restore([]); }
  draw(context, width, height) {
    context.clearRect(0,0,width,height);
    drawAnnotationStrokes(context,this.strokes,width,height);
  }
  get length() { return this.strokes.length; }
}

// Replay the shared two-pass pen geometry into the same oriented image pixels used by ArkUI.
function mark(bitmap, strokes, width, height) {
  const canvas = new drawing.Canvas(bitmap);
  const pen = new drawing.Pen();
  pen.setAntiAlias(true); pen.setCapStyle(drawing.CapStyle.ROUND_CAP); pen.setJoinStyle(drawing.JoinStyle.ROUND_JOIN);
  let path;
  drawAnnotationStrokes({
    beginPath() { path = new drawing.Path(); },
    moveTo(x,y) { path.moveTo(x,y); }, lineTo(x,y) { path.lineTo(x,y); },
    stroke() {
      pen.setStrokeWidth(this.lineWidth);
      pen.setColor(this.strokeStyle === ANNOTATION_STROKE_COLOR ? 0xffff3b30 : 0xe6ffffff);
      canvas.attachPen(pen); canvas.drawPath(path); canvas.detachPen();
    }
  },strokes,width,height);
}

export async function preparePicture(ctx, asset, file, ink) {
  const strokes = ink.strokes;
  const raster = strokes.length > 0 || !/^image\/(png|jpeg|webp|gif)$/i.test(file.mimeType || '');
  const name = raster ? (file.name.replace(/\.[^./]+$/, '') || 'image') + (strokes.length ? '-annotated.png' : '.png') : file.name;
  const staged = newPreviewAsset(ctx,name);
  let input, output, source, bitmap, packer;
  try {
    input = await fs.open(asset.url,fs.OpenMode.READ_ONLY);
    output = await fs.open(staged.path,fs.OpenMode.CREATE | fs.OpenMode.WRITE_ONLY);
    if (!raster) await fs.copyFile(input.fd,output.fd);
    else {
      source = image.createImageSource(input.fd);
      const { size } = await source.getImageInfo();
      const scale = Math.min(1, 2048 / Math.max(size.width, size.height));
      const desiredSize = {width:Math.max(1,Math.round(size.width*scale)),height:Math.max(1,Math.round(size.height*scale))};
      bitmap = await source.createPixelMap({editable:true,desiredSize,desiredPixelFormat:image.PixelMapFormat.RGBA_8888});
      const {size: decoded} = await bitmap.getImageInfo();
      if (strokes.length) mark(bitmap,strokes,decoded.width,decoded.height);
      packer = image.createImagePacker();
      await packer.packToFile(bitmap, output.fd, {format:'image/png',quality:100});
    }
    if (!strokes.length && !raster) {
      return {uri:staged.url, name, annotated:file.annotated === true, dispose:staged.dispose};
    }
    let path = file.path;
    // A signed HTTPS URL can expire before a saved draft is reopened. Keep these originals in the scoped private draft.
    if (!path || /^https?:/i.test(path) || /^file:/i.test(path)) {
      const blob = new Uint8Array((await fs.stat(input.fd)).size);
      let offset = 0;
      while (offset < blob.length) {
        const part = new ArrayBuffer(Math.min(262144,blob.length-offset));
        const n = await fs.read(input.fd,part,{offset,length:part.byteLength});
        if (!n) throw new Error('Incomplete image');
        blob.set(new Uint8Array(part,0,n),offset); offset += n;
      }
      path = 'data:' + (file.mimeType?.match(/^image\/[\w.+-]+$/i)?.[0] || 'image/png') + ';base64,' + new util.Base64Helper().encodeToStringSync(blob);
    }
    const annotation = {path, name:file.name, mimeType:file.mimeType || 'image/png', strokes:strokes.slice(), flattened:file.annotated === true};
    return { uri:staged.url, name, annotation, annotated:!!strokes.length || file.annotated === true,
      regions:file.annotated ? undefined : summarizeAnnotationRegions(strokes), dispose:staged.dispose };
  } catch (error) { await staged.dispose(); throw error; }
  finally {
    if (packer) await packer.release();
    if (bitmap) await bitmap.release();
    if (source) await source.release();
    if (output) await fs.close(output);
    if (input) await fs.close(input);
  }
}
