package app.cindy.entrywidget

import android.app.PendingIntent
import android.appwidget.AppWidgetManager
import android.appwidget.AppWidgetProvider
import android.content.ComponentName
import android.content.Context
import android.content.Intent
import android.content.res.Configuration
import android.net.Uri
import android.os.Bundle
import android.view.View
import android.widget.RemoteViews
import java.io.File

class EntryWidgetProvider : AppWidgetProvider() {
  override fun onUpdate(context: Context, manager: AppWidgetManager, appWidgetIds: IntArray) {
    for (appWidgetId in appWidgetIds) render(context, manager, appWidgetId, null)
  }

  override fun onAppWidgetOptionsChanged(context: Context, manager: AppWidgetManager, appWidgetId: Int, newOptions: Bundle) {
    render(context, manager, appWidgetId, newOptions)
  }

  override fun onDeleted(context: Context, appWidgetIds: IntArray) {
    for (appWidgetId in appWidgetIds) EntryWidgetStore.forget(context, appWidgetId)
  }

  companion object {
    private const val TWO_CELLS_DP = 110f
    private const val COMPACT_NAME_MIN_DP = 56f
    private const val ROW_HEIGHT_RATIO = 0.62f
    private const val UNKNOWN_SIZE_DP = 110f

    private enum class Shape { CARD, COMPACT, ROW }

    private fun shape(widthDp: Float, heightDp: Float): Shape = when {
      widthDp < TWO_CELLS_DP -> Shape.COMPACT
      heightDp < widthDp * ROW_HEIGHT_RATIO -> Shape.ROW
      else -> Shape.CARD
    }

    private fun layoutFor(shape: Shape): Int = when (shape) {
      Shape.CARD -> R.layout.cindy_entry_widget
      Shape.COMPACT -> R.layout.cindy_entry_widget_compact
      Shape.ROW -> R.layout.cindy_entry_widget_row
    }

    private fun sizeDp(context: Context, options: Bundle?): Pair<Float, Float> {
      if (options == null) return UNKNOWN_SIZE_DP to UNKNOWN_SIZE_DP
      val landscape = context.resources.configuration.orientation == Configuration.ORIENTATION_LANDSCAPE
      val width = options.getInt(
        if (landscape) AppWidgetManager.OPTION_APPWIDGET_MAX_WIDTH else AppWidgetManager.OPTION_APPWIDGET_MIN_WIDTH,
      ).takeIf { it > 0 }?.toFloat() ?: UNKNOWN_SIZE_DP
      val height = options.getInt(
        if (landscape) AppWidgetManager.OPTION_APPWIDGET_MIN_HEIGHT else AppWidgetManager.OPTION_APPWIDGET_MAX_HEIGHT,
      ).takeIf { it > 0 }?.toFloat() ?: UNKNOWN_SIZE_DP
      return width to height
    }

    private fun render(context: Context, manager: AppWidgetManager, appWidgetId: Int, options: Bundle?) {
      val bundle = options ?: runCatching { manager.getAppWidgetOptions(appWidgetId) }.getOrNull()
      val (widthDp, heightDp) = sizeDp(context, bundle)
      val shape = shape(widthDp, heightDp)
      val views = RemoteViews(context.packageName, layoutFor(shape))
      val targets = EntryWidgetStore.targets(context)
      val selected = EntryWidgetStore.selection(context, appWidgetId)
      val target = targets.firstOrNull { it.id == selected } ?: targets.firstOrNull()
      if (target == null) {
        if (shape == Shape.CARD) {
          views.setTextViewText(R.id.cindy_entry_widget_title, context.getString(R.string.cindy_entry_widget_empty))
          views.setTextViewText(R.id.cindy_entry_widget_subtitle, "")
          views.setViewVisibility(R.id.cindy_entry_widget_icon, View.GONE)
        } else {
          views.setViewVisibility(R.id.cindy_entry_widget_title, View.GONE)
          views.setViewVisibility(R.id.cindy_entry_widget_icon, View.VISIBLE)
          views.setImageViewResource(R.id.cindy_entry_widget_icon, context.applicationInfo.icon)
        }
        views.setOnClickPendingIntent(R.id.cindy_entry_widget_root, launch(context, null, appWidgetId))
        views.setContentDescription(R.id.cindy_entry_widget_root, context.getString(R.string.cindy_entry_widget_empty))
      } else {
        val showName = shape != Shape.COMPACT || heightDp >= COMPACT_NAME_MIN_DP
        views.setViewVisibility(R.id.cindy_entry_widget_title, if (showName) View.VISIBLE else View.GONE)
        if (showName) views.setTextViewText(R.id.cindy_entry_widget_title, target.title)
        if (shape == Shape.CARD) {
          val showSubtitle = heightDp >= TWO_CELLS_DP
          views.setViewVisibility(R.id.cindy_entry_widget_subtitle, if (showSubtitle) View.VISIBLE else View.GONE)
          if (showSubtitle) views.setTextViewText(R.id.cindy_entry_widget_subtitle, target.subtitle)
        }
        views.setViewVisibility(R.id.cindy_entry_widget_icon, View.VISIBLE)
        val icon = icon(target)
        if (icon != null) views.setImageViewBitmap(R.id.cindy_entry_widget_icon, icon)
        else views.setImageViewResource(R.id.cindy_entry_widget_icon, context.applicationInfo.icon)
        views.setContentDescription(
          R.id.cindy_entry_widget_root,
          listOf(target.title, target.subtitle).filter { it.isNotEmpty() }.joinToString(", "),
        )
        views.setOnClickPendingIntent(R.id.cindy_entry_widget_root, launch(context, target.url, appWidgetId))
      }
      manager.updateAppWidget(appWidgetId, views)
    }

    private fun icon(target: EntryTarget) = target.iconFile
      ?.let(::File)
      ?.takeIf { it.exists() }
      ?.let { file -> runCatching { file.readBytes() }.getOrNull() }
      ?.let { bytes -> runCatching { android.graphics.BitmapFactory.decodeByteArray(bytes, 0, bytes.size) }.getOrNull() }

    private fun launch(context: Context, url: String?, appWidgetId: Int): PendingIntent {
      val intent = (context.packageManager.getLaunchIntentForPackage(context.packageName) ?: Intent())
        .apply {
          addFlags(Intent.FLAG_ACTIVITY_NEW_TASK or Intent.FLAG_ACTIVITY_CLEAR_TOP)
          setPackage(context.packageName)
          if (url != null) {
            action = Intent.ACTION_VIEW
            data = Uri.parse(url)
          }
        }
      return PendingIntent.getActivity(
        context,
        appWidgetId,
        intent,
        PendingIntent.FLAG_UPDATE_CURRENT or PendingIntent.FLAG_IMMUTABLE,
      )
    }

    fun refreshAll(context: Context) {
      val app = context.applicationContext
      val manager = AppWidgetManager.getInstance(app) ?: return
      val ids = manager.getAppWidgetIds(ComponentName(app, EntryWidgetProvider::class.java))
      if (ids.isEmpty()) return
      for (appWidgetId in ids) render(app, manager, appWidgetId, null)
    }
  }
}
