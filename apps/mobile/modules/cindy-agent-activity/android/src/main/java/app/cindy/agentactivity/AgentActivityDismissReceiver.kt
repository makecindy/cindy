package app.cindy.agentactivity

import android.content.BroadcastReceiver
import android.content.Context
import android.content.Intent

class AgentActivityDismissReceiver : BroadcastReceiver() {
  override fun onReceive(context: Context, intent: Intent?) {
    if (intent?.action == AgentActivityDelivery.ACTION_DISMISSED) {
      AgentActivityDelivery.onDismissed(context.applicationContext)
    }
  }
}
