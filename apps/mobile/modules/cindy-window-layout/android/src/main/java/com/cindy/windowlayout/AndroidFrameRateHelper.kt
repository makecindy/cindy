package com.cindy.windowlayout

import android.app.Activity
import android.os.Build
import android.os.PowerManager
import android.view.Choreographer
import android.view.Display
import android.view.View
import android.view.Window
import android.view.WindowManager
import android.view.inspector.WindowInspector
import kotlin.math.abs

internal object AndroidFrameRateHelper {
  private fun powerSaving(activity: Activity) =
    activity.getSystemService(PowerManager::class.java)?.isPowerSaveMode == true

  @Suppress("DEPRECATION")
  private fun displayFor(activity: Activity): Display? =
    if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.R) activity.display else activity.windowManager.defaultDisplay

  private fun preferredRate(activity: Activity, display: Display): Float? {
    if (powerSaving(activity)) return 0f
    val current = display.mode
    return display.supportedModes
      .filter { it.physicalWidth == current.physicalWidth && it.physicalHeight == current.physicalHeight }
      .maxOfOrNull { it.refreshRate }
      ?.takeIf { it > 60.5f }
  }

  fun applyToActivity(activity: Activity) {
    if (activity.isDestroyed || activity.isFinishing) return
    if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.VANILLA_ICE_CREAM) {
      activity.window.setFrameRateBoostOnTouchEnabled(!powerSaving(activity))
    }
  }

  private fun requestCategory(view: View, rate: Float) {
    if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.VANILLA_ICE_CREAM) {
      view.requestedFrameRate = if (rate > 0f) {
        View.REQUESTED_FRAME_RATE_CATEGORY_HIGH
      } else {
        View.REQUESTED_FRAME_RATE_CATEGORY_DEFAULT
      }
    }
  }

  fun applyToWindow(activity: Activity, window: Window) {
    if (activity.isDestroyed || activity.isFinishing || window === activity.window) return
    val display = window.decorView.display ?: displayFor(activity) ?: return
    val rate = preferredRate(activity, display) ?: return
    val attributes = window.attributes
    if (abs(attributes.preferredRefreshRate - rate) > 0.5f) {
      attributes.preferredRefreshRate = rate
      window.attributes = attributes
    }
    if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.VANILLA_ICE_CREAM) {
      window.setFrameRateBoostOnTouchEnabled(rate > 0f)
    }
    requestCategory(window.decorView, rate)
  }

  fun boostExtraWindows(activity: Activity, retries: Int = 3) {
    if (Build.VERSION.SDK_INT < Build.VERSION_CODES.Q || activity.isDestroyed || activity.isFinishing) return
    val display = displayFor(activity) ?: return
    val rate = preferredRate(activity, display) ?: return
    for (view in WindowInspector.getGlobalWindowViews()) {
      if (!view.isAttachedToWindow || view === activity.window.decorView || view.display?.displayId != display.displayId) continue
      try {
        val params = view.layoutParams as? WindowManager.LayoutParams ?: continue
        if (params.type != WindowManager.LayoutParams.TYPE_APPLICATION) continue
        requestCategory(view, rate)
        if (abs(params.preferredRefreshRate - rate) > 0.5f) {
          params.preferredRefreshRate = rate
          activity.windowManager.updateViewLayout(view, params)
        }
      } catch (_: Throwable) {
        continue
      }
    }
    if (retries > 0 && rate > 0f) {
      Choreographer.getInstance().postFrameCallback { boostExtraWindows(activity, retries - 1) }
    }
  }
}
