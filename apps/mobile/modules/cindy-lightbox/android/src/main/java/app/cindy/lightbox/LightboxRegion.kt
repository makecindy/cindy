package app.cindy.lightbox

import kotlin.math.ceil
import kotlin.math.floor
import kotlin.math.min

internal data class LightboxRegion(
  val left: Int,
  val top: Int,
  val right: Int,
  val bottom: Int,
  val sample: Int
) {
  fun covers(other: LightboxRegion) = sample <= other.sample &&
    left <= other.left && top <= other.top && right >= other.right && bottom >= other.bottom
}

internal data class LightboxViewport(
  val width: Int,
  val height: Int,
  val zoom: Float,
  val translationX: Float,
  val translationY: Float
) {
  fun region(sourceWidth: Int, sourceHeight: Int, previous: LightboxRegion?): LightboxRegion? {
    if (width <= 0 || height <= 0 || zoom <= 1.01f) return null
    val fit = min(width.toDouble() / sourceWidth, height.toDouble() / sourceHeight)
    val scale = fit * zoom
    val centerX = sourceWidth * 0.5 - translationX / scale
    val centerY = sourceHeight * 0.5 - translationY / scale
    val halfWidth = width * 0.5 / scale
    val halfHeight = height * 0.5 / scale
    val left = floor(centerX - halfWidth).toInt().coerceAtLeast(0)
    val top = floor(centerY - halfHeight).toInt().coerceAtLeast(0)
    val right = ceil(centerX + halfWidth).toInt().coerceAtMost(sourceWidth)
    val bottom = ceil(centerY + halfHeight).toInt().coerceAtMost(sourceHeight)
    if (right <= left || bottom <= top) return null
    val marginX = (right - left) / 8
    val marginY = (bottom - top) / 8
    val x0 = (left - marginX).coerceAtLeast(0)
    val y0 = (top - marginY).coerceAtLeast(0)
    val x1 = right + min(marginX, sourceWidth - right)
    val y1 = bottom + min(marginY, sourceHeight - bottom)
    var sample = 1
    while (true) {
      val w = (x1 - x0 - 1) / sample + 1
      val h = (y1 - y0 - 1) / sample + 1
      if (w <= 4096 && h <= 4096 && w * h <= 4 * 1024 * 1024 && sample * scale > 0.5) break
      sample *= 2
    }
    if (previous?.covers(LightboxRegion(left, top, right, bottom, sample)) == true) return previous
    return LightboxRegion(x0, y0, x1, y1, sample)
  }
}
