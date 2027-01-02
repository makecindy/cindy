package app.cindy.appicon

import android.content.ComponentName
import android.content.Context
import android.content.pm.PackageManager

private const val NAME_META_DATA = "app.cindy.appicon.NAME"

internal class LauncherIconStore(private val context: Context) {
  private val packageManager = context.packageManager

  @Suppress("DEPRECATION")
  fun read(): LauncherIcons {
    val flags = PackageManager.GET_ACTIVITIES or
      PackageManager.GET_META_DATA or
      PackageManager.MATCH_DISABLED_COMPONENTS
    val activities = packageManager.getPackageInfo(context.packageName, flags).activities ?: emptyArray()
    return LauncherIcons(
      activities.mapNotNull { activity ->
        if (activity.targetActivity == null) return@mapNotNull null
        val name = activity.metaData?.getString(NAME_META_DATA) ?: return@mapNotNull null
        LauncherIcon(activity.name, name, isEnabled(activity.name, activity.enabled))
      },
    )
  }

  fun apply(change: LauncherIconSwitch) {
    change.apply { component, enabled ->
      packageManager.setComponentEnabledSetting(
        ComponentName(context.packageName, component),
        if (enabled) {
          PackageManager.COMPONENT_ENABLED_STATE_ENABLED
        } else {
          PackageManager.COMPONENT_ENABLED_STATE_DISABLED
        },
        PackageManager.DONT_KILL_APP,
      )
    }
  }

  private fun isEnabled(component: String, enabledInManifest: Boolean): Boolean =
    when (packageManager.getComponentEnabledSetting(ComponentName(context.packageName, component))) {
      PackageManager.COMPONENT_ENABLED_STATE_DEFAULT -> enabledInManifest
      PackageManager.COMPONENT_ENABLED_STATE_ENABLED -> true
      else -> false
    }
}
