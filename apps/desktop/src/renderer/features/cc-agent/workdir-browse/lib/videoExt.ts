export function isVideoPath(path: string): boolean {
  return /\.(mp4|m4v|mov|webm)$/i.test(path);
}
