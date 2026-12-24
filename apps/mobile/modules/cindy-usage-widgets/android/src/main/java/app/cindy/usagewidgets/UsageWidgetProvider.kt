package app.cindy.usagewidgets

import android.app.PendingIntent
import android.appwidget.AppWidgetManager
import android.appwidget.AppWidgetProvider
import android.content.ComponentName
import android.content.Context
import android.content.Intent
import android.content.pm.PackageManager
import android.content.res.Configuration
import android.graphics.Bitmap
import android.os.Build
import android.os.Bundle
import android.util.Log
import android.util.SizeF
import android.widget.RemoteViews
import kotlin.math.roundToInt
import kotlin.math.sqrt

internal const val WIDGET_DEFAULT_DIMENSION_DP = 160f
internal const val WIDGET_FALLBACK_DENSITY_SCALE = 0.5f
internal const val WIDGET_FALLBACK_MAX_DENSITY = 1.5f
internal const val WIDGET_FALLBACK_BITMAP_BUDGET_BYTES = 256L * 1024L

internal fun sanitizeWidgetDimensionDp(
  value: Float?,
  fallback: Float = WIDGET_DEFAULT_DIMENSION_DP,
): Float {
  if (value != null && value.isFinite() && value > 0f) return value
  return if (fallback.isFinite() && fallback > 0f) fallback else WIDGET_DEFAULT_DIMENSION_DP
}

internal fun sanitizeWidgetDimensionsDp(
  widthDp: Float?,
  heightDp: Float?,
  fallbackWidth: Float = WIDGET_DEFAULT_DIMENSION_DP,
  fallbackHeight: Float = WIDGET_DEFAULT_DIMENSION_DP,
): Pair<Float, Float> =
  sanitizeWidgetDimensionDp(widthDp, fallbackWidth) to sanitizeWidgetDimensionDp(heightDp, fallbackHeight)

internal fun widgetBitmapPixelSize(widthDp: Float, heightDp: Float, density: Float): Pair<Int, Int> {
  val (safeWidth, safeHeight) = sanitizeWidgetDimensionsDp(widthDp, heightDp)
  val safeDensity = if (density.isFinite() && density > 0f) density else Float.MIN_VALUE
  val pxWidth = maxOf(1, (safeWidth * safeDensity).roundToInt())
  val pxHeight = maxOf(1, (safeHeight * safeDensity).roundToInt())
  return pxWidth to pxHeight
}

internal fun widgetBitmapByteSize(widthDp: Float, heightDp: Float, density: Float): Long {
  val (pxWidth, pxHeight) = widgetBitmapPixelSize(widthDp, heightDp, density)
  return pxWidth.toLong() * pxHeight.toLong() * 4L
}

internal fun computeWidgetDrawDensity(
  widthDp: Float,
  heightDp: Float,
  displayDensity: Float,
  budgetBytes: Long,
  maxDensity: Float = displayDensity,
): Float {
  val (safeWidth, safeHeight) = sanitizeWidgetDimensionsDp(widthDp, heightDp)
  val safeDisplay = if (displayDensity.isFinite() && displayDensity > 0f) displayDensity else 1f
  val safeMax = if (maxDensity.isFinite() && maxDensity > 0f) maxDensity else safeDisplay
  val safeBudget = budgetBytes.coerceAtLeast(4L)
  var density = minOf(safeDisplay, safeMax)
  if (widgetBitmapByteSize(safeWidth, safeHeight, density) <= safeBudget) return density

  val target = sqrt(safeBudget.toDouble() / (4.0 * safeWidth.toDouble() * safeHeight.toDouble())).toFloat()
  if (target.isFinite() && target > 0f && target < density) {
    density = target
  }

  while (widgetBitmapByteSize(safeWidth, safeHeight, density) > safeBudget) {
    val (pxWidth, pxHeight) = widgetBitmapPixelSize(safeWidth, safeHeight, density)
    if (pxWidth <= 1 && pxHeight <= 1) break
    val next = density * 0.95f
    if (!next.isFinite() || next <= 0f || next >= density) break
    density = next
  }
  return density
}

internal fun <T, B> runWidgetUpdateWithFallback(
  renderPrimary: (track: (B) -> Unit) -> T,
  renderFallback: (track: (B) -> Unit) -> T,
  applyUpdate: (T) -> Unit,
  recycle: (B) -> Unit,
  onFailure: (phase: String, error: Throwable) -> Unit = { _, _ -> },
): Boolean {
  fun execute(phase: String, render: (track: (B) -> Unit) -> T): Boolean {
    val bitmaps = mutableListOf<B>()
    return try {
      val views = render { bitmaps.add(it) }
      applyUpdate(views)
      true
    } catch (error: Throwable) {
      runCatching { onFailure(phase, error) }
      false
    } finally {
      for (bitmap in bitmaps) {
        runCatching { recycle(bitmap) }
      }
      bitmaps.clear()
    }
  }
  if (execute("primary", renderPrimary)) return true
  return execute("fallback", renderFallback)
}

abstract class UsageWidgetProviderBase(private val kind: WidgetKind) : AppWidgetProvider() {
  override fun onUpdate(context: Context, manager: AppWidgetManager, appWidgetIds: IntArray) {
    updateAsync(context, appWidgetIds, kind, goAsync())
  }

  override fun onAppWidgetOptionsChanged(context: Context, manager: AppWidgetManager, appWidgetId: Int, newOptions: Bundle) {
    updateAsync(context, intArrayOf(appWidgetId), kind, goAsync())
  }

  override fun onReceive(context: Context, intent: Intent) {
    if (intent.action == ACTION_RENDER_PREVIEWS && context.applicationInfo.flags and android.content.pm.ApplicationInfo.FLAG_DEBUGGABLE != 0) {
      renderPreviews(context, intent.getStringExtra("variant") ?: "multi", intent.getFloatExtra("width", 0f), intent.getFloatExtra("height", 0f))
      return
    }
    super.onReceive(context, intent)
  }

  override fun onDeleted(context: Context, appWidgetIds: IntArray) {
    for (id in appWidgetIds) WidgetStore.forget(context, id)
  }

  companion object {
    private const val TAG = "CindyUsageWidgets"

    const val ACTION_RENDER_PREVIEWS = "app.cindy.usagewidgets.RENDER_PREVIEWS"

    private fun renderPreviews(context: Context, variant: String, width: Float, height: Float) {
      val directory = java.io.File(context.cacheDir, "widget-previews").apply { mkdirs() }
      val sizes = if (width > 0 && height > 0) mapOf(WidgetFamily.of(width, height) to Pair(width, height)) else mapOf(
        WidgetFamily.Small to Pair(158f, 158f), WidgetFamily.Medium to Pair(338f, 158f), WidgetFamily.Large to Pair(338f, 354f),
      )
      val states = if (variant == "empty") mapOf("empty" to WidgetState.Empty) else mapOf(variant to WidgetSamples.state(variant))
      for ((name, state) in states) for ((family, size) in sizes) for (dark in listOf(false, true)) for (kind in WidgetKind.values()) {
        val bitmap = WidgetRenderer.render(context, kind, state, size.first, size.second, 3f, dark, family = family)
        java.io.File(directory, "${kind.name.lowercase()}-$name-${family.name.lowercase()}${if (width > 0) "-${width.toInt()}x${height.toInt()}" else ""}-${if (dark) "dark" else "light"}.png").outputStream().use {
          bitmap.compress(android.graphics.Bitmap.CompressFormat.PNG, 100, it)
        }
      }
    }

    private val redraw = java.util.concurrent.Executors.newSingleThreadExecutor { task -> Thread(task, "cindy-usage-widgets").apply { isDaemon = true } }
    private val redrawQueued = java.util.concurrent.atomic.AtomicBoolean(false)

    private fun logWidgetFailure(stage: String, error: Throwable) {
      runCatching {
        val causeName = error.cause?.javaClass?.simpleName
        val summary = if (causeName != null) "${error.javaClass.simpleName}($causeName)" else error.javaClass.simpleName
        Log.w(TAG, "widget update failed at $stage: $summary")
      }
    }

    fun updateAllAsync(context: Context) {
      val app = context.applicationContext
      if (!redrawQueued.compareAndSet(false, true)) return
      redraw.execute {
        redrawQueued.set(false)
        try {
          updateAll(app)
        } catch (error: Throwable) {
          logWidgetFailure("updateAllAsync", error)
        }
      }
    }

    fun updateAsync(context: Context, appWidgetIds: IntArray, kind: WidgetKind, pending: PendingResult? = null) {
      val app = context.applicationContext
      redraw.execute {
        try {
          val manager = AppWidgetManager.getInstance(app)
          for (id in appWidgetIds) {
            try {
              update(app, manager, id, kind)
            } catch (error: Throwable) {
              logWidgetFailure("updateAsync", error)
            }
          }
        } catch (error: Throwable) {
          logWidgetFailure("updateAsync.init", error)
        } finally {
          pending?.finish()
        }
      }
    }

    fun updateAll(context: Context) {
      val manager = AppWidgetManager.getInstance(context)
      for ((provider, kind) in listOf(QuotaWidgetProvider::class.java to WidgetKind.Quota, UsageWidgetProvider::class.java to WidgetKind.Usage)) {
        for (id in manager.getAppWidgetIds(ComponentName(context, provider))) {
          try {
            update(context, manager, id, kind)
          } catch (error: Throwable) {
            logWidgetFailure("updateAll", error)
          }
        }
      }
    }

    fun update(context: Context, manager: AppWidgetManager, appWidgetId: Int, kind: WidgetKind) {
      val options = manager.getAppWidgetOptions(appWidgetId)
      val computer = WidgetStore.computerOf(context, appWidgetId)
      if (computer != WidgetStore.AUTO) WidgetStore.recordPin(context, computer)
      val loaded = WidgetStore.loadState(context, computer)
      val arranged = if (kind == WidgetKind.Quota) {
        loaded.arranged(WidgetStore.pinnedOf(context, appWidgetId), WidgetStore.hiddenOf(context, appWidgetId))
      } else {
        null
      }
      val state = arranged?.first ?: loaded
      val pinnedCount = arranged?.second ?: 0
      val now = System.currentTimeMillis()
      val sizes = if (Build.VERSION.SDK_INT >= 31) {
        options.getParcelableArrayList<SizeF>(AppWidgetManager.OPTION_APPWIDGET_SIZES)?.filter {
          it.width.isFinite() && it.width > 0f && it.height.isFinite() && it.height > 0f
        }
      } else {
        null
      }
      val landscape = context.resources.configuration.orientation == Configuration.ORIENTATION_LANDSCAPE
      val resolvedWidth = sanitizeWidgetDimensionDp(
        (if (landscape) options.getInt(AppWidgetManager.OPTION_APPWIDGET_MAX_WIDTH) else options.getInt(AppWidgetManager.OPTION_APPWIDGET_MIN_WIDTH)).toFloat(),
      )
      val resolvedHeight = sanitizeWidgetDimensionDp(
        (if (landscape) options.getInt(AppWidgetManager.OPTION_APPWIDGET_MIN_HEIGHT) else options.getInt(AppWidgetManager.OPTION_APPWIDGET_MAX_HEIGHT)).toFloat(),
      )
      val firstSize = sizes?.firstOrNull()
      val (fallbackWidth, fallbackHeight) = sanitizeWidgetDimensionsDp(
        firstSize?.width,
        firstSize?.height,
        resolvedWidth,
        resolvedHeight,
      )
      val fallbackMaxDensity = minOf(context.resources.displayMetrics.density * WIDGET_FALLBACK_DENSITY_SCALE, WIDGET_FALLBACK_MAX_DENSITY)
      runWidgetUpdateWithFallback(
        renderPrimary = { track ->
          if (!sizes.isNullOrEmpty() && Build.VERSION.SDK_INT >= 31) {
            val distinct = sizes.distinctBy { "${it.width.toInt()}x${it.height.toInt()}" }.take(4)
            RemoteViews(distinct.associateWith {
              buildViews(context, kind, state, it.width, it.height, distinct.size, now, pinnedCount, track)
            })
          } else {
            buildViews(context, kind, state, resolvedWidth, resolvedHeight, 1, now, pinnedCount, track)
          }
        },
        renderFallback = { track ->
          buildViews(
            context,
            kind,
            state,
            fallbackWidth,
            fallbackHeight,
            4,
            now,
            pinnedCount,
            track,
            maxDensity = fallbackMaxDensity,
            maxBudgetBytes = WIDGET_FALLBACK_BITMAP_BUDGET_BYTES,
          )
        },
        applyUpdate = { views -> manager.updateAppWidget(appWidgetId, views) },
        recycle = { bitmap -> if (!bitmap.isRecycled) bitmap.recycle() },
        onFailure = { phase, error -> logWidgetFailure("update.$phase", error) },
      )
    }

    private fun buildViews(
      context: Context,
      kind: WidgetKind,
      state: WidgetState,
      width: Float,
      height: Float,
      sharedBy: Int,
      now: Long,
      pinnedCount: Int,
      trackBitmap: (Bitmap) -> Unit,
      maxDensity: Float = context.resources.displayMetrics.density,
      maxBudgetBytes: Long = Long.MAX_VALUE,
    ): RemoteViews {
      val (safeWidth, safeHeight) = sanitizeWidgetDimensionsDp(width, height)
      val metrics = context.resources.displayMetrics
      val normalBudget = maxOf(1L, metrics.widthPixels.toLong() * metrics.heightPixels * 4 * 3 / 2 / (2 * sharedBy))
      val budget = minOf(normalBudget, maxBudgetBytes)
      val density = computeWidgetDrawDensity(safeWidth, safeHeight, metrics.density, budget, maxDensity)
      val views = RemoteViews(context.packageName, R.layout.cindy_usage_widget)
      val description = describe(context, kind, state)
      for ((dark, id) in listOf(false to R.id.cindy_usage_widget_image, true to R.id.cindy_usage_widget_image_dark)) {
        val bitmap = WidgetRenderer.render(context, kind, state, safeWidth, safeHeight, density, dark, now, pinnedCount = pinnedCount)
        trackBitmap(bitmap)
        views.setImageViewBitmap(id, bitmap)
        views.setContentDescription(id, description)
      }
      openAppIntent(context)?.let { views.setOnClickPendingIntent(R.id.cindy_usage_widget_root, it) }
      return views
    }

    private fun describe(context: Context, kind: WidgetKind, state: WidgetState): String {
      val format = WidgetFormat(context, state.snapshotOrNull, System.currentTimeMillis())
      val title = format.text(if (kind == WidgetKind.Quota) "quotaName" else "usageName")
      val snapshot = state.snapshotOrNull ?: return title
      return when (kind) {
        WidgetKind.Quota -> title + ": " + snapshot.sources.joinToString(", ") { source ->
          listOfNotNull(source.name, source.value?.let { it + (source.unit ?: "") }).joinToString(" ")
        }
        WidgetKind.Usage -> {
          val today = snapshot.usage.daily.lastOrNull()
          if (today == null) title else "$title: ${format.tokens(today.totalTokens)} ${format.s("tokenUnit")}"
        }
      }
    }

    private fun launchIntent(context: Context): Intent? {
      val launch = context.packageManager.getLaunchIntentForPackage(context.packageName) ?: return null
      val entry = launch.component ?: return launch
      val target = try {
        context.packageManager.getActivityInfo(entry, PackageManager.MATCH_DISABLED_COMPONENTS).targetActivity
      } catch (_: PackageManager.NameNotFoundException) {
        null
      }
      if (target == null) return launch
      val className = if (target.startsWith(".")) "${context.packageName}$target" else target
      return launch.setClassName(context, className)
    }

    private fun openAppIntent(context: Context): PendingIntent? {
      val launch = launchIntent(context) ?: return null
      launch.addFlags(Intent.FLAG_ACTIVITY_NEW_TASK or Intent.FLAG_ACTIVITY_RESET_TASK_IF_NEEDED)
      return PendingIntent.getActivity(context, 0, launch, PendingIntent.FLAG_IMMUTABLE or PendingIntent.FLAG_UPDATE_CURRENT)
    }
  }
}

class QuotaWidgetProvider : UsageWidgetProviderBase(WidgetKind.Quota)

class UsageWidgetProvider : UsageWidgetProviderBase(WidgetKind.Usage)
