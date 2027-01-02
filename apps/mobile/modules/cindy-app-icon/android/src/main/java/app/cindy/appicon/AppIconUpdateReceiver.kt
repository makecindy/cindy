package app.cindy.appicon

import android.content.BroadcastReceiver
import android.content.Context
import android.content.Intent
import android.util.Log

class AppIconUpdateReceiver : BroadcastReceiver() {
  override fun onReceive(context: Context, intent: Intent) {
    if (intent.action != Intent.ACTION_MY_PACKAGE_REPLACED) return
    try {
      val store = LauncherIconStore(context)
      store.read().repair()?.let { store.apply(it) }
    } catch (error: Exception) {
      Log.w("CindyAppIcon", "Unable to restore the launcher icon", error)
    }
  }
}
