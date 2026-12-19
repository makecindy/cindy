package app.cindy.crashdiagnostics

import expo.modules.kotlin.modules.Module
import expo.modules.kotlin.modules.ModuleDefinition

class CindyCrashDiagnosticsModule : Module() {
  override fun definition() = ModuleDefinition {
    Name("CindyCrashDiagnostics")

    OnCreate {
      val context = appContext.reactContext ?: appContext.currentActivity?.applicationContext
      if (context != null) {
        CrashDiagnosticsStore.installUncaughtHandler(context)
      }
    }

    AsyncFunction("updateCrashScene") { states: String, actions: String, origin: String, work: String ->
      val context = appContext.reactContext ?: appContext.currentActivity?.applicationContext
      if (context != null) CrashDiagnosticsStore.updateScene(context, states, actions, origin, work)
    }

    AsyncFunction("readCrashRecords") {
      val context = appContext.reactContext ?: appContext.currentActivity?.applicationContext
        ?: return@AsyncFunction "[]"
      CrashDiagnosticsStore.readAndRefreshRecords(context)
    }

    AsyncFunction("acknowledgeAutoReported") { ids: List<String> ->
      val context = appContext.reactContext ?: appContext.currentActivity?.applicationContext
        ?: return@AsyncFunction false
      CrashDiagnosticsStore.acknowledgeAutoReported(context, ids)
      true
    }

    AsyncFunction("clearStoredCrashes") {
      val context = appContext.reactContext ?: appContext.currentActivity?.applicationContext
        ?: return@AsyncFunction false
      CrashDiagnosticsStore.clearHistory(context)
      true
    }
  }
}
