package app.cindy.loopmotion

import android.content.BroadcastReceiver
import android.content.Context
import android.content.Intent
import android.content.IntentFilter
import android.os.PowerManager
import androidx.core.content.ContextCompat
import expo.modules.kotlin.modules.Module
import expo.modules.kotlin.modules.ModuleDefinition

class CindyLoopMotionModule : Module() {
  private var powerReceiver: BroadcastReceiver? = null

  override fun definition() = ModuleDefinition {
    Name("CindyLoopMotion")
    Events(POWER_EVENT)

    Function("isLowPowerModeEnabled") { isPowerSaveMode() }

    OnStartObserving(POWER_EVENT) { observePowerState() }
    OnStopObserving(POWER_EVENT) { stopObservingPowerState() }
    OnDestroy { stopObservingPowerState() }
  }

  private fun isPowerSaveMode(): Boolean {
    val power = appContext.reactContext?.getSystemService(Context.POWER_SERVICE) as? PowerManager
    return power?.isPowerSaveMode == true
  }

  private fun observePowerState() {
    stopObservingPowerState()
    val context = appContext.reactContext?.applicationContext ?: return
    val receiver = object : BroadcastReceiver() {
      override fun onReceive(context: Context?, intent: Intent?) {
        sendEvent(POWER_EVENT, mapOf("enabled" to isPowerSaveMode()))
      }
    }
    ContextCompat.registerReceiver(
      context, receiver, IntentFilter(PowerManager.ACTION_POWER_SAVE_MODE_CHANGED), ContextCompat.RECEIVER_NOT_EXPORTED,
    )
    powerReceiver = receiver
  }

  private fun stopObservingPowerState() {
    val receiver = powerReceiver ?: return
    powerReceiver = null
    runCatching { appContext.reactContext?.applicationContext?.unregisterReceiver(receiver) }
  }

  private companion object {
    const val POWER_EVENT = "onLowPowerModeChange"
  }
}
