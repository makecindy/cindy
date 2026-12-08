package com.cindy.composer

import android.content.Context
import android.hardware.input.InputManager
import android.view.InputDevice
import android.view.KeyEvent
import android.view.ViewTreeObserver
import expo.modules.kotlin.AppContext
import expo.modules.kotlin.modules.Module
import expo.modules.kotlin.modules.ModuleDefinition
import expo.modules.kotlin.viewevent.EventDispatcher
import expo.modules.kotlin.views.ExpoView

class CindyComposerKeyboardModule : Module() {
  override fun definition() = ModuleDefinition {
    Name("CindyComposerKeyboard")
    View(ComposerKeyboardView::class) {
      Events("onVoiceShortcut")
      Prop("shortcutEnabled") { view: ComposerKeyboardView, enabled: Boolean -> view.shortcutEnabled = enabled }
    }
  }
}

class ComposerKeyboardView(context: Context, appContext: AppContext) : ExpoView(context, appContext) {
  private val onVoiceShortcut by EventDispatcher()
  private var startedAt: Long? = null
  private var spaceDevice: Int? = null
  var shortcutEnabled = false
    set(value) {
      field = value
      if (!value) cancelShortcut()
    }
  private val inputManager = context.getSystemService(Context.INPUT_SERVICE) as InputManager
  private val deviceListener = object : InputManager.InputDeviceListener {
    override fun onInputDeviceAdded(deviceId: Int) {}
    override fun onInputDeviceChanged(deviceId: Int) {}
    override fun onInputDeviceRemoved(deviceId: Int) {
      if (spaceDevice == deviceId) cancelShortcut()
    }
  }
  private val focusListener = ViewTreeObserver.OnGlobalFocusChangeListener { _, _ ->
    if (!hasFocus()) cancelShortcut()
  }

  private fun cancelShortcut() {
    if (startedAt != null) onVoiceShortcut(mapOf("phase" to "cancel"))
    startedAt = null
    spaceDevice = null
  }

  override fun onAttachedToWindow() {
    super.onAttachedToWindow()
    inputManager.registerInputDeviceListener(deviceListener, null)
    viewTreeObserver.addOnGlobalFocusChangeListener(focusListener)
  }

  override fun onDetachedFromWindow() {
    cancelShortcut()
    inputManager.unregisterInputDeviceListener(deviceListener)
    viewTreeObserver.removeOnGlobalFocusChangeListener(focusListener)
    super.onDetachedFromWindow()
  }

  override fun onWindowFocusChanged(hasWindowFocus: Boolean) {
    super.onWindowFocusChanged(hasWindowFocus)
    if (!hasWindowFocus) cancelShortcut()
  }

  override fun dispatchKeyEvent(event: KeyEvent): Boolean {
    val space = event.keyCode == KeyEvent.KEYCODE_SPACE
    if (spaceDevice == event.deviceId) {
      val releasedModifier = when (event.keyCode) {
        KeyEvent.KEYCODE_CTRL_LEFT -> event.metaState and KeyEvent.META_CTRL_RIGHT_ON == 0
        KeyEvent.KEYCODE_CTRL_RIGHT -> event.metaState and KeyEvent.META_CTRL_LEFT_ON == 0
        KeyEvent.KEYCODE_SHIFT_LEFT -> event.metaState and KeyEvent.META_SHIFT_RIGHT_ON == 0
        KeyEvent.KEYCODE_SHIFT_RIGHT -> event.metaState and KeyEvent.META_SHIFT_LEFT_ON == 0
        else -> false
      }
      if (event.action == KeyEvent.ACTION_UP && (space || releasedModifier)) {
        startedAt?.let { start ->
          onVoiceShortcut(mapOf("phase" to (if (event.isCanceled) "cancel" else "up"), "duration" to (event.eventTime - start)))
        }
        startedAt = null
        if (space) spaceDevice = null
      }
      if (space) return true
    }
    if (shortcutEnabled && hasFocus() && space && spaceDevice == null && event.action == KeyEvent.ACTION_DOWN &&
      event.repeatCount == 0 && event.hasModifiers(KeyEvent.META_CTRL_ON or KeyEvent.META_SHIFT_ON) &&
      event.isFromSource(InputDevice.SOURCE_KEYBOARD) && event.device?.isVirtual == false) {
      startedAt = event.eventTime
      spaceDevice = event.deviceId
      onVoiceShortcut(mapOf("phase" to "down"))
      return true
    }
    return super.dispatchKeyEvent(event)
  }
}
