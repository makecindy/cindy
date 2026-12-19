package app.cindy.agentactivity

import android.content.BroadcastReceiver
import android.content.Context
import android.content.Intent

class AgentActivityExpiryReceiver : BroadcastReceiver() {
  override fun onReceive(context: Context, intent: Intent?) {
    if (intent?.action == AgentActivityDelivery.ACTION_EXPIRED) {
      AgentActivityDelivery.onExpiryAlarm(context.applicationContext)
    }
  }
}
