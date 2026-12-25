export class UnsupportedThemePaletteError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'UnsupportedThemePaletteError';
  }
}
