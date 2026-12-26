import atlasUrl from './assets/snow-rim-six.png';

export const SNOW_KEYFRAME_TIMES = [0, 18, 36, 54, 76, 94, 112] as const;
export const SNOW_TOTAL_SECONDS = 112;
const W = 512, H = 66, STRIDE = W * 4;
type Plate = { source: Uint8ClampedArray; depth: Uint8Array };
type Atlas = { image: HTMLCanvasElement; plates: Plate[] };
function snowGrain(x: number, spacing: number, seed: number) {
  const at = x / spacing, index = Math.floor(at), fraction = at - index;
  const sample = (n: number) => { const value = Math.sin(n * 127.1 + seed) * 43758.5453; return value - Math.floor(value); };
  const blend = fraction * fraction * (3 - 2 * fraction);
  return sample(index) * (1 - blend) + sample(index + 1) * blend;
}
let loading: Promise<Atlas> | undefined;
export function loadSnowAtlas(): Promise<Atlas> {
  if (!loading) loading = (async () => {
    const image = new Image(); image.src = atlasUrl; await image.decode();
    if (image.naturalWidth !== W || image.naturalHeight !== H * 6) throw Error('Invalid snow atlas dimensions');
    const c = document.createElement('canvas'); c.width = W; c.height = H * 6;
    const ctx = c.getContext('2d', { willReadFrequently: true }); if (!ctx) throw Error('Snow atlas canvas unavailable');
    ctx.drawImage(image, 0, 0);
    const original = ctx.getImageData(0, H * 5, W, H).data;
    ctx.clearRect(0, 0, W, H * 6);
    for (let x = 0; x < W; x++) {
      const sourceX = Math.max(24, Math.min(W - 25, x));
      let top = 0;
      while (top < H && original[top * STRIDE + sourceX * 4 + 3] < 9) top++;
      if (top === H) continue;
      const height = 27 + 12 * snowGrain(x, 11, 7) + 6 * snowGrain(x, 4, 29);
      if (height <= 0) continue;
      for (let k = 0; k < 6; k++) {
        ctx.drawImage(image, sourceX, k * H + top, 1, H - top, x, (k + 1) * H - height, 1, height);
      }
    }
    const plates: Plate[] = [{source: new Uint8ClampedArray(W * H * 4), depth: new Uint8Array(W)}];
    for (let k = 0; k < 6; k++) {
      const plate = ctx.getImageData(0, H * k, W, H);
      const source = plate.data, depth = new Uint8Array(W);
      for (let x = 0; x < W; x++) {
        const edge = Math.min(x, W - 1 - x);
        if (edge >= 34) continue;
        let y = H - 1;
        while (y >= 0 && source[y * STRIDE + x * 4 + 3] < 96) y--;
        if (y < 0) continue;
        const pixel = y * STRIDE + x * 4;
        const fill = Math.min(1, (34 - edge) / 12);
        for (let row = y + 1; row < H; row++) {
          const dest = row * STRIDE + x * 4;
          source.copyWithin(dest, pixel, pixel + 3);
          source[dest + 3] = Math.max(source[dest + 3], source[pixel + 3] * fill);
        }
      }
      ctx.putImageData(plate, 0, H * k);
      for (let i=0;i<source.length;i+=4) { const alpha=source[i+3]/255; for(let j=0;j<3;j++) source[i+j]*=alpha; }
      for (let x=0;x<W;x++) for(let y=0;y<H;y++) if(source[y*STRIDE+4*x+3]) {depth[x]=H-y;break;}
      plates.push({source,depth});
    }
    return { image: c, plates };
  })().catch(err => { loading=undefined; throw err; });
  return loading;
}

export function makeSnowPainter(atlas: Atlas) {
  const stage = document.createElement('canvas'); stage.width=W;stage.height=H;
  const stageCtx=stage.getContext('2d'); if (!stageCtx) throw Error('Snow painter unavailable');
  const frame=stageCtx.createImageData(W,H), out=frame.data;
  return (ctx: CanvasRenderingContext2D, w:number, h:number, sec:number, cornerRadius = 0, skim = 0) => {
    ctx.clearRect(0,0,w,h);
    if (sec<=0 || !w || !h) return;
    const t=Math.min(sec,SNOW_TOTAL_SECONDS);
    let k=0; while(k<5 && t>SNOW_KEYFRAME_TIMES[k+1]) k++;
    const f=(t-SNOW_KEYFRAME_TIMES[k])/(SNOW_KEYFRAME_TIMES[k+1]-SNOW_KEYFRAME_TIMES[k]);
    const s=f*f*(3-2*f), a=atlas.plates[k], b=atlas.plates[k+1]; out.fill(0);
    const drawRim = (source: CanvasImageSource, sourceY: number) => {
      const corner = Math.min(cornerRadius, w / 4);
      const inset = corner ? corner + 1 : 0;
      const base = h - (corner ? 5 : 0);
      const rise = base * (1 - skim);
      const tip = (column: number, mirror: boolean) => {
        const depth = (a.depth[column] * (1 - s) + b.depth[column] * s) * rise / H;
        if (!depth || !corner) return;
        const maxDrop = Math.min(corner, h - base);
        const reach = Math.min(corner * .83, Math.sqrt(maxDrop * (2 * corner - maxDrop)));
        ctx.save();
        if (mirror) { ctx.translate(w, 0); ctx.scale(-1, 1); }
        const steps = Math.ceil(reach * Math.abs(ctx.getTransform().a));
        for (let k = 0; k < steps; k++) {
          const u = (k + .5) / steps, dx = reach * (1 - u);
          const bottom = base + corner - Math.sqrt(corner * corner - dx * dx);
          const height = rise * Math.sqrt(1 - (1 - u) ** 2);
          ctx.drawImage(source, column, sourceY, 1, H, inset - reach + k * reach / steps,
            bottom - height, reach / steps + .5, height);
        }
        ctx.restore();
      };
      tip(0, false);
      tip(W - 1, true);
      ctx.drawImage(source, 0, sourceY, W, H, inset, base - rise, w - 2 * inset, rise);
    };
    if(f===1) { drawRim(atlas.image,k*H);return; }
    for(let x=0;x<W;x++) {
      const ha=a.depth[x], hb=b.depth[x], d=ha+(hb-ha)*s;
      if(d<.001) continue;
      const mix=ha && hb ? s : hb ? 1 : 0;
      for(let j=0;j<Math.ceil(d);j++) {
        const coverage=Math.min(1,d-j), u=(j+coverage*.5)/d;
        const ya=Math.max(0,Math.min(H-1,H-.5-u*ha)), yb=Math.max(0,Math.min(H-1,H-.5-u*hb));
        const ai=(ya|0)*STRIDE+4*x, bi=(yb|0)*STRIDE+4*x, af=ya%1, bf=yb%1;
        const an=Math.min(ai+STRIDE,(H-1)*STRIDE+4*x), bn=Math.min(bi+STRIDE,(H-1)*STRIDE+4*x);
        const wa=(1-af)*(1-mix), wb=af*(1-mix), wc=(1-bf)*mix, wd=bf*mix;
        const ap=a.source, bp=b.source, o=(H-j-1)*STRIDE+4*x;
        const alpha=ap[ai+3]*wa+ap[an+3]*wb+bp[bi+3]*wc+bp[bn+3]*wd;
        if(alpha<.01)continue;
        out[o+3]=alpha*coverage;
        for(let ch=0;ch<3;ch++)out[o+ch]=(ap[ai+ch]*wa+ap[an+ch]*wb+bp[bi+ch]*wc+bp[bn+ch]*wd)*255/alpha;
      }
    }
    stageCtx.putImageData(frame,0,0); drawRim(stage,0);
  };
}
