import type { SharedTextureImported } from 'electron';

export class MacDesktopTexture {
  private pending?: { id: string; texture: SharedTextureImported; timer: ReturnType<typeof setTimeout> };
  enabled = true;

  clear(): void {
    const entry = this.pending;
    if (!entry) return;
    this.pending = undefined;
    clearTimeout(entry.timer);
    entry.texture.release();
  }

  receive(texture: SharedTextureImported, id: unknown): void {
    if (!this.enabled || typeof id !== 'string' || !id) {
      texture.release();
      return;
    }
    this.clear();
    this.pending = { id, texture, timer: setTimeout(() => this.clear(), 1000) };
  }

  draw(id: string, canvasId: string): boolean {
    let frame: VideoFrame | undefined;
    let drawn = false;
    try {
      if (!this.pending || id !== this.pending.id) return false;
      const canvas = document.getElementById(canvasId);
      if (!(canvas instanceof HTMLCanvasElement) || !canvasId.startsWith('cindy-mac-texture-')) return false;
      const context = canvas.getContext('2d');
      if (!context || context.isContextLost?.()) return false;
      frame = this.pending.texture.getVideoFrame();
      context.drawImage(frame, 0, 0);
      drawn = true;
      return true;
    } catch {
      return false;
    } finally {
      if (!drawn) this.enabled = false;
      frame?.close();
      this.clear();
    }
  }
}
