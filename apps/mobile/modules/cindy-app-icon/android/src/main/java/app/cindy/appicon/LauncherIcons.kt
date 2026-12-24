package app.cindy.appicon

internal const val DEFAULT_ICON_NAME = "AppIcon"

internal data class LauncherIcon(
  val component: String,
  val name: String,
  val enabled: Boolean,
)

internal data class LauncherIconSwitch(
  val enable: String,
  val disable: List<String>,
) {
  fun apply(setEnabled: (component: String, enabled: Boolean) -> Unit) {
    setEnabled(enable, true)
    disable.forEach { setEnabled(it, false) }
  }
}

internal class LauncherIcons(private val icons: List<LauncherIcon>) {
  val available: List<String> = icons.map { it.name }.filter { it != DEFAULT_ICON_NAME }.sorted()

  val supported: Boolean = available.isNotEmpty() && icons.any { it.name == DEFAULT_ICON_NAME }

  val current: String? = icons.firstOrNull { it.enabled && it.name != DEFAULT_ICON_NAME }?.name

  fun includes(name: String?): Boolean = name == null || name in available

  fun switchTo(name: String?): LauncherIconSwitch? {
    val target = icons.first { it.name == (name ?: DEFAULT_ICON_NAME) }
    val others = icons.filter { it.enabled && it != target }
    if (target.enabled && others.isEmpty()) return null
    return LauncherIconSwitch(target.component, others.map { it.component })
  }

  fun repair(): LauncherIconSwitch? = if (supported) switchTo(current) else null
}
