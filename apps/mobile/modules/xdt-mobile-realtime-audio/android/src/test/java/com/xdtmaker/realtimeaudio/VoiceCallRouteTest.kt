package com.xdtmaker.realtimeaudio

import android.media.AudioDeviceCallback
import android.media.AudioDeviceInfo
import android.media.AudioManager
import io.mockk.every
import io.mockk.just
import io.mockk.mockk
import io.mockk.runs
import io.mockk.slot
import io.mockk.verify
import java.util.concurrent.Executor
import org.junit.Assert.assertEquals
import org.junit.Test

class VoiceCallRouteTest {
  private fun device(typeId: Int) = mockk<AudioDeviceInfo> { every { type } returns typeId }

  private val speaker = device(AudioDeviceInfo.TYPE_BUILTIN_SPEAKER)
  private val earpiece = device(AudioDeviceInfo.TYPE_BUILTIN_EARPIECE)
  private val headset = device(AudioDeviceInfo.TYPE_BLUETOOTH_SCO)
  private val internal = listOf(speaker, earpiece)
  private var available = internal
  private var selected = earpiece
  private val devices = slot<AudioDeviceCallback>()
  private val selection = slot<AudioManager.OnCommunicationDeviceChangedListener>()
  private val executor = slot<Executor>()
  private val pending = ArrayDeque<Runnable>()
  private val actions = mutableListOf<String>()
  private val manager = mockk<AudioManager> {
    every { registerAudioDeviceCallback(capture(devices), null) } just runs
    every { unregisterAudioDeviceCallback(any()) } just runs
    every { addOnCommunicationDeviceChangedListener(capture(executor), capture(selection)) } just runs
    every { removeOnCommunicationDeviceChangedListener(any()) } just runs
    every { availableCommunicationDevices } answers { available }
    every { communicationDevice } answers { selected }
    every { setCommunicationDevice(speaker) } answers {
      actions.add("speaker")
      true
    }
    every { clearCommunicationDevice() } answers { actions.add("clear") }
  }
  private val route = VoiceCallRoute(manager) { pending.add(it) }

  private fun drain() {
    while (pending.isNotEmpty()) pending.removeFirst().run()
  }

  private fun select(device: AudioDeviceInfo) {
    selected = device
    val listener = selection.captured
    executor.captured.execute { listener.onCommunicationDeviceChanged(device) }
    drain()
  }

  @Test
  fun releasesOnlyTheAcceptedFallbackWhenCallAudioBecomesAvailable() {
    route.start()
    select(speaker)
    val media = device(AudioDeviceInfo.TYPE_BLUETOOTH_A2DP)
    devices.captured.onAudioDevicesAdded(arrayOf(media))
    drain()
    assertEquals(listOf("speaker"), actions)
    available = internal + headset
    devices.captured.onAudioDevicesAdded(arrayOf(headset))
    drain()
    assertEquals(listOf("speaker", "clear"), actions)
    select(headset)
    select(speaker)
    devices.captured.onAudioDevicesAdded(arrayOf(headset))
    drain()
    route.stop()
    assertEquals(listOf("speaker", "clear"), actions)
  }

  @Test
  fun rechecksAnIncompleteStartupSnapshotWithoutTreatingMediaAsACallEndpoint() {
    val media = device(AudioDeviceInfo.TYPE_BLUETOOTH_A2DP)
    available = listOf(earpiece, media)
    route.start()
    assertEquals(emptyList<String>(), actions)
    available = internal + media
    devices.captured.onAudioDevicesAdded(arrayOf(speaker))
    drain()
    assertEquals(listOf("speaker"), actions)
    route.stop()
    assertEquals(listOf("speaker", "clear"), actions)
  }

  @Test
  fun leavesPreconnectedAndUserSelectedRoutesAlone() {
    available = internal + listOf(headset, device(AudioDeviceInfo.TYPE_BLE_HEADSET))
    selected = headset
    route.start()
    select(speaker)
    route.stop()
    assertEquals(emptyList<String>(), actions)
  }

  @Test
  fun waitsForTheLastExternalDeviceAndActiveRouteToDisappearBeforeFallingBackOnce() {
    val wired = device(AudioDeviceInfo.TYPE_WIRED_HEADSET)
    available = internal + headset + wired
    selected = wired
    route.start()
    available = internal + wired
    devices.captured.onAudioDevicesRemoved(arrayOf(headset))
    drain()
    available = internal
    devices.captured.onAudioDevicesRemoved(arrayOf(wired))
    drain()
    assertEquals(emptyList<String>(), actions)
    select(earpiece)
    select(speaker)
    select(earpiece)
    assertEquals(listOf("speaker"), actions)
    route.stop()
    assertEquals(listOf("speaker", "clear"), actions)
  }

  @Test
  fun observesDevicesThatBecomeReadyDuringRegistrationAndIgnoresOldCallbacksAfterRedial() {
    every { manager.registerAudioDeviceCallback(capture(devices), null) } answers { available = internal + headset }
    route.start()
    val first = devices.captured
    val listener = selection.captured
    first.onAudioDevicesRemoved(arrayOf(headset))
    route.stop()
    verify(exactly = 1) { manager.unregisterAudioDeviceCallback(first) }
    verify(exactly = 1) { manager.removeOnCommunicationDeviceChangedListener(listener) }
    val next = VoiceCallRoute(manager) { pending.add(it) }
    next.start()
    available = internal
    first.onAudioDevicesRemoved(arrayOf(headset))
    drain()
    next.stop()
    assertEquals(emptyList<String>(), actions)
  }

  @Test
  fun neverClearsARejectedOrPreexistingSpeakerSelection() {
    every { manager.setCommunicationDevice(speaker) } returns false
    route.start()
    available = internal + headset
    devices.captured.onAudioDevicesAdded(arrayOf(headset))
    drain()
    route.stop()
    selected = speaker
    available = internal
    val next = VoiceCallRoute(manager) { pending.add(it) }
    next.start()
    next.stop()
    verify(exactly = 1) { manager.setCommunicationDevice(any()) }
    assertEquals(emptyList<String>(), actions)
  }
}
