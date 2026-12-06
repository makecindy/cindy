package app.cindy.shortcuts

import android.app.KeyguardManager
import android.content.Context
import expo.modules.kotlin.modules.Module
import expo.modules.kotlin.modules.ModuleDefinition

/**
 * Android counterpart of `CindyShortcutsModule.swift`.
 *
 * Exposes the exact same Expo Module name (`CindyShortcuts`) and JS contract so
 * `ShortcutsRuntimeBridge` automatically syncs computers, Buddies, and task status to
 * Android Dynamic Shortcuts, Quick Settings Tiles, and `ShortcutConfigureActivity`, and clears
 * all personalized state immediately on sign-out or account switch.
 */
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
      // Android delivers shortcut launches directly through `<scheme>://shortcut/...` deep links.
      emptyList<Map<String, Any?>>()
    }

    Function("consumePendingRequests") {
      // Android does not expose unauthenticated background execution intents to third-party apps.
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
