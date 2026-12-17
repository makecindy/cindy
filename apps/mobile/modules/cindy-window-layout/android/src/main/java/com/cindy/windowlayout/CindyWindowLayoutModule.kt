package com.cindy.windowlayout

import android.content.BroadcastReceiver
import android.content.Context
import android.content.Intent
import android.content.IntentFilter
import android.os.PowerManager
import android.util.Log
import android.view.ViewTreeObserver
import android.view.Window
import androidx.core.content.ContextCompat
import androidx.window.layout.FoldingFeature
import androidx.window.layout.WindowInfoTracker
import com.facebook.react.bridge.ReactContext
import com.facebook.react.interfaces.ExtraWindowEventListener
import expo.modules.kotlin.AppContext
import expo.modules.kotlin.modules.Module
import expo.modules.kotlin.modules.ModuleDefinition
import expo.modules.kotlin.viewevent.EventDispatcher
import expo.modules.kotlin.views.ExpoView
import java.util.WeakHashMap
import kotlinx.coroutines.CoroutineScope
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.Job
import kotlinx.coroutines.cancel
import kotlinx.coroutines.flow.catch
import kotlinx.coroutines.launch

class CindyWindowLayoutModule : Module() {
  private var registeredContext: ReactContext? = null
  private val extraWindows = WeakHashMap<Window, Unit>()
  private val extraWindowListener = object : ExtraWindowEventListener {
    override fun onExtraWindowCreate(window: Window) {
      val activity = appContext.currentActivity ?: return
      activity.runOnUiThread {
        extraWindows[window] = Unit
        AndroidFrameRateHelper.applyToWindow(activity, window)
      }
    }

    override fun onExtraWindowDestroy(window: Window) {
      extraWindows.remove(window)
    }
  }

  private val powerSaveReceiver = object : BroadcastReceiver() {
    override fun onReceive(context: Context, intent: Intent) {
      val activity = appContext.currentActivity ?: return
      runCatching {
        AndroidFrameRateHelper.applyToActivity(activity)
        extraWindows.keys.toList().forEach { AndroidFrameRateHelper.applyToWindow(activity, it) }
        AndroidFrameRateHelper.boostExtraWindows(activity, retries = 0)
      }
    }
  }

  override fun definition() = ModuleDefinition {
    Name("CindyWindowLayout")
    Constant("windowLayoutAvailable") { true }
    OnCreate {
      (appContext.reactContext as? ReactContext)?.let { context ->
        context.addExtraWindowEventListener(extraWindowListener)
        ContextCompat.registerReceiver(
          context,
          powerSaveReceiver,
          IntentFilter(PowerManager.ACTION_POWER_SAVE_MODE_CHANGED),
          ContextCompat.RECEIVER_NOT_EXPORTED,
        )
        registeredContext = context
      }
    }
    OnDestroy {
      registeredContext?.let { context ->
        context.removeExtraWindowEventListener(extraWindowListener)
        context.unregisterReceiver(powerSaveReceiver)
        registeredContext = null
      }
    }
    Function("boostWindowFrameRate") {
      val activity = appContext.currentActivity ?: return@Function Unit
      activity.runOnUiThread { AndroidFrameRateHelper.boostExtraWindows(activity) }
    }
    View(CindyWindowLayoutView::class) {
      Events("onGeometryChange")
    }
  }
}

class CindyWindowLayoutView(context: Context, appContext: AppContext) : ExpoView(context, appContext) {
  private val onGeometryChange by EventDispatcher()
  private var scope: CoroutineScope? = null
  private var folds: List<FoldingFeature> = emptyList()
  private var lastGeometry: Map<String, Any>? = null
  private val layoutListener = ViewTreeObserver.OnGlobalLayoutListener { publishGeometry() }

  init {
    importantForAccessibility = IMPORTANT_FOR_ACCESSIBILITY_NO_HIDE_DESCENDANTS
    isClickable = false
    isFocusable = false
    isEnabled = false
  }

  override fun onAttachedToWindow() {
    super.onAttachedToWindow()
    lastGeometry = null
    viewTreeObserver.addOnGlobalLayoutListener(layoutListener)
    val activity = appContext.currentActivity ?: return
    AndroidFrameRateHelper.applyToActivity(activity)
    scope = CoroutineScope(Job() + Dispatchers.Main.immediate).also { observer ->
      observer.launch {
        WindowInfoTracker.getOrCreate(context).windowLayoutInfo(activity)
          .catch { error ->
            Log.w("CindyWindowLayout", "Fold observation unavailable", error)
            folds = emptyList()
            publishGeometry()
          }
          .collect { info ->
            folds = info.displayFeatures.filterIsInstance<FoldingFeature>().filter { it.isSeparating }
            publishGeometry()
          }
      }
    }
  }

  override fun onDetachedFromWindow() {
    viewTreeObserver.removeOnGlobalLayoutListener(layoutListener)
    scope?.cancel()
    scope = null
    folds = emptyList()
    lastGeometry = null
    super.onDetachedFromWindow()
  }

  private fun publishGeometry() {
    if (!isAttachedToWindow || width <= 0 || height <= 0) return
    val density = resources.displayMetrics.density
    val origin = IntArray(2)
    getLocationInWindow(origin)
    val regions = folds.map { fold ->
      val bounds = fold.bounds
      mapOf(
        "kind" to "division",
        "x" to (bounds.left - origin[0]) / density,
        "y" to (bounds.top - origin[1]) / density,
        "width" to bounds.width() / density,
        "height" to bounds.height() / density,
      )
    }
    val geometry: Map<String, Any> = mapOf(
      "width" to width / density,
      "height" to height / density,
      "regions" to regions,
      "reservedRegionsSupported" to true,
    )
    if (geometry == lastGeometry) return
    lastGeometry = geometry
    onGeometryChange(geometry)
  }
}
