package app.cindy.agentactivity

import expo.modules.kotlin.modules.Module
import expo.modules.kotlin.modules.ModuleDefinition

class CindyAgentActivityModule : Module() {
  override fun definition() = ModuleDefinition {
    Name("CindyAgentActivity")
    Events("pushRegistrationChanged", "foregroundActivityConflict")

    OnCreate {
      AgentActivityDelivery.registrationChanged = {
        try {
          sendEvent("pushRegistrationChanged", emptyMap<String, Any>())
        } catch (_: Exception) {
        }
      }
      AgentActivityDelivery.foregroundConflict = {
        try {
          sendEvent("foregroundActivityConflict", emptyMap<String, Any>())
        } catch (_: Exception) {
        }
      }
    }

    OnDestroy {
      AgentActivityDelivery.registrationChanged = null
      AgentActivityDelivery.foregroundConflict = null
      AgentActivityDelivery.setForegroundActive(false)
    }

    OnActivityEntersForeground {
      AgentActivityDelivery.setForegroundActive(true)
      AgentActivityDelivery.registrationChanged?.invoke()
    }

    OnActivityEntersBackground {
      AgentActivityDelivery.setForegroundActive(false)
    }

    Function("isSupported") {
      AgentActivityDelivery.isSupported()
    }

    AsyncFunction("configureAccount") { accountScope: String?, userId: String?, channelName: String? ->
      val context = appContext.reactContext ?: return@AsyncFunction
      AgentActivityDelivery.configureAccount(context, accountScope, userId, channelName)
    }

    AsyncFunction("setPreferenceEnabled") { enabled: Boolean ->
      val context = appContext.reactContext ?: return@AsyncFunction
      AgentActivityDelivery.setPreferenceEnabled(context, enabled)
    }

    AsyncFunction("getPushRegistration") {
      val context = appContext.reactContext ?: return@AsyncFunction mapOf(
        "platform" to "android",
        "supported" to AgentActivityDelivery.isSupported(),
        "accountScope" to null,
        "enabled" to false,
        "active" to false,
        "startToken" to null,
        "updateToken" to null,
        "activityId" to null,
        "dismissed" to false,
        "supportsInputPushToken" to false,
        "isStale" to false,
        "confirmedAt" to null,
        "staleAt" to null,
      )
      AgentActivityDelivery.registration(context)
    }

    AsyncFunction("openSystemSettings") {
      val context = appContext.reactContext ?: return@AsyncFunction false
      AgentActivityDelivery.openSystemSettings(context)
    }

    Function("setState") { json: String? ->
      val context = appContext.reactContext ?: return@Function
      AgentActivityDelivery.setState(context, json)
    }

    Function("updateForeground") { scope: String, json: String?, observedAtMs: Double ->
      val context = appContext.reactContext ?: return@Function
      AgentActivityDelivery.updateForeground(context, scope, json, observedAtMs)
    }

    Function("markStale") {
      val context = appContext.reactContext ?: return@Function
      AgentActivityDelivery.markStale(context)
    }
  }
}
