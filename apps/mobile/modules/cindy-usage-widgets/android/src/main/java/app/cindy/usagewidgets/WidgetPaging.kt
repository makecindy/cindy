package app.cindy.usagewidgets

import kotlin.math.max
import kotlin.math.min

enum class WidgetFamily(val refWidth: Float, val refHeight: Float) {
  Strip(110f, 48f), Small(158f, 158f), Medium(338f, 158f), Large(338f, 354f);

  companion object {
    fun of(widthDp: Float, heightDp: Float): WidgetFamily = when {
      heightDp < 120f && widthDp >= 250f && widthDp >= heightDp * 1.4f -> Strip
      widthDp < 220f -> Small
      heightDp >= 240f -> Large
      else -> Medium
    }
  }
}

internal const val WIDGET_PAGER_WIDTH_DP = 56f
internal const val WIDGET_PAGER_HEIGHT_DP = 24f
internal const val WIDGET_PAGER_MARGIN_DP = 6f
internal const val WIDGET_PAGER_GAP_DP = 4f

data class WidgetPagerGeometry(
  val viewWidthDp: Float,
  val viewHeightDp: Float,
  val scale: Float,
  val boxLeftDp: Float,
  val boxTopDp: Float,
  val boxWidthDp: Float,
  val boxHeightDp: Float,
  val layoutLeft: Float,
  val layoutTop: Float,
  val layoutWidth: Float,
  val layoutHeight: Float,
) {
  val layoutRight: Float get() = layoutLeft + layoutWidth
  val layoutBottom: Float get() = layoutTop + layoutHeight
}

internal fun widgetPagerGeometry(widthDp: Float, heightDp: Float, scale: Float): WidgetPagerGeometry {
  val safeWidth = if (widthDp.isFinite() && widthDp > 0f) widthDp else 160f
  val safeHeight = if (heightDp.isFinite() && heightDp > 0f) heightDp else 160f
  val safeScale = if (scale.isFinite() && scale > 0f) scale else 1f
  val visibleRight = max(0f, safeWidth - WIDGET_PAGER_MARGIN_DP)
  val rawLeft = max(0f, visibleRight - WIDGET_PAGER_WIDTH_DP)
  val leftDp = rawLeft
  val topDp = min(WIDGET_PAGER_MARGIN_DP, safeHeight)
  val boxWidth = max(0f, visibleRight - rawLeft)
  val boxHeight = max(0f, min(safeHeight, WIDGET_PAGER_MARGIN_DP + WIDGET_PAGER_HEIGHT_DP) - topDp)
  return WidgetPagerGeometry(
    viewWidthDp = safeWidth,
    viewHeightDp = safeHeight,
    scale = safeScale,
    boxLeftDp = leftDp,
    boxTopDp = topDp,
    boxWidthDp = boxWidth,
    boxHeightDp = boxHeight,
    layoutLeft = leftDp / safeScale,
    layoutTop = topDp / safeScale,
    layoutWidth = boxWidth / safeScale,
    layoutHeight = boxHeight / safeScale,
  )
}

data class WidgetQuotaPage(
  val rows: List<WidgetSource>,
  val index: Int,
  val count: Int,
) {
  val hasPager: Boolean get() = count > 1
  val label: String? get() = if (count > 1) "${index + 1}/$count" else null
}

internal fun widgetPagerReserveRight(scale: Float, family: WidgetFamily): Float = when (family) {
  WidgetFamily.Strip -> (WIDGET_PAGER_WIDTH_DP + WIDGET_PAGER_MARGIN_DP + WIDGET_PAGER_GAP_DP) / max(1e-4f, scale)
  else -> 0f
}

internal fun widgetPagerReserveTop(scale: Float, family: WidgetFamily): Float = when (family) {
  WidgetFamily.Strip -> 0f
  else -> (WIDGET_PAGER_MARGIN_DP + WIDGET_PAGER_HEIGHT_DP + WIDGET_PAGER_GAP_DP) / max(1e-4f, scale)
}

internal fun widgetQuotaCapacity(family: WidgetFamily, layoutWidth: Float, reservedRight: Float = 0f): Int = when (family) {
  WidgetFamily.Small -> 4
  WidgetFamily.Medium -> 6
  WidgetFamily.Large -> 7
  WidgetFamily.Strip -> ((layoutWidth - reservedRight - 20f) / 66f).toInt().coerceIn(1, 6)
}

internal fun widgetQuotaRows(
  sources: List<WidgetSource>,
  pinnedCount: Int,
  layoutWidth: Float,
  family: WidgetFamily,
  paged: Boolean,
  page: Int,
  scale: Float = 1f,
): WidgetQuotaPage {
  val pinned = pinnedCount.coerceIn(0, sources.size)
  val rest = sources.drop(pinned)
  val subscriptions = rest.filter { it.kind == "subscription" }
  val pool = if (family == WidgetFamily.Strip || family == WidgetFamily.Small) {
    sources.take(pinned) + (if (subscriptions.isEmpty()) rest else subscriptions)
  } else {
    sources
  }
  val reservedRight = if (paged) widgetPagerReserveRight(scale, family) else 0f
  val capacity = widgetQuotaCapacity(family, layoutWidth, reservedRight)
  if (!paged) return WidgetQuotaPage(pool.take(capacity), 0, 1)
  val count = max(1, (pool.size + capacity - 1) / capacity)
  val index = if (count <= 1) 0 else ((page % count) + count) % count
  val rows = pool.drop(index * capacity).take(capacity)
  return WidgetQuotaPage(rows, index, count)
}

internal fun describeQuotaSources(
  title: String,
  sources: List<WidgetSource>,
  page: WidgetQuotaPage?,
): String {
  val visibleSources = if (page?.hasPager == true) page.rows else sources
  return title + ": " + visibleSources.joinToString(", ") { source ->
    listOfNotNull(source.name, source.value?.let { it + (source.unit ?: "") }).joinToString(" ")
  }
}
