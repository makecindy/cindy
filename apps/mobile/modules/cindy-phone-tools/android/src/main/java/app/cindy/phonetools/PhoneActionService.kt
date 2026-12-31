package app.cindy.phonetools

import android.accessibilityservice.AccessibilityService
import android.app.AlertDialog
import android.app.KeyguardManager
import android.content.Intent
import android.os.Bundle
import android.os.Handler
import android.os.Looper
import android.os.PowerManager
import android.view.WindowManager
import android.view.accessibility.AccessibilityEvent
import android.view.accessibility.AccessibilityNodeInfo
import expo.modules.kotlin.Promise

class PhoneActionService : AccessibilityService() {
    companion object {
        @Volatile var instance: PhoneActionService? = null
            private set
        private val restricted = Regex("password|passcode|verification code|security code|one.time code|\\b(otp|pin|cvv|cvc)\\b|payment|pay now|credit card|验证码|校验码|密码|支付|付款|转账|银行卡|驗證碼|密碼|轉帳|銀行卡", RegexOption.IGNORE_CASE)
    }

    private val handler = Handler(Looper.getMainLooper())
    private var pending: Pending? = null
    private class Pending(val owner: String, val dialog: AlertDialog, val promise: Promise)
    private val timeout = Runnable { cancel(null) }

    override fun onServiceConnected() { instance = this }
    override fun onAccessibilityEvent(event: AccessibilityEvent?) = Unit
    override fun onInterrupt() = cancel(null)
    override fun onDestroy() {
        cancel(null)
        if (instance === this) instance = null
        super.onDestroy()
    }

    fun cancel(owner: String?) {
        val item = pending ?: return
        if (owner != null && item.owner != owner) return
        pending = null
        handler.removeCallbacks(timeout)
        item.dialog.dismiss()
        item.promise.reject("CANCELLED", "User intervention required", null)
    }

    private fun unlocked() = getSystemService(PowerManager::class.java).isInteractive &&
        !getSystemService(KeyguardManager::class.java).isDeviceLocked

    private fun nodes(app: String): List<AccessibilityNodeInfo> {
        val root = checkNotNull(rootInActiveWindow)
        check(root.packageName?.toString() == app)
        val queue = ArrayDeque<AccessibilityNodeInfo>()
        val result = mutableListOf<AccessibilityNodeInfo>()
        queue.add(root)
        while (queue.isNotEmpty() && result.size < 160) {
            val node = queue.removeFirst()
            if (node.packageName?.toString() != app || !node.isVisibleToUser) continue
            check(!node.isPassword && !restricted.containsMatchIn(node.text?.toString().orEmpty()) &&
                !restricted.containsMatchIn(node.contentDescription?.toString().orEmpty()))
            result.add(node)
            for (i in 0 until minOf(node.childCount, 160 - queue.size)) node.getChild(i)?.let { queue.add(it) }
        }
        return result
    }

    private fun label(node: AccessibilityNodeInfo): String =
        (node.text ?: node.contentDescription ?: "").toString().trim().take(256)

    private fun execute(op: String, app: String, target: String, value: String): String {
        check(unlocked())
        if (op == "open") {
            startActivity(checkNotNull(packageManager.getLaunchIntentForPackage(app)).addFlags(Intent.FLAG_ACTIVITY_NEW_TASK))
            return "Launch requested"
        }
        val visible = nodes(app)
        if (op == "read") return visible.filterNot { it.isEditable || it.isPassword }.map(::label)
            .filter { it.isNotBlank() }.distinct().joinToString("\n").take(3500)
        val node = visible.single {
            if (op == "scroll") it.isScrollable else target.isNotBlank() && label(it) == target
        }
        check(node.refresh() && node.isVisibleToUser && node.isEnabled && !node.isPassword &&
            node.packageName?.toString() == app && (op == "scroll" || label(node) == target))
        val dispatched = when (op) {
            "tap" -> node.isClickable && node.performAction(AccessibilityNodeInfo.ACTION_CLICK)
            "input" -> node.isEditable && node.performAction(AccessibilityNodeInfo.ACTION_SET_TEXT, Bundle().apply {
                putCharSequence(AccessibilityNodeInfo.ACTION_ARGUMENT_SET_TEXT_CHARSEQUENCE, value)
            })
            "scroll" -> node.performAction(AccessibilityNodeInfo.ACTION_SCROLL_FORWARD)
            else -> false
        }
        return if (dispatched) "Action dispatched. Verify outcome before continuing." else "Not confirmed. Do not retry."
    }

    fun request(id: String, op: String, app: String, target: String, value: String, promise: Promise) {
        val action = when (op) {
            "read" -> R.string.cindy_phone_read
            "open" -> R.string.cindy_phone_open
            "tap" -> R.string.cindy_phone_tap
            "input" -> R.string.cindy_phone_input
            "scroll" -> R.string.cindy_phone_scroll
            else -> null
        }
        if (pending != null || !unlocked() || action == null || app == packageName ||
            !app.matches(Regex("[a-zA-Z][a-zA-Z0-9_.]{1,159}")) || app.startsWith("com.android.") ||
            app.startsWith("com.google.android.permissioncontroller") || app == "android" ||
            restricted.containsMatchIn(target + " " + value) || target.length > 150 || value.length > 500 ||
            (target + value).any { it.isISOControl() || it.category == CharCategory.FORMAT || it == '\u2028' || it == '\u2029' }) {
            promise.reject("UNAVAILABLE", "Operation unavailable", null)
            return
        }
        val text = listOf(app, getString(action), target, value).filter { it.isNotEmpty() }.joinToString("\n")
        val dialog = AlertDialog.Builder(this, android.R.style.Theme_DeviceDefault_Dialog_Alert)
            .setTitle(R.string.cindy_phone_control)
            .setMessage(text)
            .setNegativeButton(android.R.string.cancel) { _, _ -> cancel(id) }
            .setOnCancelListener { cancel(id) }
            .setPositiveButton(android.R.string.ok) { dialog, _ ->
                if (pending?.dialog === dialog) {
                    pending = null
                    handler.removeCallbacks(timeout)
                    dialog.dismiss()
                    runCatching { execute(op, app, target, value) }
                        .onSuccess { promise.resolve(it) }
                        .onFailure { promise.reject("UNAVAILABLE", "Check the app and take over", null) }
                }
            }.create()
        dialog.window?.apply {
            setType(WindowManager.LayoutParams.TYPE_ACCESSIBILITY_OVERLAY)
            addFlags(WindowManager.LayoutParams.FLAG_SECURE)
        }
        pending = Pending(id, dialog, promise)
        handler.postDelayed(timeout, 60000)
        runCatching {
            dialog.show()
            dialog.getButton(AlertDialog.BUTTON_POSITIVE).filterTouchesWhenObscured = true
        }.onFailure { cancel(id) }
    }
}
