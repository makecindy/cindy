package app.cindy.appicon

import android.content.Context
import expo.modules.kotlin.exception.CodedException
import expo.modules.kotlin.modules.Module
import expo.modules.kotlin.modules.ModuleDefinition

class CindyAppIconModule : Module() {
  override fun definition() = ModuleDefinition {
    Name("CindyAppIcon")

    AsyncFunction("getState") {
      val icons = LauncherIconStore(requireContext()).read()
      mapOf(
        "supported" to icons.supported,
        "current" to icons.current,
        "available" to icons.available,
        "darkArtwork" to false,
      )
    }

    AsyncFunction("setIcon") { name: String? ->
      val store = LauncherIconStore(requireContext())
      val icons = store.read()
      if (!icons.supported) {
        throw CodedException("ERR_APP_ICON_UNSUPPORTED", "This build cannot change the app icon", null)
      }
      if (!icons.includes(name)) {
        throw CodedException("ERR_APP_ICON_UNKNOWN", "This build does not include that icon", null)
      }
      val change = icons.switchTo(name) ?: return@AsyncFunction
      try {
        store.apply(change)
      } catch (error: Exception) {
        throw CodedException("ERR_APP_ICON_FAILED", "The app icon could not be changed", error)
      }
    }
  }

  private fun requireContext(): Context = appContext.reactContext
    ?: throw CodedException("ERR_APP_ICON_UNSUPPORTED", "No React context is available", null)
}
