function filledButtonState(base: string, step: number, liftTo: number): string {
  const isLight = 'sign(max(0, l - 0.25))';
  return `oklch(from ${base} calc(${isLight} * (l - ${step}) + (1 - ${isLight}) * ${liftTo}) c h)`;
}

export function filledButtonHover(base: string): string {
  return filledButtonState(base, 0.045, 0.27);
}

export function filledButtonPressed(base: string): string {
  return filledButtonState(base, 0.085, 0.355);
}

export function filledButtonPressedFromHover(hover: string, direction: 'darker' | 'lighter'): string {
  return `oklch(from ${hover} calc(l ${direction === 'darker' ? '-' : '+'} 0.04) c h)`;
}
