package app.cindy.shortcuts

import android.app.Activity
import android.content.Intent
import android.os.Bundle
import android.util.Log

class ShortcutLaunchActivity : Activity() {
  companion object {
    private const val TAG = "CindyShortcuts"
  }

  override fun onCreate(savedInstanceState: Bundle?) {
    super.onCreate(savedInstanceState)
    handleIncoming(intent)
    finish()
  }

  override fun onNewIntent(intent: Intent?) {
    super.onNewIntent(intent)
    handleIncoming(intent)
    finish()
  }

  private fun handleIncoming(incoming: Intent?) {
    val action = incoming?.action ?: return
    val uri = CindyShortcutsCatalog.buildDeepLinkUri(
      context = this,
      action = action,
      deviceId = incoming.getStringExtra(CindyShortcutsCatalog.EXTRA_DEVICE_ID),
      deviceName = incoming.getStringExtra(CindyShortcutsCatalog.EXTRA_DEVICE_NAME),
      companionId = incoming.getStringExtra(CindyShortcutsCatalog.EXTRA_COMPANION_ID),
      botId = incoming.getStringExtra(CindyShortcutsCatalog.EXTRA_BOT_ID),
      destination = incoming.getStringExtra(CindyShortcutsCatalog.EXTRA_DESTINATION),
      draft = incoming.getStringExtra(CindyShortcutsCatalog.EXTRA_DRAFT),
    )

    if (uri == null) {
      Log.w(TAG, "Ignoring unsupported shortcut action: $action")
      return
    }

    val launch = Intent(Intent.ACTION_VIEW, uri).apply {
      setPackage(packageName)
      addFlags(
        Intent.FLAG_ACTIVITY_NEW_TASK or
          Intent.FLAG_ACTIVITY_CLEAR_TOP or
          Intent.FLAG_ACTIVITY_SINGLE_TOP,
      )
    }

    try {
      startActivity(launch)
    } catch (error: Exception) {
      Log.w(TAG, "Unable to open Cindy shortcut deep link", error)
    }
  }
}
