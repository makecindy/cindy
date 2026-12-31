package app.cindy.phonetools

import android.content.ComponentName
import android.content.Intent
import android.provider.CalendarContract
import android.provider.Settings
import android.os.Handler
import android.os.Looper
import expo.modules.kotlin.Promise
import expo.modules.kotlin.modules.Module
import expo.modules.kotlin.modules.ModuleDefinition

class CindyPhoneToolsModule : Module() {
    private val main = Handler(Looper.getMainLooper())

    override fun definition() = ModuleDefinition {
        Name("CindyPhoneTools")

        Constants {
            val context = appContext.reactContext
            val available = context != null && runCatching {
                context.packageManager.getServiceInfo(ComponentName(context, PhoneActionService::class.java), 0)
            }.isSuccess
            mapOf("available" to available)
        }

        Function("isEnabled") { PhoneActionService.instance != null }
        Function("settings") {
            appContext.currentActivity?.startActivity(Intent(Settings.ACTION_ACCESSIBILITY_SETTINGS))
            Unit
        }
        Function("calendar") { start: Double, end: Double, title: String ->
            val activity = appContext.currentActivity ?: return@Function false
            val intent = Intent(Intent.ACTION_INSERT, CalendarContract.Events.CONTENT_URI)
                .putExtra(CalendarContract.EXTRA_EVENT_BEGIN_TIME, start.toLong())
                .putExtra(CalendarContract.EXTRA_EVENT_END_TIME, end.toLong())
                .putExtra(CalendarContract.Events.TITLE, title)
            runCatching { activity.startActivity(intent) }.isSuccess
        }
        AsyncFunction("perform") { id: String, op: String, app: String, target: String, value: String, promise: Promise ->
            main.post {
                val service = PhoneActionService.instance
                if (service == null) promise.reject("UNAVAILABLE", "Phone control is off", null)
                else service.request(id, op, app, target, value, promise)
            }
            Unit
        }
        Function("cancel") { id: String ->
            main.post { PhoneActionService.instance?.cancel(id) }
            Unit
        }
        OnDestroy {
            main.post { PhoneActionService.instance?.cancel(null) }
        }
    }
}
