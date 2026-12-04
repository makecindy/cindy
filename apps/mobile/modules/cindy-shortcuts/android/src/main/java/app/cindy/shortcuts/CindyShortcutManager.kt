package app.cindy.shortcuts

import android.content.ComponentName
import android.content.Context
import android.content.Intent
import android.os.Build
import android.service.quicksettings.TileService
import android.util.Log
import androidx.core.content.pm.ShortcutInfoCompat
import androidx.core.content.pm.ShortcutManagerCompat
import androidx.core.graphics.drawable.IconCompat

/**
 * Coordinates Android Dynamic App Shortcuts (`ShortcutManagerCompat`) and
 * Quick Settings Tile refresh (`TileService.requestListeningState`) from the
 * latest non-sensitive catalog snapshot.
 */
object CindyShortcutManager {
  private const val TAG = "CindyShortcuts"

  private const val DYNAMIC_BUDDY_ID = "cindy_dynamic_voice_call_buddy"
  private const val DYNAMIC_COMPUTER_DESKTOP_ID = "cindy_dynamic_remote_desktop"
  private const val DYNAMIC_USAGE_ID = "cindy_dynamic_usage"

  fun createLaunchIntent(
    context: Context,
    action: String,
    deviceId: String? = null,
    deviceName: String? = null,
    companionId: String? = null,
    botId: String? = null,
    destination: String? = null,
    draft: String? = null,
  ): Intent = Intent(context, ShortcutLaunchActivity::class.java).apply {
    this.action = action
    if (!deviceId.isNullOrBlank()) putExtra(CindyShortcutsCatalog.EXTRA_DEVICE_ID, deviceId)
    if (!deviceName.isNullOrBlank()) putExtra(CindyShortcutsCatalog.EXTRA_DEVICE_NAME, deviceName)
    if (!companionId.isNullOrBlank()) putExtra(CindyShortcutsCatalog.EXTRA_COMPANION_ID, companionId)
    if (!botId.isNullOrBlank()) putExtra(CindyShortcutsCatalog.EXTRA_BOT_ID, botId)
    if (!destination.isNullOrBlank()) putExtra(CindyShortcutsCatalog.EXTRA_DESTINATION, destination)
    if (!draft.isNullOrBlank()) putExtra(CindyShortcutsCatalog.EXTRA_DRAFT, draft)
  }

  /**
   * Refreshes dynamic App Shortcuts and Quick Settings Tiles after catalog updates.
   *
   * Static XML already publishes 3 always-available shortcuts (`Voice New Task`, `Voice Call`,
   * `Pending Tasks`). Dynamic shortcuts add contextual items up to the launcher budget:
   * - Secondary Buddy direct Voice Call (when the user has multiple Buddies)
   * - Primary online computer Remote Desktop (or Usage & Quota when no computer is online)
   */
  fun syncFromCatalog(context: Context, snapshot: ShortcutCatalogSnapshot?) {
    val appContext = context.applicationContext
    updateDynamicShortcuts(appContext, snapshot)
    refreshTiles(appContext)
  }

  fun clearDynamicShortcutsAndRefreshTiles(context: Context) {
    val appContext = context.applicationContext
    try {
      ShortcutManagerCompat.removeAllDynamicShortcuts(appContext)
    } catch (error: Exception) {
      Log.w(TAG, "Failed to clear dynamic shortcuts", error)
    }
    refreshTiles(appContext)
  }

  private fun updateDynamicShortcuts(context: Context, snapshot: ShortcutCatalogSnapshot?) {
    if (Build.VERSION.SDK_INT < Build.VERSION_CODES.N_MR1) return
    if (snapshot == null || snapshot.accountId.isNullOrBlank()) {
      try {
        ShortcutManagerCompat.removeAllDynamicShortcuts(context)
      } catch (_: Exception) {
        // Ignore on unsupported launchers.
      }
      return
    }

    val dynamic = ArrayList<ShortcutInfoCompat>(2)

    val primaryComputer = CindyShortcutsCatalog.primaryOnlineComputer(snapshot)
    if (primaryComputer != null) {
      val shortLabel = context.getString(R.string.cindy_shortcut_remote_desktop_short)
      val longLabel = context.getString(
        R.string.cindy_shortcut_remote_desktop_named,
        primaryComputer.name,
      )
      dynamic.add(
        ShortcutInfoCompat.Builder(context, DYNAMIC_COMPUTER_DESKTOP_ID)
          .setShortLabel(shortLabel)
          .setLongLabel(longLabel)
          .setIcon(IconCompat.createWithResource(context, R.drawable.ic_cindy_shortcut_desktop))
          .setRank(0)
          .setIntent(
            createLaunchIntent(
              context = context,
              action = CindyShortcutsCatalog.ACTION_OPEN_DESTINATION,
              destination = "remote-desktop",
              deviceId = primaryComputer.id,
              deviceName = primaryComputer.name,
            ),
          )
          .build(),
      )
    } else {
      dynamic.add(
        ShortcutInfoCompat.Builder(context, DYNAMIC_USAGE_ID)
          .setShortLabel(context.getString(R.string.cindy_shortcut_usage_short))
          .setLongLabel(context.getString(R.string.cindy_shortcut_usage_long))
          .setIcon(IconCompat.createWithResource(context, R.drawable.ic_cindy_shortcut_usage))
          .setRank(0)
          .setIntent(
            createLaunchIntent(
              context = context,
              action = CindyShortcutsCatalog.ACTION_OPEN_DESTINATION,
              destination = "usage",
            ),
          )
          .build(),
      )
    }

    val secondBuddy = CindyShortcutsCatalog.secondaryCompanion(snapshot)
    if (secondBuddy != null) {
      val label = context.getString(R.string.cindy_shortcut_call_named, secondBuddy.name)
      dynamic.add(
        ShortcutInfoCompat.Builder(context, DYNAMIC_BUDDY_ID)
          .setShortLabel(secondBuddy.name)
          .setLongLabel(label)
          .setIcon(IconCompat.createWithResource(context, R.drawable.ic_cindy_shortcut_voice_call))
          .setRank(1)
          .setIntent(
            createLaunchIntent(
              context = context,
              action = CindyShortcutsCatalog.ACTION_VOICE_CALL,
              companionId = secondBuddy.id,
              botId = secondBuddy.botId,
            ),
          )
          .build(),
      )
    }

    try {
      val maxCount = ShortcutManagerCompat.getMaxShortcutCountPerActivity(context).coerceAtLeast(1)
      val staticCount = ShortcutManagerCompat.getShortcuts(
        context,
        ShortcutManagerCompat.FLAG_MATCH_MANIFEST,
      ).size
      val dynamicBudget = (maxCount - staticCount).coerceAtLeast(1)
      ShortcutManagerCompat.setDynamicShortcuts(context, dynamic.take(dynamicBudget))
    } catch (error: Exception) {
      Log.w(TAG, "Failed to publish dynamic shortcuts", error)
    }
  }

  fun refreshTiles(context: Context) {
    val services = listOf(
      CindyVoiceNewTaskTileService::class.java,
      CindyVoiceCallTileService::class.java,
      CindyPendingTasksTileService::class.java,
    )
    for (serviceClass in services) {
      try {
        TileService.requestListeningState(context, ComponentName(context, serviceClass))
      } catch (_: Exception) {
        // Tile may not be added by the user or platform may throttle requests.
      }
    }
  }
}
