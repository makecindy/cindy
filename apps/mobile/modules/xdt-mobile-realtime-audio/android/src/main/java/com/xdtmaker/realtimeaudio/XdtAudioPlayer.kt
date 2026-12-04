package com.xdtmaker.realtimeaudio

import android.media.AudioAttributes
import android.media.AudioFormat
import android.media.AudioTrack
import android.os.Build
import android.os.Process
import java.util.concurrent.LinkedBlockingQueue
import java.util.concurrent.TimeUnit
import java.util.concurrent.atomic.AtomicBoolean
import java.util.concurrent.atomic.AtomicInteger
import kotlin.math.PI
import kotlin.math.ceil
import kotlin.math.floor
import kotlin.math.max
import kotlin.math.min
import kotlin.math.pow
import kotlin.math.roundToInt
import kotlin.math.sin
import kotlin.math.sqrt

/**
 * Low-latency streaming PCM16 voice-call playback on Android using AudioTrack
 * in USAGE_VOICE_COMMUNICATION mode so the hardware HAL feeds acoustic echo
 * cancellation on the paired VOICE_COMMUNICATION AudioRecord.
 */
internal class XdtAudioPlayer(
  private val onLevel: (itemId: String, level: Double, playedMs: Double) -> Unit,
  private val onFinished: (itemId: String, playedMs: Double) -> Unit,
) {
  private data class PlaybackChunk(
    val generation: Int,
    val itemId: String,
    val pcm16: ByteArray,
    val sampleRate: Int,
    val done: Boolean,
  )

  private val queue = LinkedBlockingQueue<PlaybackChunk>(256)
  private val running = AtomicBoolean(false)
  private val generation = AtomicInteger(0)
  private var writerThread: Thread? = null
  @Volatile private var audioTrack: AudioTrack? = null
  @Volatile private var trackSampleRate: Int = 24_000
  @Volatile private var activeItemId: String? = null
  @Volatile private var activeItemStartHeadFrames: Long = 0L
  @Volatile private var activeItemQueuedMs: Double = 0.0
  @Volatile private var lastLevelEmitMs: Long = 0L

  fun start(sampleRate: Int) {
    stop()
    trackSampleRate = sampleRate.coerceIn(8_000, 48_000)
    val track = createAudioTrack(trackSampleRate)
    audioTrack = track
    generation.incrementAndGet()
    queue.clear()
    activeItemId = null
    activeItemQueuedMs = 0.0
    running.set(true)
    val thread = Thread({ runWriterLoop(track) }, "xdt-realtime-audio-playback")
    writerThread = thread
    thread.start()
  }

  fun enqueue(itemId: String, pcm16: ByteArray, sampleRate: Int, done: Boolean): Boolean {
    if (!running.get() || itemId.isEmpty()) return false
    val rate = sampleRate.coerceIn(8_000, 48_000)
    return queue.offer(PlaybackChunk(generation.get(), itemId, pcm16, rate, done))
  }

  fun stopPlayback(): Map<String, Any?> {
    val itemId = activeItemId
    val playedMs = currentPlayedMs()
    generation.incrementAndGet()
    queue.clear()
    activeItemId = null
    activeItemQueuedMs = 0.0
    val track = audioTrack
    if (track != null) {
      runCatching {
        if (track.playState == AudioTrack.PLAYSTATE_PLAYING) {
          track.pause()
        }
        track.flush()
      }
    }
    return mapOf("itemId" to itemId, "playedMs" to floor(playedMs))
  }

  fun playCue(kind: String) {
    if (!running.get()) return
    val rate = trackSampleRate
    val isDisconnect = kind == "disconnect"
    val totalSec = if (isDisconnect) 0.36 else 0.16
    val totalFrames = ceil(totalSec * rate).toInt().coerceAtLeast(1)
    val samples = FloatArray(totalFrames)
    if (isDisconnect) {
      mixCueTone(samples, rate, 0.0, 740.0, 659.25, 0.032, 0.11, 0.22, 0.08, 0.04, 0.008)
      mixCueTone(samples, rate, 0.14, 587.33, 523.25, 0.032, 0.13, 0.22, 0.08, 0.04, 0.008)
    } else {
      mixCueTone(samples, rate, 0.0, 880.0, 987.77, 0.032, 0.11, 0.18, 0.065, 0.04, 0.008)
    }
    val pcm = ByteArray(totalFrames * 2)
    for (i in 0 until totalFrames) {
      val s = (samples[i].coerceIn(-1f, 1f) * 32767f).roundToInt().coerceIn(-32768, 32767)
      pcm[i * 2] = (s and 0xff).toByte()
      pcm[i * 2 + 1] = ((s ushr 8) and 0xff).toByte()
    }
    Thread({
      runCatching {
        val attrs = AudioAttributes.Builder()
          .setUsage(AudioAttributes.USAGE_VOICE_COMMUNICATION)
          .setContentType(AudioAttributes.CONTENT_TYPE_SONIFICATION)
          .build()
        val format = AudioFormat.Builder()
          .setSampleRate(rate)
          .setEncoding(AudioFormat.ENCODING_PCM_16BIT)
          .setChannelMask(AudioFormat.CHANNEL_OUT_MONO)
          .build()
        val cueTrack = AudioTrack.Builder()
          .setAudioAttributes(attrs)
          .setAudioFormat(format)
          .setTransferMode(AudioTrack.MODE_STATIC)
          .setBufferSizeInBytes(pcm.size)
          .build()
        try {
          cueTrack.write(pcm, 0, pcm.size)
          cueTrack.play()
          Thread.sleep((totalSec * 1000).toLong() + 40L)
        } finally {
          runCatching { cueTrack.stop() }
          runCatching { cueTrack.release() }
        }
      }
    }, "xdt-realtime-audio-cue").start()
  }

  fun stop() {
    running.set(false)
    generation.incrementAndGet()
    queue.clear()
    activeItemId = null
    activeItemQueuedMs = 0.0
    val track = audioTrack
    audioTrack = null
    if (track != null) {
      runCatching { track.pause() }
      runCatching { track.flush() }
      runCatching { track.stop() }
    }
    val thread = writerThread
    writerThread = null
    if (thread != null && thread !== Thread.currentThread()) {
      runCatching { thread.join(500L) }
    }
    if (track != null) {
      runCatching { track.release() }
    }
  }

  private fun runWriterLoop(track: AudioTrack) {
    runCatching { Process.setThreadPriority(Process.THREAD_PRIORITY_URGENT_AUDIO) }
    while (running.get()) {
      val chunk = try {
        queue.poll(40L, TimeUnit.MILLISECONDS)
      } catch (_: InterruptedException) {
        break
      } ?: continue
      if (chunk.generation != generation.get()) continue

      if (activeItemId != chunk.itemId) {
        activeItemId = chunk.itemId
        activeItemStartHeadFrames = track.playbackHeadPosition.toLong() and 0xffffffffL
        activeItemQueuedMs = 0.0
      }

      if (chunk.pcm16.size >= 2) {
        val pcm = resampleIfNeeded(chunk.pcm16, chunk.sampleRate, trackSampleRate)
        if (track.playState != AudioTrack.PLAYSTATE_PLAYING) {
          runCatching { track.play() }
        }
        val rms = computeRms(pcm)
        val chunkMs = (pcm.size / 2).toDouble() / trackSampleRate.toDouble() * 1_000.0
        activeItemQueuedMs += chunkMs
        val nowMs = System.currentTimeMillis()
        if (nowMs - lastLevelEmitMs >= 50L) {
          lastLevelEmitMs = nowMs
          onLevel(chunk.itemId, min(1.0, rms * 3.5), currentPlayedMs())
        }
        var offset = 0
        while (offset < pcm.size && running.get() && chunk.generation == generation.get()) {
          val written = track.write(pcm, offset, pcm.size - offset, AudioTrack.WRITE_BLOCKING)
          if (written <= 0) break
          offset += written
        }
      }

      if (chunk.done && running.get() && chunk.generation == generation.get()) {
        val totalMs = activeItemQueuedMs
        // Wait briefly for the final audio tail in the HAL buffer to play out.
        val waitDeadline = System.currentTimeMillis() + 600L
        while (running.get() && chunk.generation == generation.get() && currentPlayedMs() + 25.0 < totalMs) {
          if (System.currentTimeMillis() >= waitDeadline) break
          try {
            Thread.sleep(20L)
          } catch (_: InterruptedException) {
            break
          }
        }
        if (running.get() && chunk.generation == generation.get()) {
          onFinished(chunk.itemId, totalMs)
        }
      }
    }
  }

  private fun currentPlayedMs(): Double {
    val track = audioTrack ?: return 0.0
    if (activeItemId == null) return 0.0
    val head = track.playbackHeadPosition.toLong() and 0xffffffffL
    val deltaFrames = max(0L, head - activeItemStartHeadFrames)
    val ms = deltaFrames.toDouble() / trackSampleRate.toDouble() * 1_000.0
    return min(activeItemQueuedMs, max(0.0, ms))
  }

  private fun createAudioTrack(sampleRate: Int): AudioTrack {
    val minBuf = AudioTrack.getMinBufferSize(
      sampleRate,
      AudioFormat.CHANNEL_OUT_MONO,
      AudioFormat.ENCODING_PCM_16BIT,
    ).coerceAtLeast(sampleRate / 10 * 2)
    val attrs = AudioAttributes.Builder()
      .setUsage(AudioAttributes.USAGE_VOICE_COMMUNICATION)
      .setContentType(AudioAttributes.CONTENT_TYPE_SPEECH)
      .build()
    val format = AudioFormat.Builder()
      .setSampleRate(sampleRate)
      .setEncoding(AudioFormat.ENCODING_PCM_16BIT)
      .setChannelMask(AudioFormat.CHANNEL_OUT_MONO)
      .build()
    val builder = AudioTrack.Builder()
      .setAudioAttributes(attrs)
      .setAudioFormat(format)
      .setTransferMode(AudioTrack.MODE_STREAM)
      .setBufferSizeInBytes(max(minBuf, sampleRate / 10 * 2))
    if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.O) {
      builder.setPerformanceMode(AudioTrack.PERFORMANCE_MODE_LOW_LATENCY)
    }
    return builder.build()
  }

  private fun resampleIfNeeded(pcm: ByteArray, srcRate: Int, dstRate: Int): ByteArray {
    if (srcRate == dstRate) return pcm
    val inFrames = pcm.size / 2
    if (inFrames <= 0) return pcm
    val outFrames = max(1, (inFrames.toDouble() * dstRate / srcRate).roundToInt())
    val out = ByteArray(outFrames * 2)
    for (i in 0 until outFrames) {
      val srcIdx = min(inFrames - 1, floor(i.toDouble() * srcRate / dstRate).toInt())
      out[i * 2] = pcm[srcIdx * 2]
      out[i * 2 + 1] = pcm[srcIdx * 2 + 1]
    }
    return out
  }

  private fun computeRms(pcm: ByteArray): Double {
    val frames = pcm.size / 2
    if (frames <= 0) return 0.0
    var sumSq = 0.0
    for (i in 0 until frames) {
      val lo = pcm[i * 2].toInt() and 0xff
      val hi = pcm[i * 2 + 1].toInt()
      val sample = ((hi shl 8) or lo).toShort().toDouble() / 32768.0
      sumSq += sample * sample
    }
    return sqrt(sumSq / frames.toDouble())
  }

  private fun cueGain(
    t: Double,
    attack: Double,
    decayAt: Double,
    duration: Double,
    volume: Double,
    bodyVolume: Double,
  ): Double {
    val silent = 0.0001
    if (t < attack) {
      val p = if (attack > 0) min(1.0, max(0.0, t / attack)) else 1.0
      return silent * (volume / silent).pow(p)
    }
    if (t < decayAt) {
      val p = if (decayAt > attack) min(1.0, max(0.0, (t - attack) / (decayAt - attack))) else 1.0
      return volume * (bodyVolume / volume).pow(p)
    }
    val p = if (duration > decayAt) min(1.0, max(0.0, (t - decayAt) / (duration - decayAt))) else 1.0
    return bodyVolume * (silent / bodyVolume).pow(p)
  }

  private fun mixCueTone(
    out: FloatArray,
    sampleRate: Int,
    delaySec: Double,
    fromHz: Double,
    toHz: Double,
    rampAt: Double,
    duration: Double,
    volume: Double,
    bodyVolume: Double,
    decayAt: Double,
    attack: Double,
  ) {
    val startFrame = (delaySec * sampleRate).roundToInt()
    val durFrames = (duration * sampleRate).roundToInt()
    var phase = 0.0
    for (i in 0 until durFrames) {
      val idx = startFrame + i
      if (idx >= out.size) break
      val t = i.toDouble() / sampleRate.toDouble()
      val freqP = if (rampAt > 0) min(1.0, t / rampAt) else 1.0
      val hz = fromHz + (toHz - fromHz) * freqP
      phase += 2.0 * PI * hz / sampleRate.toDouble()
      val env = cueGain(t, attack, decayAt, duration, volume, bodyVolume)
      out[idx] = (out[idx] + (sin(phase) * env).toFloat()).coerceIn(-1f, 1f)
    }
  }
}
