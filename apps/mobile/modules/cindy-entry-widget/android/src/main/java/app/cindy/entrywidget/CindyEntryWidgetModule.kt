package app.cindy.entrywidget

import expo.modules.kotlin.modules.Module
import expo.modules.kotlin.modules.ModuleDefinition

class CindyEntryWidgetModule : Module() {
  override fun definition() = ModuleDefinition {
    Name("CindyEntryWidget")

    Function("writeTargets") { json: String ->
      val context = appContext.reactContext ?: return@Function -1
      val written = EntryWidgetStore.write(context, json)
      if (written < 0) return@Function -1
      EntryWidgetProvider.refreshAll(context)
      written
    }
  }
}
