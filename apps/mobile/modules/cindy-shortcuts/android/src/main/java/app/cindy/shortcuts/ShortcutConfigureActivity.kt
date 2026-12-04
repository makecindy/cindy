package app.cindy.shortcuts

import android.app.Activity
import android.app.AlertDialog
import android.content.Intent
import android.content.res.Configuration
import android.os.Bundle
import androidx.core.content.pm.ShortcutInfoCompat
import androidx.core.content.pm.ShortcutManagerCompat
import androidx.core.graphics.drawable.IconCompat
import java.util.UUID

/**
 * Native `ACTION_CREATE_SHORTCUT` picker allowing users to place a customized 1×1 Cindy
 * shortcut onto their Home Screen / Dock or bind it inside Android automation and side-key
 * tools (Samsung Modes & Routines, Pixel Quick Tap, OnePlus/Xiaomi/Nothing side keys,
 * Tasker, MacroDroid, Button Mapper).
 */
class ShortcutConfigureActivity : Activity() {
  private val night: Boolean
    get() = (resources.configuration.uiMode and Configuration.UI_MODE_NIGHT_MASK) == Configuration.UI_MODE_NIGHT_YES

  private fun dialogTheme(): Int =
    if (night) android.R.style.Theme_DeviceDefault_Dialog_Alert
    else android.R.style.Theme_DeviceDefault_Light_Dialog_Alert

  private enum class ActionChoice {
    VOICE_NEW_TASK,
    VOICE_CALL,
    NEW_TASK,
    PENDING_TASKS,
    REMOTE_DESKTOP,
    USAGE,
    AUTOMATIONS,
  }

  override fun onCreate(savedInstanceState: Bundle?) {
    super.onCreate(savedInstanceState)
    setResult(RESULT_CANCELED)

    val catalog = CindyShortcutsCatalog.load(this)
    val choices = listOf(
      ActionChoice.VOICE_NEW_TASK to getString(R.string.cindy_shortcut_voice_new_task_long),
      ActionChoice.VOICE_CALL to getString(R.string.cindy_shortcut_voice_call_long),
      ActionChoice.NEW_TASK to getString(R.string.cindy_shortcut_new_task_long),
      ActionChoice.PENDING_TASKS to getString(R.string.cindy_shortcut_pending_tasks_long),
      ActionChoice.REMOTE_DESKTOP to getString(R.string.cindy_shortcut_remote_desktop_long),
      ActionChoice.USAGE to getString(R.string.cindy_shortcut_usage_long),
      ActionChoice.AUTOMATIONS to getString(R.string.cindy_shortcut_automations_long),
    )

    AlertDialog.Builder(this, dialogTheme())
      .setTitle(R.string.cindy_shortcut_create_title)
      .setItems(choices.map { it.second }.toTypedArray()) { _, which ->
        onActionPicked(choices[which].first, catalog)
      }
      .setNegativeButton(android.R.string.cancel) { _, _ -> finish() }
      .setOnCancelListener { finish() }
      .show()
  }

  private fun onActionPicked(choice: ActionChoice, catalog: ShortcutCatalogSnapshot?) {
    val computers = catalog?.computers ?: emptyList()
    val companions = catalog?.companions ?: emptyList()

    when (choice) {
      ActionChoice.VOICE_NEW_TASK -> {
        if (computers.size > 1) {
          pickComputer(computers) { computer ->
            val label = if (computer != null) {
              getString(R.string.cindy_shortcut_voice_new_task_named, computer.name)
            } else {
              getString(R.string.cindy_shortcut_voice_new_task_short)
            }
            returnShortcut(
              idPrefix = "pinned_voice_new_task",
              label = label,
              iconRes = R.drawable.ic_cindy_shortcut_voice_task,
              launchIntent = CindyShortcutManager.createLaunchIntent(
                context = this,
                action = CindyShortcutsCatalog.ACTION_VOICE_NEW_TASK,
                deviceId = computer?.id,
                deviceName = computer?.name,
              ),
            )
          }
        } else {
          returnShortcut(
            idPrefix = "pinned_voice_new_task",
            label = getString(R.string.cindy_shortcut_voice_new_task_short),
            iconRes = R.drawable.ic_cindy_shortcut_voice_task,
            launchIntent = CindyShortcutManager.createLaunchIntent(
              context = this,
              action = CindyShortcutsCatalog.ACTION_VOICE_NEW_TASK,
            ),
          )
        }
      }

      ActionChoice.VOICE_CALL -> {
        if (companions.size > 1) {
          pickCompanion(companions) { buddy ->
            val label = if (buddy != null) {
              getString(R.string.cindy_shortcut_call_named, buddy.name)
            } else {
              getString(R.string.cindy_shortcut_voice_call_short)
            }
            returnShortcut(
              idPrefix = "pinned_voice_call",
              label = label,
              iconRes = R.drawable.ic_cindy_shortcut_voice_call,
              launchIntent = CindyShortcutManager.createLaunchIntent(
                context = this,
                action = CindyShortcutsCatalog.ACTION_VOICE_CALL,
                companionId = buddy?.id,
                botId = buddy?.botId,
              ),
            )
          }
        } else {
          returnShortcut(
            idPrefix = "pinned_voice_call",
            label = getString(R.string.cindy_shortcut_voice_call_short),
            iconRes = R.drawable.ic_cindy_shortcut_voice_call,
            launchIntent = CindyShortcutManager.createLaunchIntent(
              context = this,
              action = CindyShortcutsCatalog.ACTION_VOICE_CALL,
            ),
          )
        }
      }

      ActionChoice.NEW_TASK -> {
        if (computers.size > 1) {
          pickComputer(computers) { computer ->
            val label = if (computer != null) {
              getString(R.string.cindy_shortcut_new_task_named, computer.name)
            } else {
              getString(R.string.cindy_shortcut_new_task_short)
            }
            returnShortcut(
              idPrefix = "pinned_new_task",
              label = label,
              iconRes = R.drawable.ic_cindy_shortcut_new_task,
              launchIntent = CindyShortcutManager.createLaunchIntent(
                context = this,
                action = CindyShortcutsCatalog.ACTION_NEW_TASK,
                deviceId = computer?.id,
                deviceName = computer?.name,
              ),
            )
          }
        } else {
          returnShortcut(
            idPrefix = "pinned_new_task",
            label = getString(R.string.cindy_shortcut_new_task_short),
            iconRes = R.drawable.ic_cindy_shortcut_new_task,
            launchIntent = CindyShortcutManager.createLaunchIntent(
              context = this,
              action = CindyShortcutsCatalog.ACTION_NEW_TASK,
            ),
          )
        }
      }

      ActionChoice.PENDING_TASKS -> returnShortcut(
        idPrefix = "pinned_pending_tasks",
        label = getString(R.string.cindy_shortcut_pending_tasks_short),
        iconRes = R.drawable.ic_cindy_shortcut_pending,
        launchIntent = CindyShortcutManager.createLaunchIntent(
          context = this,
          action = CindyShortcutsCatalog.ACTION_OPEN_DESTINATION,
          destination = "pending-tasks",
        ),
      )

      ActionChoice.REMOTE_DESKTOP -> {
        if (computers.size > 1) {
          pickComputer(computers) { computer ->
            val label = if (computer != null) {
              getString(R.string.cindy_shortcut_remote_desktop_named, computer.name)
            } else {
              getString(R.string.cindy_shortcut_remote_desktop_short)
            }
            returnShortcut(
              idPrefix = "pinned_remote_desktop",
              label = label,
              iconRes = R.drawable.ic_cindy_shortcut_desktop,
              launchIntent = CindyShortcutManager.createLaunchIntent(
                context = this,
                action = CindyShortcutsCatalog.ACTION_OPEN_DESTINATION,
                destination = "remote-desktop",
                deviceId = computer?.id,
                deviceName = computer?.name,
              ),
            )
          }
        } else {
          returnShortcut(
            idPrefix = "pinned_remote_desktop",
            label = getString(R.string.cindy_shortcut_remote_desktop_short),
            iconRes = R.drawable.ic_cindy_shortcut_desktop,
            launchIntent = CindyShortcutManager.createLaunchIntent(
              context = this,
              action = CindyShortcutsCatalog.ACTION_OPEN_DESTINATION,
              destination = "remote-desktop",
            ),
          )
        }
      }

      ActionChoice.USAGE -> returnShortcut(
        idPrefix = "pinned_usage",
        label = getString(R.string.cindy_shortcut_usage_short),
        iconRes = R.drawable.ic_cindy_shortcut_usage,
        launchIntent = CindyShortcutManager.createLaunchIntent(
          context = this,
          action = CindyShortcutsCatalog.ACTION_OPEN_DESTINATION,
          destination = "usage",
        ),
      )

      ActionChoice.AUTOMATIONS -> returnShortcut(
        idPrefix = "pinned_automations",
        label = getString(R.string.cindy_shortcut_automations_short),
        iconRes = R.drawable.ic_cindy_shortcut_automations,
        launchIntent = CindyShortcutManager.createLaunchIntent(
          context = this,
          action = CindyShortcutsCatalog.ACTION_OPEN_DESTINATION,
          destination = "automations",
        ),
      )
    }
  }

  private fun pickComputer(
    computers: List<ShortcutComputer>,
    onSelected: (ShortcutComputer?) -> Unit,
  ) {
    val labels = ArrayList<String>(computers.size + 1).apply {
      add(getString(R.string.cindy_shortcut_computer_auto))
      for (c in computers) add(c.name)
    }
    AlertDialog.Builder(this, dialogTheme())
      .setTitle(R.string.cindy_shortcut_pick_computer)
      .setItems(labels.toTypedArray()) { _, which ->
        onSelected(if (which == 0) null else computers[which - 1])
      }
      .setNegativeButton(android.R.string.cancel) { _, _ -> finish() }
      .setOnCancelListener { finish() }
      .show()
  }

  private fun pickCompanion(
    companions: List<ShortcutCompanion>,
    onSelected: (ShortcutCompanion?) -> Unit,
  ) {
    val labels = ArrayList<String>(companions.size + 1).apply {
      add(getString(R.string.cindy_shortcut_buddy_default))
      for (b in companions) add(b.name)
    }
    AlertDialog.Builder(this, dialogTheme())
      .setTitle(R.string.cindy_shortcut_pick_buddy)
      .setItems(labels.toTypedArray()) { _, which ->
        onSelected(if (which == 0) null else companions[which - 1])
      }
      .setNegativeButton(android.R.string.cancel) { _, _ -> finish() }
      .setOnCancelListener { finish() }
      .show()
  }

  private fun returnShortcut(
    idPrefix: String,
    label: String,
    iconRes: Int,
    launchIntent: Intent,
  ) {
    val shortcut = ShortcutInfoCompat.Builder(this, "${idPrefix}_${UUID.randomUUID()}")
      .setShortLabel(label)
      .setLongLabel(label)
      .setIcon(IconCompat.createWithResource(this, iconRes))
      .setIntent(launchIntent)
      .build()
    val result = ShortcutManagerCompat.createShortcutResultIntent(this, shortcut)
    setResult(RESULT_OK, result)
    finish()
  }
}
