package app.cindy.shortcuts

import android.app.KeyguardManager
import android.content.Context
import expo.modules.kotlin.modules.Module
import expo.modules.kotlin.modules.ModuleDefinition

class CindyShortcutsModule : Module() {
  override fun definition() = ModuleDefinition {
    Name("CindyShortcuts")

    Events("onForegroundAction", "onShortcutRequest")

    Function("writeCatalog") { json: String ->
      val context = appContext.reactContext ?: return@Function false
      val written = CindyShortcutsCatalog.writeRaw(context, json)
      if (written) {
        CindyShortcutManager.syncFromCatalog(context, CindyShortcutsCatalog.parse(json))
      }
      written
    }

    Function("readCatalog") {
      val context = appContext.reactContext ?: return@Function null
      CindyShortcutsCatalog.readRaw(context)
    }

    Function("clearCatalog") {
      val context = appContext.reactContext ?: return@Function null
      CindyShortcutsCatalog.clear(context)
      CindyShortcutManager.clearDynamicShortcutsAndRefreshTiles(context)
      null
    }

    Function("consumePendingForegroundActions") {
      emptyList<Map<String, Any?>>()
    }

    Function("consumePendingRequests") {
      emptyList<Map<String, Any?>>()
    }

    AsyncFunction("resolveRequest") { _: String, _: String ->
      false
    }

    Function("cleanupAttachments") { _: String ->
      null
    }

    Function("reloadControls") {
      val context = appContext.reactContext ?: return@Function null
      CindyShortcutManager.refreshTiles(context)
      null
    }

    AsyncFunction("isProtectedDataAvailable") {
      val context = appContext.reactContext ?: return@AsyncFunction true
      val keyguard = context.getSystemService(Context.KEYGUARD_SERVICE) as? KeyguardManager
      keyguard?.isDeviceLocked != true
    }
  }
}
