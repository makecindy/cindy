package com.xdtmaker.realtimeaudio

import android.media.AudioDeviceCallback
import android.media.AudioDeviceInfo
import android.media.AudioManager
import android.os.Build
import android.util.Log
import androidx.annotation.RequiresApi
import java.util.concurrent.Executor
import java.util.concurrent.RejectedExecutionException

@RequiresApi(Build.VERSION_CODES.S)
internal class VoiceCallRoute(
  private val manager: AudioManager,
  stateExecutor: Executor,
) {
  private var active = false
  private var fallbackPending = true
  private var requested: AudioDeviceInfo? = null
  private var hadExternal = false
  private var reportedEnumerationFailure = false

  private val callbacks = Executor { task ->
    try {
      stateExecutor.execute { if (active) task.run() }
    } catch (_: RejectedExecutionException) {
    }
  }

  private val devices = object : AudioDeviceCallback() {
    override fun onAudioDevicesAdded(addedDevices: Array<AudioDeviceInfo>) = callbacks.execute(::refresh)
    override fun onAudioDevicesRemoved(removedDevices: Array<AudioDeviceInfo>) = callbacks.execute(::refresh)
  }
  private val selection = AudioManager.OnCommunicationDeviceChangedListener { refresh() }

  fun start() {
    active = true
    if (runCatching { manager.registerAudioDeviceCallback(devices, null) }.isFailure) return
    runCatching { manager.addOnCommunicationDeviceChangedListener(callbacks, selection) }
    refresh()
  }

  fun stop() {
    active = false
    runCatching { manager.unregisterAudioDeviceCallback(devices) }
    runCatching { manager.removeOnCommunicationDeviceChangedListener(selection) }
    releaseRequest()
  }

  private fun refresh() {
    val available = runCatching { manager.availableCommunicationDevices }.getOrElse {
      if (!reportedEnumerationFailure) {
        reportedEnumerationFailure = true
        Log.w("VoiceCallRoute", "refresh: COMMUNICATION_DEVICE_ENUMERATION_FAILED")
      }
      return
    }
    val current = runCatching { manager.communicationDevice }.getOrElse { return }
    val external = available.filter { it.isExternal() }
    val wasExternal = hadExternal
    hadExternal = current?.isExternal() == true || external.isNotEmpty()
    val previous = requested
    if (previous != null && available.none { it.id == previous.id }) releaseRequest()
    if (hadExternal) {
      fallbackPending = true
      if (requested?.type == AudioDeviceInfo.TYPE_BUILTIN_SPEAKER) releaseRequest()
      if (wasExternal || current?.isExternal() == true) return
      val headset = external.singleOrNull() ?: return
      if (headset.type == AudioDeviceInfo.TYPE_BLUETOOTH_SCO || headset.type == AudioDeviceInfo.TYPE_BLE_HEADSET) {
        request(headset)
      }
      return
    }
    if (!fallbackPending || requested != null) return
    val speaker = available.firstOrNull { it.type == AudioDeviceInfo.TYPE_BUILTIN_SPEAKER } ?: return
    fallbackPending = false
    if (current?.type != AudioDeviceInfo.TYPE_BUILTIN_SPEAKER) request(speaker)
  }

  private fun request(device: AudioDeviceInfo) {
    if (runCatching { manager.setCommunicationDevice(device) }.getOrDefault(false)) requested = device
  }

  private fun releaseRequest() {
    if (requested != null && runCatching { manager.clearCommunicationDevice() }.isSuccess) {
      requested = null
    }
  }

  private fun AudioDeviceInfo.isExternal() = when (type) {
    AudioDeviceInfo.TYPE_BUILTIN_EARPIECE,
    AudioDeviceInfo.TYPE_BUILTIN_SPEAKER,
    AudioDeviceInfo.TYPE_BUILTIN_SPEAKER_SAFE,
    AudioDeviceInfo.TYPE_BLUETOOTH_A2DP,
    AudioDeviceInfo.TYPE_UNKNOWN -> false
    else -> true
  }
}
