package app.cindy.crashdiagnostics

import expo.modules.kotlin.modules.Module
import expo.modules.kotlin.modules.ModuleDefinition
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.plus

class CindyCrashDiagnosticsModule : Module() {
  override fun definition() = ModuleDefinition {
    Name("CindyCrashDiagnostics")
    val diagnosticsQueue = appContext.backgroundCoroutineScope + Dispatchers.IO.limitedParallelism(1)

    OnCreate {
      val context = appContext.reactContext ?: appContext.currentActivity?.applicationContext
      if (context != null) {
        CrashDiagnosticsStore.installUncaughtHandler(context)
      }
    }

    AsyncFunction("updateCrashScene") { states: String, actions: String, origin: String, work: String ->
      val context = appContext.reactContext ?: appContext.currentActivity?.applicationContext
      if (context != null) CrashDiagnosticsStore.updateScene(context, states, actions, origin, work)
    }.runOnQueue(diagnosticsQueue)

    AsyncFunction("readCrashRecords") {
      val context = appContext.reactContext ?: appContext.currentActivity?.applicationContext
        ?: return@AsyncFunction "[]"
      CrashDiagnosticsStore.readAndRefreshRecords(context)
    }.runOnQueue(diagnosticsQueue)

    AsyncFunction("acknowledgeAutoReported") { ids: List<String> ->
      val context = appContext.reactContext ?: appContext.currentActivity?.applicationContext
        ?: return@AsyncFunction false
      CrashDiagnosticsStore.acknowledgeAutoReported(context, ids)
      true
    }.runOnQueue(diagnosticsQueue)

    AsyncFunction("clearStoredCrashes") {
      val context = appContext.reactContext ?: appContext.currentActivity?.applicationContext
        ?: return@AsyncFunction false
      CrashDiagnosticsStore.clearHistory(context)
      true
    }.runOnQueue(diagnosticsQueue)
  }
}
