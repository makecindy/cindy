package app.cindy.haptics

import android.content.Context
import android.media.AudioAttributes
import android.os.Build
import android.os.SystemClock
import android.os.VibrationEffect
import android.os.Vibrator
import android.provider.Settings
import expo.modules.kotlin.functions.Queues
import expo.modules.kotlin.modules.Module
import expo.modules.kotlin.modules.ModuleDefinition

class CindyHapticsModule : Module() {
  private var lastFeedback = -80L

  override fun definition() = ModuleDefinition {
    Name("CindyHaptics")
    Constants("supportedKinds" to SUPPORTED_KINDS)
    AsyncFunction("play") { kind: String ->
      play(kind)
    }.runOnQueue(Queues.MAIN)
  }

  private fun play(kind: String): Boolean {
    if (kind !in SUPPORTED_KIND_SET) return false
    // API level, hasVibrator, or amplitude control alone do not establish rich haptics.
    if (Build.VERSION.SDK_INT < Build.VERSION_CODES.R) return false
    val activity = appContext.currentActivity ?: return false
    val view = activity.window?.decorView ?: return false
    if (!view.hasWindowFocus() || !view.isHapticFeedbackEnabled) return false
    return runCatching {
      if (Settings.System.getInt(activity.contentResolver, Settings.System.HAPTIC_FEEDBACK_ENABLED, 0) != 1) {
        return false
      }
      @Suppress("DEPRECATION")
      val vibrator = activity.getSystemService(Context.VIBRATOR_SERVICE) as? Vibrator ?: return false
      if (!vibrator.hasVibrator()) return false
      val now = SystemClock.uptimeMillis()
      if (now - lastFeedback < 80) return false
      val effect = buildEffect(vibrator, kind) ?: return false
      val attributes = AudioAttributes.Builder()
        .setUsage(AudioAttributes.USAGE_ASSISTANCE_SONIFICATION)
        .setContentType(AudioAttributes.CONTENT_TYPE_SONIFICATION).build()
      // Only play exact supported primitives; no predefined-effect or waveform fallback.
      vibrator.vibrate(effect, attributes)
      lastFeedback = now
      true
    }.getOrDefault(false)
  }

  private fun buildEffect(vibrator: Vibrator, kind: String): VibrationEffect? {
    if (Build.VERSION.SDK_INT < Build.VERSION_CODES.R) return null
    val tick = VibrationEffect.Composition.PRIMITIVE_TICK
    val click = VibrationEffect.Composition.PRIMITIVE_CLICK
    return when (kind) {
      "selection" -> {
        if (!vibrator.areAllPrimitivesSupported(tick)) return null
        VibrationEffect.startComposition().addPrimitive(tick, 0.35f).compose()
      }
      "commit" -> {
        if (!vibrator.areAllPrimitivesSupported(tick)) return null
        VibrationEffect.startComposition().addPrimitive(tick, 0.55f).compose()
      }
      "read" -> when {
        vibrator.areAllPrimitivesSupported(click) ->
          VibrationEffect.startComposition().addPrimitive(click, 0.42f).compose()
        vibrator.areAllPrimitivesSupported(tick) ->
          VibrationEffect.startComposition().addPrimitive(tick, 0.50f).compose()
        else -> null
      }
      "archive" -> when {
        Build.VERSION.SDK_INT >= Build.VERSION_CODES.S &&
          vibrator.areAllPrimitivesSupported(VibrationEffect.Composition.PRIMITIVE_LOW_TICK) ->
          VibrationEffect.startComposition()
            .addPrimitive(VibrationEffect.Composition.PRIMITIVE_LOW_TICK, 0.72f)
            .compose()
        vibrator.areAllPrimitivesSupported(tick) ->
          VibrationEffect.startComposition().addPrimitive(tick, 0.65f).compose()
        else -> null
      }
      "success" -> when {
        vibrator.areAllPrimitivesSupported(tick, click) ->
          VibrationEffect.startComposition()
            .addPrimitive(tick, 0.42f, 0)
            .addPrimitive(click, 0.72f, 65)
            .compose()
        vibrator.areAllPrimitivesSupported(tick) ->
          VibrationEffect.startComposition()
            .addPrimitive(tick, 0.42f, 0)
            .addPrimitive(tick, 0.78f, 65)
            .compose()
        else -> null
      }
      else -> null
    }
  }

  private companion object {
    val SUPPORTED_KINDS = listOf("selection", "commit", "read", "archive", "success")
    val SUPPORTED_KIND_SET = SUPPORTED_KINDS.toSet()
  }
}
