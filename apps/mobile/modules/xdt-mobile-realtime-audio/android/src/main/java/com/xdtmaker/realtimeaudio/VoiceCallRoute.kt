package com.xdtmaker.realtimeaudio

import android.media.AudioDeviceCallback
import android.media.AudioDeviceInfo
import android.media.AudioManager
import android.os.Build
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
  private var requestedSpeaker = false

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
    releaseSpeaker()
  }

  private fun refresh() {
    val available = runCatching { manager.availableCommunicationDevices }.getOrElse { return }
    val current = runCatching { manager.communicationDevice }.getOrElse { return }
    if (current?.isExternal() == true || available.any { it.isExternal() }) {
      fallbackPending = true
      releaseSpeaker()
      return
    }
    if (!fallbackPending || requestedSpeaker) return
    val speaker = available.firstOrNull { it.type == AudioDeviceInfo.TYPE_BUILTIN_SPEAKER } ?: return
    fallbackPending = false
    if (current?.type == AudioDeviceInfo.TYPE_BUILTIN_SPEAKER) return
    requestedSpeaker = runCatching { manager.setCommunicationDevice(speaker) }.getOrDefault(false)
  }

  private fun releaseSpeaker() {
    if (requestedSpeaker && runCatching { manager.clearCommunicationDevice() }.isSuccess) {
      requestedSpeaker = false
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
