export const USER_BUBBLE_PRESETS: string[];
export function bubbleHueColor(hue: number): string;
export function parseUserBubblePreference(value: unknown): string;
export function bubblePalette(value: string, dark: boolean, textColors: string[]): { background: string; border: string } | null;
