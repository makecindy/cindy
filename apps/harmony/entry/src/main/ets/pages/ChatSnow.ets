import { common, ConfigurationConstant } from '@kit.AbilityKit';
import { displaySync } from '@kit.ArkGraphics2D';
import { createSnowFlakes, sampleSnowFlake, SnowArtKind, SnowFlake, SnowScene } from '../services/chatSnow';

function drawSnowLobe(
  ctx: OffscreenCanvasRenderingContext2D,
  x: number,
  y: number,
  radius: number,
  dark: boolean,
  fog: boolean,
  edgeRgb: string
): void {
  const grad = ctx.createRadialGradient(x, y, 0, x, y, radius);
  grad.addColorStop(0, 'rgba(255,255,255,1)');
  if (dark) {
    grad.addColorStop(fog ? 0.19 : 0.43, 'rgba(255,255,255,1)');
  } else {
    grad.addColorStop(fog ? 0.19 : 0.43, fog ? 'rgba(65,124,221,0.72)' : 'rgba(65,124,221,0.96)');
  }
  grad.addColorStop(fog ? 0.44 : 0.65, `rgba(${edgeRgb},0.38)`);
  grad.addColorStop(1, `rgba(${edgeRgb},0)`);
  ctx.fillStyle = grad;
  ctx.beginPath();
  ctx.arc(x, y, radius, 0, Math.PI * 2);
  ctx.fill();
}

function createSnowSprite(art: SnowArtKind, dark: boolean): ImageBitmap {
  const off = new OffscreenCanvas(48, 48);
  const ctx = off.getContext('2d', new RenderingContextSettings(true));
  ctx.translate(24, 24);
  const edgeRgb = dark ? '255,255,255' : '65,124,221';
  if (art === 'crystal') {
    ctx.lineCap = 'round';
    ctx.lineJoin = 'round';
    const traceArms = (): void => {
      ctx.beginPath();
      for (let arm = 0; arm < 6; arm++) {
        const angle = (arm * Math.PI) / 3;
        const cos = Math.cos(angle);
        const sin = Math.sin(angle);
        ctx.moveTo(0, 0);
        ctx.lineTo(-20 * sin, 20 * cos);
        ctx.moveTo(-5 * cos - 15 * sin, -5 * sin + 15 * cos);
        ctx.lineTo(-10 * sin, 10 * cos);
        ctx.lineTo(5 * cos - 15 * sin, 5 * sin + 15 * cos);
      }
    };
    traceArms();
    ctx.strokeStyle = `rgba(${edgeRgb},0.68)`;
    ctx.lineWidth = 5;
    ctx.stroke();
    traceArms();
    ctx.strokeStyle = dark ? 'rgba(255,255,255,0.94)' : 'rgba(255,255,255,0.7)';
    ctx.lineWidth = 2.5;
    ctx.stroke();
    return off.transferToImageBitmap();
  }
  const fog = art === 'haze';
  if (art === 'tuft') {
    drawSnowLobe(ctx, -6, 2, 16, dark, fog, edgeRgb);
    drawSnowLobe(ctx, 7, -4, 14, dark, fog, edgeRgb);
    drawSnowLobe(ctx, 4, 6, 13, dark, fog, edgeRgb);
  } else {
    drawSnowLobe(ctx, 0, 0, 24, dark, fog, edgeRgb);
  }
  return off.transferToImageBitmap();
}

@Component
struct SnowCanvas {
  scene: SnowScene = 'field';
  @Prop @Watch('syncLoop') active: boolean = true;
  @StorageProp('appInForeground') @Watch('syncLoop') private foreground: boolean = true;
  @StorageProp('displayMode') @Watch('themeChanged') private displayMode: string = 'system';
  private ctx: CanvasRenderingContext2D = new CanvasRenderingContext2D(new RenderingContextSettings(true));
  private ready: boolean = false;
  private widthVp: number = 0;
  private heightVp: number = 0;
  private dark: boolean = false;
  private flakes: SnowFlake[] = [];
  private sprites: Map<SnowArtKind, ImageBitmap> = new Map();
  private spriteDark: boolean | undefined = undefined;
  private sync?: displaySync.DisplaySync;
  private running: boolean = false;
  private startNs: number = -1;
  private onFrame = (info: displaySync.IntervalInfo): void => {
    this.paint(info.timestamp);
  };

  aboutToAppear(): void {
    this.readDark();
  }

  aboutToDisappear(): void {
    this.stopLoop();
    this.disposeSprites();
  }

  onWillApplyTheme(): void {
    this.themeChanged();
  }

  private readDark(): boolean {
    const ctx = this.getUIContext().getHostContext() as common.UIAbilityContext | undefined;
    const isDark = ctx?.config?.colorMode === ConfigurationConstant.ColorMode.COLOR_MODE_DARK;
    this.dark = !!isDark;
    return this.dark;
  }

  private themeChanged(): void {
    const prev = this.dark;
    this.readDark();
    if (prev !== this.dark) {
      this.disposeSprites();
      if (this.ready && this.active && this.foreground) this.ensureSprites();
    }
  }

  private disposeSprites(): void {
    this.sprites.forEach((bmp: ImageBitmap) => {
      try { bmp.close(); } catch {}
    });
    this.sprites.clear();
    this.spriteDark = undefined;
  }

  private ensureSprites(): void {
    if (this.spriteDark === this.dark && this.sprites.size === 4) return;
    this.disposeSprites();
    const kinds: SnowArtKind[] = ['powder', 'tuft', 'crystal', 'haze'];
    for (const kind of kinds) {
      this.sprites.set(kind, createSnowSprite(kind, this.dark));
    }
    this.spriteDark = this.dark;
  }

  private rebuildFlakes(): void {
    if (this.widthVp > 0 && this.heightVp > 0) {
      this.flakes = createSnowFlakes(this.scene, this.widthVp, this.heightVp, false);
    } else {
      this.flakes = [];
    }
  }

  private syncLoop(): void {
    const shouldRun = this.ready && this.active && this.foreground && this.widthVp > 0 && this.heightVp > 0;
    if (shouldRun) {
      this.ensureSprites();
      if (!this.flakes.length) this.rebuildFlakes();
      if (!this.running) {
        this.startNs = -1;
        if (!this.sync) {
          this.sync = displaySync.create();
          this.sync.setExpectedFrameRateRange({ expected: 60, min: 15, max: 60 });
          this.sync.on('frame', this.onFrame);
        }
        this.running = true;
        this.sync.start();
      }
    } else {
      this.stopLoop();
      if (this.ready && this.widthVp > 0 && this.heightVp > 0) {
        this.ctx.clearRect(0, 0, this.widthVp, this.heightVp);
      }
    }
  }

  private stopLoop(): void {
    if (this.sync && this.running) {
      try { this.sync.stop(); } catch {}
    }
    this.running = false;
    if (this.sync) {
      try { this.sync.off('frame', this.onFrame); } catch {}
      this.sync = undefined;
    }
  }

  private paint(timestampNs: number): void {
    if (!this.ready || !this.running || this.widthVp <= 0 || this.heightVp <= 0) return;
    if (this.startNs < 0) this.startNs = timestampNs;
    const elapsedSec = Math.max(0, (timestampNs - this.startNs) / 1000000000);
    const ctx = this.ctx;
    ctx.clearRect(0, 0, this.widthVp, this.heightVp);
    for (let i = 0; i < this.flakes.length; i++) {
      const flake = this.flakes[i];
      const sample = sampleSnowFlake(flake, elapsedSec, this.dark);
      if (sample.opacity <= 0.005) continue;
      const sprite = this.sprites.get(flake.art);
      if (!sprite) continue;
      const half = flake.side * 0.5;
      ctx.save();
      ctx.globalAlpha = sample.opacity;
      ctx.translate(sample.x, sample.y);
      ctx.rotate(sample.rotation);
      ctx.drawImage(sprite, -half, -half, flake.side, flake.side);
      ctx.restore();
    }
  }

  build() {
    Canvas(this.ctx)
      .width('100%')
      .height('100%')
      .hitTestBehavior(HitTestMode.None)
      .accessibilityLevel('no-hide-descendants')
      .onReady(() => {
        this.ready = true;
        this.widthVp = this.ctx.width;
        this.heightVp = this.ctx.height;
        this.rebuildFlakes();
        this.syncLoop();
      })
      .onAreaChange((_old: Area, area: Area) => {
        const w = Math.ceil(Number(area.width));
        const h = Math.ceil(Number(area.height));
        if (w > 0 && h > 0 && (Math.abs(w - this.widthVp) >= 2 || Math.abs(h - this.heightVp) >= 2)) {
          this.widthVp = w;
          this.heightVp = h;
          this.rebuildFlakes();
          this.syncLoop();
        }
      })
  }
}

@Component
export struct ChatSnowfall {
  @Prop active: boolean = true;
  @StorageProp('chatSnowEnabled') private snowEnabled: boolean = true;
  @StorageProp('chatSnowSeason') private snowSeason: boolean = false;

  build() {
    if (this.snowEnabled && this.snowSeason && this.active) {
      Stack() {
        SnowCanvas({ scene: 'field', active: this.active })
          .hitTestBehavior(HitTestMode.None)
      }
        .id('chat-snowfall')
        .width('100%')
        .height('100%')
        .clip(true)
        .hitTestBehavior(HitTestMode.None)
        .accessibilityLevel('no-hide-descendants')
    }
  }
}

@Component
export struct ChatSnowcap {
  button: boolean = false;
  inset: number = 0;
  @Prop active: boolean = true;
  @Prop rimOpacity: number = 1;
  @StorageProp('chatSnowEnabled') private snowEnabled: boolean = true;
  @StorageProp('chatSnowSeason') private snowSeason: boolean = false;

  build() {
    if (this.snowEnabled && this.snowSeason && this.active) {
      if (this.button) {
        Stack({ alignContent: Alignment.Top }) {
          SnowCanvas({ scene: 'button', active: this.active })
            .width('100%')
            .height(100)
            .position({ x: 0, y: -94 })
            .hitTestBehavior(HitTestMode.None)
          Image($r('app.media.chat_snow_button'))
            .width('100%')
            .height('100%')
            .objectFit(ImageFit.Fill)
            .position({ x: 0, y: '-20%' })
            .hitTestBehavior(HitTestMode.None)
            .accessibilityLevel('no-hide-descendants')
        }
          .id('chat-snow-button')
          .width('100%')
          .height('100%')
          .hitTestBehavior(HitTestMode.None)
          .accessibilityLevel('no-hide-descendants')
      } else {
        Stack({ alignContent: Alignment.Top }) {
          SnowCanvas({ scene: 'rim', active: this.active })
            .width('100%')
            .height(100)
            .clip(true)
            .position({ x: 0, y: -81 })
            .hitTestBehavior(HitTestMode.None)
          Image($r('app.media.chat_snow_rim'))
            .width('100%')
            .height(13)
            .padding({ left: 9, right: 9 })
            .objectFit(ImageFit.Fill)
            .opacity(this.rimOpacity)
            .hitTestBehavior(HitTestMode.None)
            .accessibilityLevel('no-hide-descendants')
        }
          .id('chat-snowcap')
          .width('100%')
          .height(20)
          .padding({ left: this.inset + 12, right: 12 })
          .position({ x: 0, y: -11 })
          .hitTestBehavior(HitTestMode.None)
          .accessibilityLevel('no-hide-descendants')
      }
    }
  }
}
