package app.cindy.usagewidgets

import android.content.Context
import android.graphics.Bitmap
import android.graphics.Canvas
import android.graphics.Path
import android.graphics.RectF
import kotlin.math.max
import kotlin.math.min
import kotlin.math.roundToInt

enum class WidgetKind { Quota, Usage }

internal data class WidgetRenderGeometry(
  val widthDp: Float,
  val heightDp: Float,
  val density: Float,
  val pxWidth: Int,
  val pxHeight: Int,
  val scale: Float,
  val layoutWidth: Float,
  val layoutHeight: Float,
  val family: WidgetFamily,
)

internal fun computeWidgetRenderGeometry(
  widthDp: Float,
  heightDp: Float,
  density: Float,
  family: WidgetFamily? = null,
): WidgetRenderGeometry {
  val (safeWidth, safeHeight) = sanitizeWidgetDimensionsDp(widthDp, heightDp)
  val safeDensity = if (density.isFinite() && density > 0f) density else 1f
  val resolvedFamily = family ?: WidgetFamily.of(safeWidth, safeHeight)
  val (pxWidth, pxHeight) = widgetBitmapPixelSize(safeWidth, safeHeight, safeDensity)
  val scale = min(1f, min(safeWidth / resolvedFamily.refWidth, safeHeight / resolvedFamily.refHeight))
    .coerceAtLeast(1e-4f)
  return WidgetRenderGeometry(
    widthDp = safeWidth,
    heightDp = safeHeight,
    density = safeDensity,
    pxWidth = pxWidth,
    pxHeight = pxHeight,
    scale = scale,
    layoutWidth = safeWidth / scale,
    layoutHeight = safeHeight / scale,
    family = resolvedFamily,
  )
}

object WidgetRenderer {
  fun render(
    context: Context, kind: WidgetKind, state: WidgetState, widthDp: Float, heightDp: Float, density: Float, dark: Boolean,
    nowMs: Long = System.currentTimeMillis(), family: WidgetFamily? = null,
    pinnedCount: Int = 0, allSubscriptions: Boolean = false, page: Int = 0,
  ): Bitmap {
    val geometry = computeWidgetRenderGeometry(widthDp, heightDp, density, family)
    val bitmap = Bitmap.createBitmap(geometry.pxWidth, geometry.pxHeight, Bitmap.Config.ARGB_8888)
    try {
      val canvas = Canvas(bitmap)
      canvas.scale(geometry.density * geometry.scale, geometry.density * geometry.scale)
      val palette = WidgetPalette(dark)
      val painter = WidgetPainter(context, canvas, palette)
      val corner = cornerRadiusDp(context) / geometry.scale
      drawBackdrop(painter, palette, geometry.layoutWidth, geometry.layoutHeight, corner)
      canvas.clipPath(Path().apply { addRoundRect(RectF(0f, 0f, geometry.layoutWidth, geometry.layoutHeight), corner, corner, Path.Direction.CW) })
      val pager = widgetPagerGeometry(geometry.widthDp, geometry.heightDp, geometry.scale)
      val scene = Scene(painter, palette, WidgetFormat(context, state.snapshotOrNull, nowMs), geometry.layoutWidth, geometry.layoutHeight,
        geometry.family, pinnedCount, allSubscriptions, page, pager)
      when (kind) {
        WidgetKind.Quota -> scene.quota(state)
        WidgetKind.Usage -> scene.usage(state)
      }
      return bitmap
    } catch (error: Throwable) {
      if (!bitmap.isRecycled) runCatching { bitmap.recycle() }
      throw error
    }
  }

  private fun cornerRadiusDp(context: Context): Float {
    val fallback = 22f
    if (android.os.Build.VERSION.SDK_INT < 31) return fallback
    return try {
      context.resources.getDimension(android.R.dimen.system_app_widget_background_radius) / context.resources.displayMetrics.density
    } catch (_: Exception) {
      fallback
    }
  }

  private fun drawBackdrop(p: WidgetPainter, pal: WidgetPalette, width: Float, height: Float, corner: Float) {
    p.fillRect(RectF(0f, 0f, width, height), corner, pal.background)
    p.clipped(RectF(0f, 0f, width, height), corner) {
      p.glow(0f, 0f, 240f, 240f, pal.glow)
      p.glow(width, height * 0.18f, 220f, 220f, pal.glow2)
    }
  }

  private class Scene(
    val p: WidgetPainter, val pal: WidgetPalette, val f: WidgetFormat, val w: Float, val h: Float, val family: WidgetFamily,
    val pinnedCount: Int = 0,
    val allSubscriptions: Boolean = false,
    val pageRequested: Int = 0,
    val pager: WidgetPagerGeometry = widgetPagerGeometry(w, h, 1f),
  ) {
    fun sys(size: Float, color: Int, weight: Weight = Weight.Regular) = TextStyle(size, color, weight)
    fun num(size: Float, color: Int, weight: Weight = Weight.Semibold) = TextStyle(size, color, weight, barlow = true)

    fun empty(title: String, body: String, pad: Float = 16f) {
      if (family == WidgetFamily.Strip) {
        val style = sys(13f, pal.ink, Weight.Semibold)
        p.cindyMark(12f, (h - 16f) / 2, 16f, pal.ink3)
        p.fitText(title, 36f, (h - p.lineHeight(style)) / 2, style, w - 48f)
        return
      }
      p.cindyMark(pad, pad, 16f, pal.ink3)
      val bodyStyle = sys(12f, pal.ink3)
      val titleStyle = sys(15f, pal.ink, Weight.Semibold)
      val width = w - 2 * pad
      val bodyHeight = p.paragraphHeight(body, width, bodyStyle, 3)
      val bodyTop = h - pad - bodyHeight
      p.text(title, pad, bodyTop - 3 - p.lineHeight(titleStyle), titleStyle)
      p.paragraph(body, pad, bodyTop, width, bodyStyle, 3)
    }

    fun staleLine(text: String, x: Float, y: Float, width: Float): Float {
      val style = sys(11f, pal.warn, Weight.Medium)
      p.fitText(text, x, y, style, width)
      return p.lineHeight(style)
    }

    fun tube(s: WidgetSource, x: Float, y: Float, width: Float, height: Float) {
      val inset = 3f
      val radius = min(13f, width / 2)
      val rect = RectF(x, y, x + width, y + height)
      val fraction = s.fill.coerceIn(0.0, 1.0).toFloat()
      val tint = pal.level(s.level)
      val bounds = RectF(x - 30, y - 20, x + width + 30, y + height + 30)
      p.faded(if (s.stale) 0.45f else 1f, bounds) {
        if (tint != null && fraction > 0) p.glow(x + width / 2, y + height, 17f, 7f, withAlpha(tint, 0.5f * 0.45f), blur = 4f)
        val layers = min(2, s.accountCount - 1)
        if (layers > 0) {
          p.canvas.save()
          p.canvas.clipPath(Path().apply {
            fillType = Path.FillType.EVEN_ODD
            addRect(bounds, Path.Direction.CW)
            addRoundRect(rect, radius, radius, Path.Direction.CW)
          })
          for (layer in layers downTo 1) {
            val dx = layer * (if (width < 25f) 3f else 4f)
            val echo = RectF(rect).apply {
              inset(width * 0.04f * layer, height * 0.04f * layer)
              offset(dx, 0f)
            }
            p.fillRect(echo, radius, pal.wellBottom)
            p.borderRect(echo, radius, 0.8f, pal.ink4)
          }
          p.canvas.restore()
        }
        p.fillGradient(rect, radius, pal.wellTop, pal.wellBottom)
        p.innerShadow(rect, radius, pal.wellShade, dy = 1f, blur = 1.5f)
        val well = RectF(x + inset, y + inset, x + width - inset, y + height - inset)
        if (s.reserve) {
          p.clipped(well, max(0f, radius - inset)) {
            val hatch = Path()
            var hx = -well.height()
            while (hx < well.width()) {
              hatch.moveTo(well.left + hx, well.bottom)
              hatch.lineTo(well.left + hx + well.height(), well.top)
              hx += 7f
            }
            p.strokePath(hatch, 2f, pal.ink4)
          }
        }
        val liquid = if (fraction > 0) max(3f, fraction * well.height()) else 0f
        val cycleFraction = (s.cycleFill ?: 0.0).coerceIn(0.0, 1.0).toFloat()
        val cycleHeight = if (!s.reserve && cycleFraction > fraction + 0.01f) max(liquid + 2f, cycleFraction * well.height()) else 0f
        if (cycleHeight > 0f) {
          val partialCap = cycleFraction < 0.985f
          p.clipped(well, max(0f, radius - inset)) {
            val cycleRect = RectF(well.left, well.bottom - cycleHeight, well.right, well.bottom)
            val surface = if (partialCap) min(4f, cycleHeight / 2) else 0f
            val cycleShape = Path().apply {
              addRoundRect(
                cycleRect,
                floatArrayOf(surface, surface, surface, surface, 0f, 0f, 0f, 0f),
                Path.Direction.CW,
              )
            }
            p.fillPath(cycleShape, withAlpha(pal.ink4, 0.30f))
            val hatch = Path()
            var hx = -cycleHeight
            while (hx < well.width()) {
              hatch.moveTo(well.left + hx, well.bottom)
              hatch.lineTo(well.left + hx + cycleHeight, well.bottom - cycleHeight)
              hx += 6f
            }
            p.clipped(cycleRect, 0f) { p.strokePath(hatch, 1.0f, withAlpha(pal.ink3, 0.45f)) }
            if (partialCap) {
              val cap = Path()
              var dx = well.left
              val y = cycleRect.top + 0.5f
              while (dx < well.right) {
                cap.moveTo(dx, y)
                cap.lineTo(min(well.right, dx + 3f), y)
                dx += 5.5f
              }
              p.strokePath(cap, 1.0f, withAlpha(pal.ink3, 0.72f))
            }
          }
        }
        if (liquid > 0) {
          p.clipped(well, max(0f, radius - inset)) {
            val surface = min(4f, liquid / 2)
            val shape = Path().apply {
              addRoundRect(
                RectF(well.left, well.bottom - liquid, well.right, well.bottom),
                floatArrayOf(surface, surface, surface, surface, 0f, 0f, 0f, 0f),
                Path.Direction.CW,
              )
            }
            p.fillPath(shape, tint ?: pal.plenty)
          }
        }
        if (s.emphasized) p.borderRect(rect, radius, 1f, pal.ink2) else p.borderRect(rect, radius, 0.5f, pal.ink4)
      }
    }

    fun sourceValue(s: WidgetSource, x: Float, bottom: Float, width: Float, size: Float, unitSize: Float) {
      val value = s.value
      if (value == null) {
        val style = sys(10.5f, pal.ink2, Weight.Semibold)
        p.fitText(s.label ?: "—", x, bottom - p.lineHeight(style), style, width, Align.Center, minScale = 0.8f)
        return
      }
      val numSize = if (s.kind == "balance") size - 2 else size
      val ink = if (s.stale) withAlpha(pal.ink, 0.5f) else pal.ink
      val unit = s.unit
      if (s.reserve && unit != null) {
        val unitStyle = sys(unitSize, if (s.stale) withAlpha(pal.ink3, 0.5f) else pal.ink3)
        val unitTop = bottom - p.lineHeight(unitStyle)
        p.fitText(value, x, unitTop - 1f - p.lineHeight(num(numSize, ink)), num(numSize, ink), width, Align.Center, minScale = 0.7f)
        p.fitText(unit, x, unitTop, unitStyle, width, Align.Center, minScale = 0.7f)
        return
      }
      var scale = 1f
      val natural = p.textWidth(value, num(numSize, ink)) + (if (unit != null) 1f + p.textWidth(unit, num(unitSize, ink)) else 0f)
      if (natural > width) scale = max(0.7f, width / natural)
      val numStyle = num(numSize * scale, ink)
      val unitStyle = num(unitSize * scale, if (s.stale) withAlpha(pal.ink3, 0.5f) else pal.ink3)
      val total = p.textWidth(value, numStyle) + (if (unit != null) 1f + p.textWidth(unit, unitStyle) else 0f)
      val left = x + (width - total) / 2
      val baseline = bottom - p.lineHeight(numStyle) + p.ascent(numStyle)
      p.textAt(value, left, baseline, numStyle)
      if (unit != null) p.textAt(unit, left + p.textWidth(value, numStyle) + 1f, baseline, unitStyle)
    }

    fun sourceWhen(text: String, level: String, size: Float, x: Float, y: Float, width: Float) {
      val style = sys(size, pal.resetTint(level) ?: pal.ink2, Weight.Medium)
      p.fitText(text, x, y, style, width, Align.Center)
    }

    fun columnHeight(valueSize: Float, nameSize: Float, whenSize: Float, stacked: Boolean): Float {
      val nameStyle = sys(nameSize, pal.ink2)
      val nameBlock = if (stacked) nameSize + 1.5f + 4f + p.lineHeight(nameStyle) else max(10f, p.lineHeight(nameStyle))
      return valueSize + 2f + (if (stacked) 6f else 4f) + (if (stacked) 8f else 6f) + nameBlock +
        (if (stacked) 3f else 1f) + p.lineHeight(sys(whenSize, pal.ink2, Weight.Medium))
    }

    fun column(
      s: WidgetSource, x: Float, top: Float, width: Float, tubeWidth: Float, tubeHeight: Float,
      valueSize: Float, unitSize: Float, nameSize: Float = 10.5f, whenSize: Float = 10f, stacked: Boolean = false, coarseWhen: Boolean = false, creditHeaderHeight: Float = 0f,
    ) {
      var y = top
      sourceValue(s, x, y + valueSize + 2f + (if (s.reserve && s.unit != null) creditHeaderHeight else 0f), width, valueSize, unitSize)
      y += valueSize + 2f + creditHeaderHeight + (if (stacked) 6f else 4f)
      tube(s, x + (width - tubeWidth) / 2, y, tubeWidth, tubeHeight)
      y += tubeHeight + (if (stacked) 8f else 6f)
      val nameStyle = sys(nameSize, pal.ink2)
      val count = s.countLabel
      val countStyle = sys(10f, pal.ink2, Weight.Medium)
      val countWidth = if (count == null) 0f else min(width - 14f, p.textWidth(count, countStyle) + 2f)
      if (stacked) {
        val logo = nameSize + 1.5f
        val left = x + (width - logo - countWidth) / 2
        p.logo(s.displayLogo, s.monogram, left, y, logo, pal.ink)
        if (count != null) p.fitText(count, left + logo + 2f, y, countStyle, countWidth - 2f, minScale = 0.75f)
        y += logo + 4f
        p.fitText(s.name, x + 2, y, nameStyle, width - 4, Align.Center, minScale = 0.75f)
        y += p.lineHeight(nameStyle)
      } else {
        val textWidth = min(p.textWidth(s.name, nameStyle), max(0f, width - 13f - countWidth))
        val left = x + (width - (13f + textWidth + countWidth)) / 2
        val rowHeight = max(10f, p.lineHeight(nameStyle))
        p.logo(s.displayLogo, s.monogram, left, y + (rowHeight - 10f) / 2, 10f, pal.ink)
        p.fitText(s.name, left + 13f, y + (rowHeight - p.lineHeight(nameStyle)) / 2, nameStyle, textWidth, minScale = 0.8f)
        if (count != null) p.fitText(count, left + 15f + textWidth, y, countStyle, countWidth - 2f, minScale = 0.75f)
        y += rowHeight
      }
      y += if (stacked) 3f else 1f
      sourceWhen(f.whenText(s, coarseWhen), f.resetLevel(s), whenSize, x, y, width)
    }

    fun columns(
      list: List<WidgetSource>, left: Float, right: Float, top: Float, bottom: Float, gap: Float,
      tubeWidth: Float, tubeHeight: Float, maxTubeHeight: Float, valueSize: Float, unitSize: Float,
      nameSize: Float, whenSize: Float, stacked: Boolean, coarseWhen: Boolean,
    ) {
      val creditHeaderHeight = if (list.any { it.reserve && it.value != null && it.unit != null }) p.lineHeight(sys(unitSize, pal.ink3)) + 1f else 0f
      val fixed = columnHeight(valueSize, nameSize, whenSize, stacked) + creditHeaderHeight
      val tubeH = (bottom - top - fixed).coerceIn(max(8f, min(tubeHeight, 32f) - creditHeaderHeight), min(maxTubeHeight, tubeWidth * 8))
      val colWidth = (right - left - gap * (list.size - 1)) / list.size
      val blockTop = top + max(0f, (bottom - top - fixed - tubeH) / 2)
      list.forEachIndexed { i, s ->
        column(s, left + i * (colWidth + gap), blockTop, colWidth, tubeWidth, tubeH, valueSize, unitSize, nameSize, whenSize, stacked, coarseWhen, creditHeaderHeight)
      }
    }

    fun quota(state: WidgetState) {
      when (state) {
        is WidgetState.UpdateDesktop -> empty(f.text("updateTitle"), f.text("updateBody"))
        is WidgetState.Empty -> empty(f.text("emptyTitle"), f.text("emptyBody"))
        is WidgetState.Snapshot -> {
          val snapshot = state.snapshot
          val sources = snapshot.sources
          val single = sources.singleOrNull()?.detail
          when {
            sources.isEmpty() -> empty(f.text("noSources"), f.text("emptyBody"))
            single != null -> singleSource(sources[0], single)
            else -> {
              val page = widgetQuotaRows(sources, pinnedCount, w, family, allSubscriptions, pageRequested, pager.scale)
              quotaColumns(page)
              drawQuotaPager(page)
            }
          }
        }
      }
    }

    private fun drawQuotaPager(page: WidgetQuotaPage) {
      if (!page.hasPager) return
      val scale = pager.scale
      val rect = RectF(pager.layoutLeft, pager.layoutTop, pager.layoutRight, pager.layoutBottom)
      val radius = rect.height() / 2
      p.fillRect(rect, radius, pal.tile)
      p.borderRect(rect, radius, max(0.5f, 0.6f / scale), pal.line)
      val style = TextStyle(10.5f / scale, pal.ink2, Weight.Medium)
      val lineHeight = p.lineHeight(style)
      val label = "${page.index + 1}/${page.count} ›"
      p.fitText(label, rect.left + 4f / scale, rect.top + (rect.height() - lineHeight) / 2, style,
        rect.width() - 8f / scale, Align.Center, minScale = 0.8f)
    }

    private fun quotaStrip(sources: List<WidgetSource>, reservedRight: Float = 0f) {
      val list = sources
      if (list.isEmpty()) return
      val pad = 10f
      val contentRight = w - reservedRight
      val colWidth = (contentRight - 2 * pad) / list.size
      val valueStyle = num(17f, pal.ink)
      val nameStyle = sys(9.5f, pal.ink2)
      val whenStyle = sys(9.5f, pal.ink2, Weight.Medium)
      val stack = p.lineHeight(valueStyle) + p.lineHeight(nameStyle) + p.lineHeight(whenStyle)
      val tubeHeight = min(h - 12f, max(30f, stack))
      val top = (h - tubeHeight) / 2
      list.forEachIndexed { i, s ->
        val x = pad + i * colWidth
        tube(s, x + 2, top, 12f, tubeHeight)
        val tx = x + 2 + 12f + 7f
        val width = colWidth - (tx - x) - 2f
        val extra = if (s.reserve && s.value != null && s.unit != null) p.lineHeight(sys(10f, pal.ink3)) + 1f else 0f
        val textHeight = stack + extra
        val textScale = min(1f, (h - 8f) / textHeight)
        p.canvas.save()
        p.canvas.scale(textScale, textScale, tx, h / 2)
        val textWidth = width / textScale
        var y = (h - textHeight) / 2
        val value = s.value
        if (value != null) {
          val ink = if (s.stale) withAlpha(pal.ink, 0.5f) else pal.ink
          val numStyle = num(if (s.kind == "balance") 15f else 17f, ink)
          val unit = s.unit
          val unitStyle = num(10f, pal.ink3)
          val baseline = y + p.ascent(numStyle)
          if (s.reserve && unit != null) {
            p.fitText(value, tx, y, numStyle, textWidth, minScale = 0.7f)
            p.fitText(unit, tx, y + p.lineHeight(valueStyle) + 1f, sys(10f, pal.ink3), textWidth, minScale = 0.7f)
          } else {
            p.textAt(value, tx, baseline, numStyle)
            if (unit != null) p.textAt(unit, tx + p.textWidth(value, numStyle) + 1f, baseline, unitStyle)
          }
        } else {
          p.fitText(s.label ?: "—", tx, y, sys(10.5f, pal.ink2, Weight.Semibold), width)
        }
        y += p.lineHeight(valueStyle) + extra
        val count = s.countLabel
        val countWidth = if (count == null) 0f else min(textWidth / 2, p.textWidth(count, nameStyle) + 2f)
        p.fitText(s.name, tx, y, nameStyle, textWidth - countWidth, minScale = 0.8f)
        if (count != null) p.fitText(count, tx + textWidth - countWidth, y, nameStyle, countWidth, Align.End, minScale = 0.75f)
        y += p.lineHeight(nameStyle)
        p.fitText(f.whenText(s, coarse = true), tx, y, sys(9.5f, pal.resetTint(f.resetLevel(s)) ?: pal.ink2, Weight.Medium), textWidth)
        p.canvas.restore()
      }
    }

    private fun quotaColumns(page: WidgetQuotaPage) {
      val list = page.rows
      val paged = page.hasPager
      val reserveTop = if (paged) widgetPagerReserveTop(pager.scale, family) else 0f
      when (family) {
        WidgetFamily.Strip -> quotaStrip(list, if (paged) widgetPagerReserveRight(pager.scale, family) else 0f)
        WidgetFamily.Small -> {
          val stale = f.staleLabel(6.0)
          var top = maxOf(13f, if (paged) reserveTop else 13f)
          if (stale != null) top += staleLine(stale, 8f, top, w - 16f) + 4f
          columns(list, 8f, w - 8f, top, h - 12f, 0f, 22f, if (stale == null) 62f else 44f, 400f, 16f, 9.5f, 10f, 10f, stacked = true, coarseWhen = true)
        }
        WidgetFamily.Large -> {
          val stale = f.staleLabel(6.0) != null
          val update = sys(11f, if (stale) pal.warn else pal.ink3, if (stale) Weight.Medium else Weight.Regular)
          val headerTop = maxOf(16f, if (paged) reserveTop else 16f)
          p.fitText(f.updatedLabel(), 14f, headerTop, update, w - 28f, Align.End)
          val card = monthCardHeight()
          val top = headerTop + p.lineHeight(update) + 10f
          columns(list, 14f, w - 14f, top, h - 14f - card - 8f, if (list.size > 6) 2f else 4f, 38f, 100f, 400f, 20f, 12f, 10.5f, 10.5f, stacked = true, coarseWhen = false)
          monthCard(f.snapshot, 14f, h - 14f - card, w - 28f, card)
        }
        WidgetFamily.Medium -> {
          val stacked = list.size > 4 && list.any { it.countLabel != null }
          val stale = f.staleLabel(6.0)
          var top = maxOf(14f, if (paged) reserveTop else 14f)
          if (stale != null) top += staleLine(stale, 16f, top, w - 32f) + 4f
          columns(list, 12f, w - 12f, top, h - 12f, 0f, 28f, if (stale == null) 72f else 54f, 400f, 18f, 11f, 10.5f, 10f, stacked = stacked, coarseWhen = false)
        }
      }
    }

    fun monthCardHeight(): Float = 18f + max(28f, p.lineHeight(sys(10.5f, pal.ink3)) + p.lineHeight(num(22f, pal.ink)))

    fun monthCard(snapshot: WidgetSnapshot?, x: Float, y: Float, width: Float, height: Float) {
      val daily = snapshot?.usage?.daily ?: emptyList()
      val total = daily.sumOf { it.total }
      val card = RectF(x, y, x + width, y + height)
      p.fillRect(card, 14f, pal.tile)
      p.borderRect(card, 14f, 0.5f, pal.line)
      val label = f.s(if (snapshot?.usage?.scope == "local") "monthScopeLocal" else "monthScopeAll")
      val labelStyle = sys(10.5f, pal.ink3)
      val money = f.money(total)
      val moneyStyle = num(22f, pal.ink)
      val textWidth = max(p.textWidth(label, labelStyle), p.textWidth(money, moneyStyle))
      val textHeight = p.lineHeight(labelStyle) + p.lineHeight(moneyStyle)
      val textTop = y + (height - textHeight) / 2
      p.fitText(label, x + 12, textTop, labelStyle, textWidth + 1)
      p.fitText(money, x + 12, textTop + p.lineHeight(labelStyle), moneyStyle, textWidth + 1)
      val chartLeft = x + 12 + textWidth + 12
      val chart = RectF(chartLeft, y + (height - 28f) / 2, x + width - 12, y + (height + 28f) / 2)
      if (chart.width() > 20) p.stackedArea(daily, UsageBreakdown(snapshot, true), chart)
    }

    private fun detailHeader(s: WidgetSource, d: WidgetDetail, x: Float, y: Float, width: Float, size: Float = 13f): Float {
      val title = sys(size, pal.ink, Weight.Semibold)
      val plan = sys(size - 2.5f, pal.ink3, Weight.Medium)
      val rowHeight = max(size, p.lineHeight(title))
      p.logo(s.displayLogo, s.monogram, x, y + (rowHeight - size) / 2, size, pal.ink)
      var left = x + size + 5
      val titleWidth = min(p.textWidth(d.title, title), width - (left - x))
      p.fitText(d.title, left, y + (rowHeight - p.lineHeight(title)) / 2, title, titleWidth)
      left += titleWidth + 5
      if (left < x + width - 8) p.fitText(d.plan, left, y + (rowHeight - p.lineHeight(plan)) / 2, plan, x + width - left)
      return rowHeight
    }

    private fun detailLegend(d: WidgetDetail, x: Float, y: Float, width: Float, vertical: Boolean): Float {
      val style = sys(11f, pal.ink2)
      val rowHeight = max(7f, p.lineHeight(style))
      if (vertical) {
        d.legend.forEachIndexed { i, item ->
          val top = y + i * (rowHeight + 5f)
          p.circle(x + 3.5f, top + rowHeight / 2, 3.5f, pal.named(item.color))
          p.fitText(item.label, x + 12, top, style, width - 12)
        }
        return d.legend.size * rowHeight + max(0, d.legend.size - 1) * 5f
      }
      val widths = d.legend.map { 12f + p.textWidth(it.label, style) }
      val total = widths.sum() + 12f * max(0, d.legend.size - 1)
      var left = x + (width - min(total, width)) / 2
      d.legend.forEachIndexed { i, item ->
        p.circle(left + 3.5f, y + rowHeight / 2, 3.5f, pal.named(item.color))
        p.fitText(item.label, left + 12, y, style, max(10f, min(widths[i] - 12f, x + width - left - 12f)))
        left += widths[i] + 12f
      }
      return rowHeight
    }

    private fun detailRings(d: WidgetDetail, cx: Float, cy: Float, size: Float, showCaption: Boolean = true) {
      val lineWidth = (size * (if (d.rings.size > 1) 0.06f else 0.068f)).roundToInt().toFloat()
      val gap = max(2f, size / 63f)
      val scale = size / 188f
      d.rings.forEachIndexed { index, ring ->
        val inset = 3 * scale + index * (lineWidth + gap)
        val radius = size / 2 - inset - lineWidth / 2
        p.ringTrack(cx, cy, radius, lineWidth, pal.ink5)
        p.ringArc(cx, cy, radius, lineWidth, ring.fraction.coerceIn(0.0, 1.0), pal.named(ring.color))
      }
      val inner = size - 2 * (3 * scale + d.rings.size * (lineWidth + gap)) - 6
      val bigStyle = num((if (d.bigCompact) 48f else 68f) * scale, d.bigColor?.let { pal.named(it) } ?: pal.ink, Weight.Medium)
      val unit = d.bigUnit
      val unitStyle = num(24f * scale, pal.ink3, Weight.Medium)
      var fit = 1f
      val natural = p.textWidth(d.bigValue, bigStyle) + (if (unit != null) 2f + p.textWidth(unit, unitStyle) else 0f)
      if (natural > inner) fit = max(0.6f, inner / natural)
      val big = num(bigStyle.size * fit, bigStyle.color, Weight.Medium)
      val unitFit = num(unitStyle.size * fit, pal.ink3, Weight.Medium)
      val caption = sys(max(9.5f, 11f * scale), pal.ink3)
      val bigHeight = p.lineHeight(big)
      val captionHeight = if (showCaption) p.lineHeight(caption) + 2 * scale else 0f
      val top = cy - (bigHeight + captionHeight) / 2
      val total = p.textWidth(d.bigValue, big) + (if (unit != null) 2f + p.textWidth(unit, unitFit) else 0f)
      val left = cx - total / 2
      val baseline = top + p.ascent(big)
      p.textAt(d.bigValue, left, baseline, big)
      if (unit != null) p.textAt(unit, left + p.textWidth(d.bigValue, big) + 2f, baseline, unitFit)
      if (showCaption) p.fitText(d.bigCaption, cx - inner / 2, top + bigHeight + 2 * scale, caption, inner, Align.Center, minScale = 0.8f)
    }

    private fun resetLine(s: WidgetSource): String =
      if (s.resetsAtMs == null) s.whenText else f.s("resetsIn", mapOf("duration" to f.whenText(s)))

    private fun singleSource(s: WidgetSource, d: WidgetDetail) {
      val stale = f.staleLabel(6.0)
      when (family) {
        WidgetFamily.Strip -> quotaStrip(listOf(s))
        WidgetFamily.Small -> {
          val top = 14f
          val headerHeight = if (stale != null) staleLine(stale, 14f, top, w - 28f) else detailHeader(s, d, 14f, top, w - 28f, 12f)
          val size = min(104f, min(w - 28f, h - top - 13f - headerHeight - 6f))
          detailRings(d, w / 2, top + headerHeight + 6f + (h - top - 13f - headerHeight - 6f) / 2, size)
        }
        WidgetFamily.Large -> {
          val update = sys(11f, if (stale == null) pal.ink3 else pal.warn, if (stale == null) Weight.Regular else Weight.Medium)
          val updated = f.updatedLabel()
          val updatedWidth = min(p.textWidth(updated, update), (w - 28f) / 2)
          detailHeader(s, d, 14f, 16f, w - 28f - updatedWidth - 8f)
          p.fitText(updated, w - 14f - updatedWidth, 16f, update, updatedWidth, Align.End)
          val card = monthCardHeight()
          val whenStyle = sys(11f, pal.resetTint(f.resetLevel(s)) ?: pal.ink2, Weight.Medium)
          val bottomBlock = card + 8f
          val legendHeight = if (d.legend.isNotEmpty()) 10f + p.lineHeight(sys(11f, pal.ink2)) else 0f
          val whenHeight = 4f + p.lineHeight(whenStyle)
          val region = h - 14f - bottomBlock - (16f + 16f) - legendHeight - whenHeight
          val size = min(170f, max(80f, region))
          val ringsTop = 16f + 16f + 6f
          detailRings(d, w / 2, ringsTop + size / 2, size)
          var y = ringsTop + size
          if (d.legend.isNotEmpty()) {
            y += 10f
            y += detailLegend(d, 14f, y, w - 28f, vertical = false)
          }
          y += 4f
          sourceWhen(resetLine(s), f.resetLevel(s), 11f, 14f, y, w - 28f)
          monthCard(f.snapshot, 14f, h - 14f - card, w - 28f, card)
        }
        WidgetFamily.Medium -> {
          val size = min(124f, h - 32f)
          detailRings(d, 16f + size / 2, h / 2, size, showCaption = false)
          val left = 16f + size + 16f
          val width = w - 16f - left
          var y = 16f
          if (stale != null) y += staleLine(stale, left, y, width) + 4f
          y += detailHeader(s, d, left, y, width)
          val caption = sys(11f, pal.ink3)
          p.fitText(d.bigCaption, left, y + 3f, caption, width)
          if (d.legend.isNotEmpty()) detailLegend(d, left, y + 3f + p.lineHeight(caption) + 8f, width, vertical = true)
          val whenStyle = sys(11f, pal.ink2, Weight.Medium)
          sourceWhenStart(resetLine(s), f.resetLevel(s), 11f, left, h - 16f - p.lineHeight(whenStyle), width)
        }
      }
    }

    private fun sourceWhenStart(text: String, level: String, size: Float, x: Float, y: Float, width: Float) {
      p.fitText(text, x, y, sys(size, pal.resetTint(level) ?: pal.ink2, Weight.Medium), width)
    }

    fun usage(state: WidgetState) {
      when (state) {
        is WidgetState.UpdateDesktop -> empty(f.text("updateTitle"), f.text("updateBody"))
        is WidgetState.Empty -> empty(f.text("emptyUsageTitle"), f.text("emptyUsageBody"))
        is WidgetState.Snapshot -> {
          val snapshot = state.snapshot
          if (snapshot.usage.daily.isEmpty() || snapshot.usage.days.isEmpty()) {
            empty(f.text("emptyUsageTitle"), f.text("emptyUsageBody"))
          } else {
            usageContent(snapshot, UsageBreakdown(snapshot, money = false))
          }
        }
      }
    }

    private fun tokenFigure(tokens: Double, x: Float, top: Float, width: Float, size: Float): Float {
      val color = if (tokens > 0) pal.ink else pal.ink3
      val text = f.tokens(tokens)
      val unit = f.s("tokenUnit")
      val unitSize = (size * 0.34f).roundToInt().toFloat()
      var fit = 1f
      val natural = p.textWidth(text, num(size, color)) + 3f + p.textWidth(unit, sys(unitSize, pal.ink3, Weight.Medium))
      if (natural > width) fit = max(0.6f, width / natural)
      val big = num(size * fit, color)
      val small = sys(unitSize * fit, pal.ink3, Weight.Medium)
      val baseline = top + p.ascent(big)
      p.textAt(text, x, baseline, big)
      p.textAt(unit, x + p.textWidth(text, big) + 3f, baseline, small)
      return p.lineHeight(big)
    }

    private fun averageLegend(text: String, right: Float, y: Float) {
      val style = sys(10f, pal.ink3)
      val textWidth = p.textWidth(text, style)
      val left = right - textWidth - 4f - 12f
      p.hline(left, left + 12f, y + p.lineHeight(style) / 2, 1f, pal.ink2, floatArrayOf(2f, 2f))
      p.text(text, left + 16f, y, style)
    }

    private fun usageContent(snapshot: WidgetSnapshot, breakdown: UsageBreakdown) {
      val daily = snapshot.usage.daily
      val days = snapshot.usage.days
      val today = daily.last()
      val average = daily.sumOf { it.totalTokens } / daily.size
      val lastDay = days.last()
      val isCurrent = f.isToday(lastDay)
      val todayLabel = if (isCurrent) f.s("today") else f.monthDay(lastDay)
      val averageLabel = "${f.s("dailyAverage")} ${f.tokens(average)} ${f.s("tokenUnit")}"
      val estimate = f.referenceValue(today.total, today.hasMissingEstimate, today.acpEstimate != null)
      val todayValue = if (today.hasMissingEstimate) estimate else "${f.text("valueBasis")} $estimate"
      val small = sys(11f, pal.ink3)
      when (family) {
        WidgetFamily.Strip -> {
          val label = sys(10f, pal.ink3)
          val figureTop = (h - (p.lineHeight(label) + p.lineHeight(num(26f, pal.ink)))) / 2
          p.fitText(todayLabel, 12f, figureTop, label, 120f)
          val figureWidth = min(w * 0.42f, 120f)
          tokenFigure(today.totalTokens, 12f, figureTop + p.lineHeight(label), figureWidth, 26f)
          val chartLeft = 12f + figureWidth + 12f
          val days14 = if (w - chartLeft > 140f) 14 else 7
          p.dailyBars(daily.takeLast(days14), breakdown, RectF(chartLeft, 10f, w - 12f, h - 10f), gap = 3f)
        }
        WidgetFamily.Small -> {
          val left = 16f
          val width = w - 32f
          var y = 15f
          p.fitText(todayLabel, left, y, small, width)
          if (isCurrent) p.fitText(f.monthDay(lastDay), left, y, small, width, Align.End)
          y += p.lineHeight(small) + 4f
          y += tokenFigure(today.totalTokens, left, y, width, 38f)
          p.fitText(if (today.totalTokens > 0 || !isCurrent) todayValue else f.text("todayNone"), left, y, small, width, minScale = 0.8f)
          y += p.lineHeight(small)
          val letterStyle = sys(9.5f, pal.ink3)
          val lettersTop = h - 12f - p.lineHeight(letterStyle)
          val barsBottom = lettersTop - 4f
          val barsHeight = min(60f, max(18f, barsBottom - y - 4f)).let { if (it > 36f) 36f + (it - 36f) * 0.5f else it }
          val week = daily.takeLast(7)
          val weekDays = days.takeLast(7)
          p.dailyBars(week, breakdown, RectF(left, barsBottom - barsHeight, left + width, barsBottom), gap = 8f)
          val column = width / weekDays.size
          weekDays.forEachIndexed { i, day ->
            val last = i == weekDays.size - 1
            val style = sys(9.5f, if (last) pal.ink else pal.ink3, if (last) Weight.Semibold else Weight.Regular)
            p.text(f.weekdayNarrow(day), left + i * column, lettersTop, style, column, Align.Center)
          }
        }
        WidgetFamily.Large -> {
          val left = 16f
          val width = w - 32f
          val total = daily.sumOf { it.total }
          val paid = daily.sumOf { it.paid }
          val periodMissing = daily.any { it.hasMissingEstimate }
          val tokens = daily.sumOf { it.totalTokens }
          var y = 16f
          val header = if (isCurrent) "$todayLabel · ${f.monthDay(lastDay)} ${f.weekday(lastDay)}" else "$todayLabel ${f.weekday(lastDay)}"
          val scope = f.s(if (snapshot.usage.scope == "local") "scopeLocal" else "scopeAll")
          val scopeWidth = min(p.textWidth(scope, small), width / 2)
          p.fitText(header, left, y, small, width - scopeWidth - 4f)
          p.fitText(scope, left + width - scopeWidth, y, small, scopeWidth, Align.End)
          y += p.lineHeight(small) + 5f
          y += tokenFigure(today.totalTokens, left, y, width, 46f) + 3f
          val detailValue = if (today.hasMissingEstimate) estimate else "${f.text("valueBasisLong")} $estimate"
          p.fitText(detailValue, left, y, small, width, minScale = 0.8f)
          y += p.lineHeight(small)

          val rows = breakdown.ranked(4) { key -> daily.sumOf { breakdown.value(it, key) } }
          val gridStyle = sys(10.5f, pal.ink2)
          val rowHeight = max(6f, max(p.lineHeight(gridStyle), p.lineHeight(num(14f, pal.ink))))
          val splitHeight = 4f + 8f + rows.size * rowHeight + max(0, rows.size - 1) * 3f
          val figureHeight = max(p.lineHeight(small), p.lineHeight(num(18f, pal.ink)))
          val summaryHeight = figureHeight + if (periodMissing) p.lineHeight(small) else 0f
          val dateStyle = sys(10f, pal.ink3)
          val legendHeight = p.lineHeight(sys(10f, pal.ink3)) + 5f
          val footerHeight = legendHeight + 4f + p.lineHeight(dateStyle) + 10f + 0.5f + 9f + summaryHeight + 8f + splitHeight
          val barsHeight = (h - 14f - footerHeight - y - 6f).coerceIn(54f, 100f)
          var by = max(y + 6f, h - 14f - footerHeight - barsHeight)
          averageLegend(averageLabel, left + width, by)
          by += legendHeight
          p.dailyBars(daily, breakdown, RectF(left, by, left + width, by + barsHeight), gap = 3f, average = average)
          by += barsHeight + 4f
          p.text(f.monthDay(days.first()), left, by, dateStyle)
          p.text(todayLabel, left, by, dateStyle, width, Align.End)
          by += p.lineHeight(dateStyle) + 10f
          p.fillRect(RectF(left, by, left + width, by + 0.5f), 0f, pal.line)
          by += 0.5f + 9f
          val monthLabel = f.s(if (snapshot.usage.scope == "local") "monthScopeLocal" else "monthScopeAll").substringBefore(" · ")
          var sx = left
          val baseline = by + (figureHeight - p.lineHeight(num(18f, pal.ink))) + p.ascent(num(18f, pal.ink))
          p.textAt(monthLabel, sx, baseline, small)
          sx += p.textWidth(monthLabel, small) + 6f
          val tokenText = f.tokens(tokens)
          p.textAt(tokenText, sx, baseline, num(18f, pal.ink))
          sx += p.textWidth(tokenText, num(18f, pal.ink)) + 6f
          val unit = f.s("tokenUnit")
          p.textAt(unit, sx, baseline, small)
          sx += p.textWidth(unit, small) + 4f
          val periodValue = f.referenceValue(total, periodMissing, daily.any { it.acpEstimate != null })
          val paidText = "${f.text("valueBasis")} $periodValue · ${f.s("paid")} ${f.money(paid)}"
          if (periodMissing) {
            p.fitText(paidText, left, by + figureHeight, small, width, minScale = 0.8f)
          } else {
            p.fitText(paidText, sx, by + (figureHeight - p.lineHeight(small)) / 2, small, left + width - sx, Align.End, minScale = 0.8f)
          }
          by += summaryHeight + 8f
          breakdownSplit(rows, tokens, breakdown, left, by, width, rowHeight)
        }
        WidgetFamily.Medium -> {
          val left = 16f
          val leftWidth = 124f
          var y = 15f
          p.fitText(todayLabel, left, y, small, leftWidth)
          y += p.lineHeight(small) + 4f
          y += tokenFigure(today.totalTokens, left, y, leftWidth, 36f)
          p.fitText(todayValue, left, y, small, leftWidth, minScale = 0.8f)
          val rows = breakdown.ranked(3) { breakdown.value(today, it) }
          val rowStyle = sys(10.5f, pal.ink2)
          val rowHeight = max(6f, max(p.lineHeight(rowStyle), p.lineHeight(num(14f, pal.ink))))
          var ry = h - 12f - (rows.size * rowHeight + max(0, rows.size - 1) * 4f)
          for ((key, value) in rows) {
            p.circle(left + 3f, ry + rowHeight / 2, 3f, breakdown.rowColor(key, pal))
            val amount = breakdown.amount(value, f)
            val amountStyle = num(14f, pal.ink)
            val amountWidth = p.textWidth(amount, amountStyle)
            p.text(amount, left + leftWidth - amountWidth, ry + (rowHeight - p.lineHeight(amountStyle)) / 2, amountStyle)
            p.fitText(breakdown.rowLabel(key, f), left + 11f, ry + (rowHeight - p.lineHeight(rowStyle)) / 2, rowStyle, leftWidth - 11f - amountWidth - 7f)
            ry += rowHeight + 4f
          }
          val right = w - 16f
          val chartLeft = left + leftWidth + 14f
          val dateStyle = sys(10f, pal.ink3)
          val datesTop = h - 12f - p.lineHeight(dateStyle)
          val barsBottom = datesTop - 4f
          val barsHeight = min(130f, max(30f, barsBottom - 15f - p.lineHeight(sys(10f, pal.ink3)) - 5f - 6f)).let { if (it > 80f) 80f + (it - 80f) * 0.8f else it }
          averageLegend(averageLabel, right, barsBottom - barsHeight - 5f - p.lineHeight(sys(10f, pal.ink3)))
          p.dailyBars(daily.takeLast(14), breakdown, RectF(chartLeft, barsBottom - barsHeight, right, barsBottom), gap = 4f, average = average)
          p.text(f.monthDay(days[max(0, days.size - 14)]), chartLeft, datesTop, dateStyle)
          p.text(todayLabel, chartLeft, datesTop, dateStyle, right - chartLeft, Align.End)
        }
      }
    }

    private fun breakdownSplit(
      rows: List<Pair<Int, Double>>, total: Double, breakdown: UsageBreakdown, x: Float, y: Float, width: Float, rowHeight: Float,
    ) {
      val sum = max(total, 0.0001)
      val available = width - max(0, rows.size - 1) * 2f
      var bx = x
      for ((key, value) in rows) {
        val part = max(6f, (value / sum).toFloat() * available)
        p.fillRect(RectF(bx, y, bx + part, y + 4f), 2f, breakdown.rowColor(key, pal))
        bx += part + 2f
      }
      val style = sys(10.5f, pal.ink2)
      val percentStyle = sys(10.5f, pal.ink3)
      val amountStyle = num(14f, pal.ink)
      rows.forEachIndexed { index, (key, value) ->
        val cy = y + 4f + 8f + index * (rowHeight + 3f)
        p.circle(x + 3f, cy + rowHeight / 2, 3f, breakdown.rowColor(key, pal))
        val amount = breakdown.amount(value, f)
        val amountWidth = p.textWidth(amount, amountStyle)
        p.text(amount, x + width - amountWidth, cy + (rowHeight - p.lineHeight(amountStyle)) / 2, amountStyle)
        val percent = "${(value / sum * 100).roundToInt()}%"
        val percentWidth = p.textWidth(percent, percentStyle)
        val labelWidth = width - 11f - percentWidth - 5f - amountWidth - 7f
        val used = p.fitText(breakdown.rowLabel(key, f), x + 11f, cy + (rowHeight - p.lineHeight(style)) / 2, style, max(10f, labelWidth))
        p.text(percent, x + 11f + used + 5f, cy + (rowHeight - p.lineHeight(percentStyle)) / 2, percentStyle)
      }
    }
  }
}
