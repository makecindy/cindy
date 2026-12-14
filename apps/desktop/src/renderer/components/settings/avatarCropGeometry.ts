export interface AvatarImageSize {
  width: number;
  height: number;
}

export interface AvatarCrop {
  cx: number;
  cy: number;
  side: number;
}

export interface AvatarViewPoint {
  x: number;
  y: number;
}

export const AVATAR_CROP_MAX_ZOOM = 4;
export const AVATAR_CROP_ZOOM_STEP = 1.2;
export const AVATAR_OUTPUT_MAX_PX = 512;
export const AVATAR_OUTPUT_MIN_PX = 128;

function clamp(value: number, min: number, max: number) {
  return Math.min(max, Math.max(min, value));
}

function shortSide(size: AvatarImageSize) {
  return Math.min(size.width, size.height);
}

export function avatarCropZoom(crop: AvatarCrop, size: AvatarImageSize) {
  return shortSide(size) / crop.side;
}

export function clampAvatarCrop(crop: AvatarCrop, size: AvatarImageSize): AvatarCrop {
  const min = shortSide(size);
  const side = clamp(crop.side, min / AVATAR_CROP_MAX_ZOOM, min);
  const half = side / 2;
  return {
    side,
    cx: clamp(crop.cx, half, size.width - half),
    cy: clamp(crop.cy, half, size.height - half),
  };
}

export function initialAvatarCrop(size: AvatarImageSize): AvatarCrop {
  return { cx: size.width / 2, cy: size.height / 2, side: shortSide(size) };
}

export function panAvatarCrop(
  crop: AvatarCrop,
  size: AvatarImageSize,
  dx: number,
  dy: number,
  viewSide: number,
): AvatarCrop {
  if (!(viewSide > 0)) return crop;
  const scale = viewSide / crop.side;
  return clampAvatarCrop({ ...crop, cx: crop.cx - dx / scale, cy: crop.cy - dy / scale }, size);
}

export function zoomAvatarCrop(
  crop: AvatarCrop,
  size: AvatarImageSize,
  zoom: number,
  viewSide: number,
  focal: AvatarViewPoint = { x: 0, y: 0 },
): AvatarCrop {
  if (!(viewSide > 0)) return crop;
  const nextZoom = clamp(zoom, 1, AVATAR_CROP_MAX_ZOOM);
  const scale = viewSide / crop.side;
  const sourceX = crop.cx + focal.x / scale;
  const sourceY = crop.cy + focal.y / scale;
  const side = shortSide(size) / nextZoom;
  const nextScale = viewSide / side;
  return clampAvatarCrop(
    { side, cx: sourceX - focal.x / nextScale, cy: sourceY - focal.y / nextScale },
    size,
  );
}

export function avatarStageTransform(
  crop: AvatarCrop,
  viewSide: number,
  stageWidth: number,
  stageHeight: number,
) {
  const scale = viewSide / crop.side;
  return {
    scale,
    x: stageWidth / 2 - crop.cx * scale,
    y: stageHeight / 2 - crop.cy * scale,
  };
}

export function avatarOutputSize(crop: AvatarCrop) {
  return clamp(Math.round(crop.side), AVATAR_OUTPUT_MIN_PX, AVATAR_OUTPUT_MAX_PX);
}

export function avatarCropDrawRect(crop: AvatarCrop) {
  return {
    sx: crop.cx - crop.side / 2,
    sy: crop.cy - crop.side / 2,
    sw: crop.side,
    sh: crop.side,
  };
}

export const AVATAR_ZOOM_SLIDER_MAX = 100;

export function avatarZoomToSlider(zoom: number) {
  const ratio = Math.log(clamp(zoom, 1, AVATAR_CROP_MAX_ZOOM)) / Math.log(AVATAR_CROP_MAX_ZOOM);
  return ratio * AVATAR_ZOOM_SLIDER_MAX;
}

export function avatarSliderToZoom(value: number) {
  const ratio = clamp(value, 0, AVATAR_ZOOM_SLIDER_MAX) / AVATAR_ZOOM_SLIDER_MAX;
  return AVATAR_CROP_MAX_ZOOM ** ratio;
}
