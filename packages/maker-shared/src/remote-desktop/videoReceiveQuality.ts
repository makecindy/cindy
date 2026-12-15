export type VideoReceiveQuality = {
  decodedFps: number | null;
  packetLossPercent: number | null;
};

export function readVideoReceiveQuality(message: Record<string, unknown>): VideoReceiveQuality | null {
  const metric = (value: unknown, max = Infinity) =>
    typeof value === 'number' && Number.isFinite(value) && value >= 0 && value <= max
      ? value
      : null;
  const decodedFps = metric(message.decodedFps);
  const packetLossPercent = metric(message.packetLossPercent, 100);
  return decodedFps === null && packetLossPercent === null ? null : { decodedFps, packetLossPercent };
}

export function formatVideoReceiveQuality(quality: VideoReceiveQuality, locale?: string) {
  const fps = new Intl.NumberFormat(locale, { maximumFractionDigits: 1 });
  const percent = new Intl.NumberFormat(locale, { style: 'percent', maximumFractionDigits: 1 });
  const format = (value: number | null, formatter: Intl.NumberFormat, divisor = 1) => {
    if (value === null) return null;
    return value > 0 && value < 0.1
      ? `<${formatter.format(0.1 / divisor)}`
      : formatter.format(value / divisor);
  };
  return {
    fps: format(quality.decodedFps, fps),
    loss: format(quality.packetLossPercent, percent, 100),
  };
}
