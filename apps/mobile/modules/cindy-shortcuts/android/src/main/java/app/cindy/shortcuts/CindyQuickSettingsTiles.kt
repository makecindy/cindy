package app.cindy.shortcuts

import android.app.PendingIntent
import android.content.Intent
import android.os.Build
import android.service.quicksettings.Tile
import android.service.quicksettings.TileService

/**
 * Shared base for Cindy Quick Settings Tiles (Android 7.0+ / API 24+).
 *
 * Uses `unlockAndRun` when invoked from the lock screen (fail-closed, mirroring iOS) and
 * `startActivityAndCollapse(PendingIntent)` on Android 14+ (API 34+) as required by platform
 * restrictions.
 */
abstract class CindyQuickSettingsTileBase(private val requestCode: Int) : TileService() {
  protected abstract fun buildLaunchIntent(): Intent
  protected abstract fun applyTilePresentation(tile: Tile, catalog: ShortcutCatalogSnapshot?)

  override fun onStartListening() {
    super.onStartListening()
    val tile = qsTile ?: return
    val catalog = CindyShortcutsCatalog.load(this)
    applyTilePresentation(tile, catalog)
    tile.updateTile()
  }

  override fun onClick() {
    super.onClick()
    val launch = {
      val intent = buildLaunchIntent().apply {
        addFlags(
          Intent.FLAG_ACTIVITY_NEW_TASK or
            Intent.FLAG_ACTIVITY_CLEAR_TOP or
            Intent.FLAG_ACTIVITY_SINGLE_TOP,
        )
      }
      if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.UPSIDE_DOWN_CAKE) {
        val pending = PendingIntent.getActivity(
          this,
          requestCode,
          intent,
          PendingIntent.FLAG_UPDATE_CURRENT or PendingIntent.FLAG_IMMUTABLE,
        )
        startActivityAndCollapse(pending)
      } else {
        @Suppress("DEPRECATION")
        startActivityAndCollapse(intent)
      }
    }

    if (isLocked) {
      unlockAndRun(launch)
    } else {
      launch()
    }
  }
}

/** Quick Settings Tile: open Cindy New Task and immediately start voice recording. */
class CindyVoiceNewTaskTileService : CindyQuickSettingsTileBase(requestCode = 4101) {
  override fun buildLaunchIntent(): Intent =
    CindyShortcutManager.createLaunchIntent(
      context = this,
      action = CindyShortcutsCatalog.ACTION_VOICE_NEW_TASK,
    )

  override fun applyTilePresentation(tile: Tile, catalog: ShortcutCatalogSnapshot?) {
    tile.state = Tile.STATE_INACTIVE
    if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.Q) {
      val computer = CindyShortcutsCatalog.primaryOnlineComputer(catalog)
      tile.subtitle = computer?.name ?: getString(R.string.cindy_tile_voice_new_task_subtitle)
    }
  }
}

/** Quick Settings Tile: start a real-time Voice Call with the default Buddy (Cindy). */
class CindyVoiceCallTileService : CindyQuickSettingsTileBase(requestCode = 4102) {
  override fun buildLaunchIntent(): Intent =
    CindyShortcutManager.createLaunchIntent(
      context = this,
      action = CindyShortcutsCatalog.ACTION_VOICE_CALL,
    )

  override fun applyTilePresentation(tile: Tile, catalog: ShortcutCatalogSnapshot?) {
    tile.state = Tile.STATE_INACTIVE
    if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.Q) {
      val buddy = CindyShortcutsCatalog.defaultCompanion(catalog)
      tile.subtitle = buddy?.name ?: getString(R.string.cindy_tile_voice_call_subtitle)
    }
  }
}

/**
 * Quick Settings Tile: surfaces live waiting / unread / running task status in the tile
 * subtitle and highlights (`STATE_ACTIVE`) whenever tasks need attention; tapping jumps straight
 * to the highest-priority pending task.
 */
class CindyPendingTasksTileService : CindyQuickSettingsTileBase(requestCode = 4103) {
  override fun buildLaunchIntent(): Intent =
    CindyShortcutManager.createLaunchIntent(
      context = this,
      action = CindyShortcutsCatalog.ACTION_OPEN_DESTINATION,
      destination = "pending-tasks",
    )

  override fun applyTilePresentation(tile: Tile, catalog: ShortcutCatalogSnapshot?) {
    val status = catalog?.taskStatus
    val needsAttention = status != null && (status.waitingCount > 0 || status.unreadCount > 0)
    tile.state = if (needsAttention) Tile.STATE_ACTIVE else Tile.STATE_INACTIVE

    if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.Q) {
      tile.subtitle = when {
        status == null -> getString(R.string.cindy_tile_pending_tasks_subtitle)
        status.waitingCount > 0 -> getString(R.string.cindy_tile_status_waiting, status.waitingCount)
        status.unreadCount > 0 -> getString(R.string.cindy_tile_status_unread, status.unreadCount)
        status.runningCount > 0 -> getString(R.string.cindy_tile_status_running, status.runningCount)
        else -> getString(R.string.cindy_tile_status_all_clear)
      }
    }
  }
}
