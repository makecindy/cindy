package com.xd.cindy.holdtotalk

import android.content.Context
import android.content.Intent
import android.media.AudioFormat
import android.os.Build
import android.os.Bundle
import android.os.Handler
import android.os.Looper
import android.os.ParcelFileDescriptor
import android.speech.ModelDownloadListener
import android.speech.RecognitionListener
import android.speech.RecognitionSupport
import android.speech.RecognitionSupportCallback
import android.speech.RecognizerIntent
import android.speech.SpeechRecognizer
import android.util.Base64
import android.view.View
import android.view.inputmethod.InputMethodManager
import android.webkit.WebView
import androidx.annotation.RequiresApi
import expo.modules.kotlin.Promise
import expo.modules.kotlin.functions.Queues
import expo.modules.kotlin.modules.Module
import expo.modules.kotlin.modules.ModuleDefinition
import java.io.OutputStream
import java.util.Locale
import java.util.concurrent.ConcurrentHashMap
import java.util.concurrent.ExecutorService
import java.util.concurrent.Executors
import java.util.concurrent.atomic.AtomicBoolean
import java.util.concurrent.atomic.AtomicReference

private const val EVENT_PCM_TRANSCRIPT = "onPcmTranscript"
private const val EVENT_PCM_ERROR = "onPcmError"
private const val AVAILABILITY_TIMEOUT_MS = 1_500L
private const val PREPARE_TIMEOUT_MS = 30_000L
private const val API33_DOWNLOAD_GRACE_MS = 1_500L

class CindyHoldToTalkModule : Module() {
  private val mainHandler = Handler(Looper.getMainLooper())
  private val callbackExecutor = Executors.newCachedThreadPool()
  private val destroyed = AtomicBoolean(false)
  private val sessions = ConcurrentHashMap<String, AndroidOnDevicePcmSession>()
  private val startingSessions = ConcurrentHashMap.newKeySet<String>()
  private val cancelledSessions = ConcurrentHashMap.newKeySet<String>()

  override fun definition() = ModuleDefinition {
    Name("CindyHoldToTalk")
    Events(EVENT_PCM_TRANSCRIPT, EVENT_PCM_ERROR)

    Constant("supported") { false }
    Constant("externalOverlaySupported") { false }
    Constant("tapOverlaySupported") { false }
    Constant("pcmSpeechSupported") { isOnDevicePcmSupported() }

    AsyncFunction("showComposerKeyboard") { tag: Int ->
      val editor = appContext.findView<View>(tag)?.findFocus() as? WebView ?: return@AsyncFunction false
      if (destroyed.get() || !editor.isAttachedToWindow || !editor.isShown || !editor.hasWindowFocus()
        || !editor.onCheckIsTextEditor()) return@AsyncFunction false
      editor.context.getSystemService(InputMethodManager::class.java)?.showSoftInput(editor, 0) == true
    }.runOnQueue(Queues.MAIN)

    AsyncFunction("availability") { locale: String, promise: Promise ->
      val context = appContext.reactContext
      if (destroyed.get() || context == null || Build.VERSION.SDK_INT < Build.VERSION_CODES.TIRAMISU || !SpeechRecognizer.isOnDeviceRecognitionAvailable(context)) {
        promise.resolve("unsupported")
        return@AsyncFunction
      }
      checkAvailabilityApi33(context, normalizeLocaleTag(locale)) { status, _ ->
        promise.resolve(status)
      }
    }

    AsyncFunction("prepareAssets") { locale: String, promise: Promise ->
      val context = appContext.reactContext
      if (destroyed.get() || context == null || Build.VERSION.SDK_INT < Build.VERSION_CODES.TIRAMISU || !SpeechRecognizer.isOnDeviceRecognitionAvailable(context)) {
        promise.resolve(false)
        return@AsyncFunction
      }
      val requested = normalizeLocaleTag(locale)
      checkAvailabilityApi33(context, requested) { status, matchedLocale ->
        if (destroyed.get()) {
          promise.resolve(false)
          return@checkAvailabilityApi33
        }
        if (status == "ready") {
          promise.resolve(true)
          return@checkAvailabilityApi33
        }
        if (status == "unsupported") {
          promise.resolve(false)
          return@checkAvailabilityApi33
        }
        prepareAssetsApi33(context, matchedLocale ?: requested) { installed ->
          promise.resolve(installed)
        }
      }
    }

    AsyncFunction("startPcmTranscription") { sessionId: String, locale: String, sampleRate: Double, allowDownload: Boolean, promise: Promise ->
      val context = appContext.reactContext
      if (destroyed.get() || context == null || Build.VERSION.SDK_INT < Build.VERSION_CODES.TIRAMISU || !SpeechRecognizer.isOnDeviceRecognitionAvailable(context)) {
        promise.resolve(false)
        return@AsyncFunction
      }
      sessions.remove(sessionId)?.cancel(mainHandler)
      cancelledSessions.remove(sessionId)
      startingSessions.add(sessionId)
      val normalizedLocale = normalizeLocaleTag(locale)
      checkAvailabilityApi33(context, normalizedLocale) { status, matchedLocale ->
        if (destroyed.get() || cancelledSessions.remove(sessionId)) {
          startingSessions.remove(sessionId)
          promise.resolve(false)
          return@checkAvailabilityApi33
        }
        if (status == "unsupported" || (status == "needsDownload" && !allowDownload)) {
          startingSessions.remove(sessionId)
          promise.resolve(false)
          return@checkAvailabilityApi33
        }
        startSessionApi33(
          context = context,
          sessionId = sessionId,
          locale = matchedLocale ?: normalizedLocale,
          sampleRate = if (sampleRate.isFinite() && sampleRate > 0) sampleRate.toInt() else 16_000,
        ) { started ->
          promise.resolve(started)
        }
      }
    }

    Function("appendPcm16") { sessionId: String, base64Pcm16: String ->
      if (destroyed.get() || base64Pcm16.isEmpty()) return@Function
      val session = sessions[sessionId] ?: return@Function
      val bytes = runCatching { Base64.decode(base64Pcm16, Base64.DEFAULT) }.getOrNull() ?: return@Function
      if (bytes.isEmpty()) return@Function
      session.enqueuePcm(bytes)
    }

    AsyncFunction("finishPcmTranscription") { sessionId: String, timeoutMs: Double, promise: Promise ->
      val session = sessions.remove(sessionId)
      if (session == null) {
        if (startingSessions.contains(sessionId)) {
          cancelledSessions.add(sessionId)
        }
        promise.resolve("")
        return@AsyncFunction
      }
      val clampedMs = timeoutMs.takeIf { it.isFinite() }?.toLong()?.coerceIn(150L, 5_000L) ?: 1_200L
      session.finish(clampedMs, mainHandler) { finalText ->
        promise.resolve(finalText)
      }
    }

    Function("cancelPcmTranscription") { sessionId: String ->
      val session = sessions.remove(sessionId)
      if (session != null) {
        session.cancel(mainHandler)
      } else if (startingSessions.contains(sessionId)) {
        cancelledSessions.add(sessionId)
      }
    }

    OnDestroy {
      destroyed.set(true)
      cancelledSessions.addAll(startingSessions)
      startingSessions.clear()
      val active = sessions.values.toList()
      sessions.clear()
      active.forEach { it.cancel(mainHandler) }
      callbackExecutor.shutdownNow()
    }
  }

  private fun isOnDevicePcmSupported(): Boolean {
    if (Build.VERSION.SDK_INT < Build.VERSION_CODES.TIRAMISU) return false
    val context = appContext.reactContext ?: return false
    return runCatching { SpeechRecognizer.isOnDeviceRecognitionAvailable(context) }.getOrDefault(false)
  }

  private fun normalizeLocaleTag(locale: String): String {
    val trimmed = locale.trim()
    return if (trimmed.isEmpty()) Locale.getDefault().toLanguageTag() else trimmed
  }

  @RequiresApi(Build.VERSION_CODES.TIRAMISU)
  private fun checkAvailabilityApi33(
    context: Context,
    localeTag: String,
    callback: (String, String?) -> Unit,
  ) {
    val settled = AtomicBoolean(false)
    val recognizerRef = AtomicReference<SpeechRecognizer?>(null)
    val resolve: (String, String?) -> Unit = { status, matchedLocale ->
      if (settled.compareAndSet(false, true)) {
        mainHandler.post {
          runCatching { recognizerRef.getAndSet(null)?.destroy() }
        }
        callback(status, matchedLocale)
      }
    }
    mainHandler.postDelayed({ resolve("unsupported", null) }, AVAILABILITY_TIMEOUT_MS)
    mainHandler.post {
      if (destroyed.get()) {
        resolve("unsupported", null)
        return@post
      }
      runCatching {
        val recognizer = SpeechRecognizer.createOnDeviceSpeechRecognizer(context)
        recognizerRef.set(recognizer)
        val intent = buildRecognitionIntent(localeTag)
        recognizer.checkRecognitionSupport(
          intent,
          callbackExecutor,
          object : RecognitionSupportCallback {
            override fun onSupportResult(recognitionSupport: RecognitionSupport) {
              val installed = recognitionSupport.installedOnDeviceLanguages
              val pending = recognitionSupport.pendingOnDeviceLanguages
              val supported = recognitionSupport.supportedOnDeviceLanguages
              val installedMatch = resolveMatchingLocaleTag(localeTag, installed)
              if (installedMatch != null) {
                resolve("ready", installedMatch)
                return
              }
              val pendingMatch = resolveMatchingLocaleTag(localeTag, pending)
              if (pendingMatch != null) {
                resolve("needsDownload", pendingMatch)
                return
              }
              val supportedMatch = resolveMatchingLocaleTag(localeTag, supported)
              if (supportedMatch != null) {
                resolve("needsDownload", supportedMatch)
                return
              }
              resolve("unsupported", null)
            }

            override fun onError(error: Int) {
              resolve("unsupported", null)
            }
          },
        )
      }.onFailure {
        resolve("unsupported", null)
      }
    }
  }

  @RequiresApi(Build.VERSION_CODES.TIRAMISU)
  private fun prepareAssetsApi33(
    context: Context,
    localeTag: String,
    callback: (Boolean) -> Unit,
  ) {
    val settled = AtomicBoolean(false)
    val recognizerRef = AtomicReference<SpeechRecognizer?>(null)
    val resolve: (Boolean, Long) -> Unit = { ok, destroyDelayMs ->
      if (settled.compareAndSet(false, true)) {
        val destroyAction = Runnable {
          runCatching { recognizerRef.getAndSet(null)?.destroy() }
        }
        if (destroyDelayMs > 0L) {
          mainHandler.postDelayed(destroyAction, destroyDelayMs)
        } else {
          mainHandler.post(destroyAction)
        }
        callback(ok)
      }
    }
    mainHandler.postDelayed({ resolve(false, 0L) }, PREPARE_TIMEOUT_MS)
    mainHandler.post {
      if (destroyed.get()) {
        resolve(false, 0L)
        return@post
      }
      runCatching {
        val recognizer = SpeechRecognizer.createOnDeviceSpeechRecognizer(context)
        recognizerRef.set(recognizer)
        val intent = buildRecognitionIntent(localeTag)
        if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.UPSIDE_DOWN_CAKE) {
          recognizer.triggerModelDownload(
            intent,
            callbackExecutor,
            object : ModelDownloadListener {
              override fun onProgress(completedPercent: Int) {}
              override fun onSuccess() {
                resolve(true, 0L)
              }
              override fun onScheduled() {
                resolve(false, 0L)
              }
              override fun onError(error: Int) {
                resolve(false, 0L)
              }
            },
          )
        } else {
          recognizer.triggerModelDownload(intent)
          resolve(false, API33_DOWNLOAD_GRACE_MS)
        }
      }.onFailure {
        resolve(false, 0L)
      }
    }
  }

  @RequiresApi(Build.VERSION_CODES.TIRAMISU)
  private fun startSessionApi33(
    context: Context,
    sessionId: String,
    locale: String,
    sampleRate: Int,
    callback: (Boolean) -> Unit,
  ) {
    mainHandler.post {
      if (destroyed.get() || cancelledSessions.remove(sessionId)) {
        startingSessions.remove(sessionId)
        callback(false)
        return@post
      }
      var readFd: ParcelFileDescriptor? = null
      var writeFd: ParcelFileDescriptor? = null
      var recognizer: SpeechRecognizer? = null
      var registered = false
      runCatching {
        val pipe = ParcelFileDescriptor.createPipe()
        readFd = pipe[0]
        writeFd = pipe[1]
        val createdRecognizer = SpeechRecognizer.createOnDeviceSpeechRecognizer(context)
        recognizer = createdRecognizer
        val session = AndroidOnDevicePcmSession(
          recognizer = createdRecognizer,
          writeStream = ParcelFileDescriptor.AutoCloseOutputStream(pipe[1]),
          onTranscript = { text, isFinal ->
            if (destroyed.get()) return@AndroidOnDevicePcmSession
            runCatching {
              sendEvent(
                EVENT_PCM_TRANSCRIPT,
                mapOf(
                  "sessionId" to sessionId,
                  "settled" to if (isFinal) text else "",
                  "pending" to if (isFinal) "" else text,
                  "text" to text,
                  "isFinal" to isFinal,
                ),
              )
            }
          },
          onError = { reason ->
            if (destroyed.get()) return@AndroidOnDevicePcmSession
            runCatching {
              sendEvent(
                EVENT_PCM_ERROR,
                mapOf(
                  "sessionId" to sessionId,
                  "reason" to reason,
                ),
              )
            }
          },
        )
        sessions[sessionId] = session
        registered = true
        val intent = buildRecognitionIntent(locale).apply {
          putExtra(RecognizerIntent.EXTRA_AUDIO_SOURCE, pipe[0])
          putExtra(RecognizerIntent.EXTRA_AUDIO_SOURCE_CHANNEL_COUNT, 1)
          putExtra(RecognizerIntent.EXTRA_AUDIO_SOURCE_ENCODING, AudioFormat.ENCODING_PCM_16BIT)
          putExtra(RecognizerIntent.EXTRA_AUDIO_SOURCE_SAMPLING_RATE, sampleRate)
        }
        createdRecognizer.setRecognitionListener(session.listener)
        createdRecognizer.startListening(intent)
        runCatching { readFd?.close() }
        readFd = null
        startingSessions.remove(sessionId)
        if (destroyed.get() || cancelledSessions.remove(sessionId)) {
          sessions.remove(sessionId)?.cancel(mainHandler)
          callback(false)
          return@post
        }
        callback(true)
      }.onFailure {
        startingSessions.remove(sessionId)
        cancelledSessions.remove(sessionId)
        if (registered) {
          sessions.remove(sessionId)?.cancel(mainHandler)
        } else {
          runCatching { writeFd?.close() }
          runCatching { recognizer?.destroy() }
        }
        runCatching { readFd?.close() }
        callback(false)
      }
    }
  }

  private fun buildRecognitionIntent(localeTag: String): Intent {
    return Intent(RecognizerIntent.ACTION_RECOGNIZE_SPEECH).apply {
      putExtra(RecognizerIntent.EXTRA_LANGUAGE_MODEL, RecognizerIntent.LANGUAGE_MODEL_FREE_FORM)
      putExtra(RecognizerIntent.EXTRA_LANGUAGE, localeTag)
      putExtra(RecognizerIntent.EXTRA_PARTIAL_RESULTS, true)
      putExtra(RecognizerIntent.EXTRA_PREFER_OFFLINE, true)
    }
  }

  private fun classifyChineseScript(normalizedTag: String): String? {
    val parts = normalizedTag.split('-')
    val primary = parts.firstOrNull() ?: return null
    if (primary != "zh" && primary != "cmn") return null
    if (parts.any { it == "hant" || it == "tw" || it == "hk" || it == "mo" }) return "hant"
    if (parts.any { it == "hans" || it == "cn" || it == "sg" }) return "hans"
    return "zh"
  }

  private fun resolveMatchingLocaleTag(requested: String, available: List<String>): String? {
    if (available.isEmpty()) return null
    val target = requested.replace('_', '-').lowercase(Locale.ROOT)
    available.firstOrNull { it.replace('_', '-').lowercase(Locale.ROOT) == target }?.let { return it }

    val targetChineseScript = classifyChineseScript(target)
    if (targetChineseScript != null) {
      if (targetChineseScript == "hans" || targetChineseScript == "hant") {
        available.firstOrNull { classifyChineseScript(it.replace('_', '-').lowercase(Locale.ROOT)) == targetChineseScript }
          ?.let { return it }
      }
      available.firstOrNull { classifyChineseScript(it.replace('_', '-').lowercase(Locale.ROOT)) != null }
        ?.let { return it }
    }

    val targetLang = target.substringBefore('-')
    if (targetLang.isEmpty()) return null
    return available.firstOrNull { entry ->
      entry.replace('_', '-').lowercase(Locale.ROOT).substringBefore('-') == targetLang
    }
  }
}

private class AndroidOnDevicePcmSession(
  private val recognizer: SpeechRecognizer,
  private val writeStream: OutputStream,
  private val onTranscript: (String, Boolean) -> Unit,
  private val onError: (String) -> Unit,
) {
  private val writerExecutor: ExecutorService = Executors.newSingleThreadExecutor { runnable ->
    Thread(runnable, "cindy-android-pcm-writer").apply { isDaemon = true }
  }
  private val closed = AtomicBoolean(false)
  private val finished = AtomicBoolean(false)
  private val writeClosed = AtomicBoolean(false)
  private val latestText = AtomicReference("")
  private val finishCallback = AtomicReference<((String) -> Unit)?>(null)

  val listener = object : RecognitionListener {
    override fun onReadyForSpeech(params: Bundle?) {}
    override fun onBeginningOfSpeech() {}
    override fun onRmsChanged(rmsdB: Float) {}
    override fun onBufferReceived(buffer: ByteArray?) {}
    override fun onEndOfSpeech() {}

    override fun onPartialResults(partialResults: Bundle?) {
      if (closed.get() || finished.get()) return
      val text = extractBestTranscript(partialResults) ?: return
      latestText.set(text)
      onTranscript(text, false)
    }

    override fun onResults(results: Bundle?) {
      finished.set(true)
      closeWriteEnd()
      val text = extractBestTranscript(results) ?: latestText.get()
      latestText.set(text)
      val callback = finishCallback.getAndSet(null)
      if (callback != null) {
        callback(text)
      } else if (!closed.get() && text.isNotEmpty()) {
        onTranscript(text, true)
      }
    }

    override fun onError(error: Int) {
      finished.set(true)
      closeWriteEnd()
      val callback = finishCallback.getAndSet(null)
      if (callback != null) {
        callback(latestText.get())
        return
      }
      if (closed.get()) return
      val reason = when (error) {
        SpeechRecognizer.ERROR_LANGUAGE_NOT_SUPPORTED,
        SpeechRecognizer.ERROR_LANGUAGE_UNAVAILABLE,
        -> "unsupported"
        SpeechRecognizer.ERROR_INSUFFICIENT_PERMISSIONS -> "micDenied"
        else -> "recognition"
      }
      onError(reason)
    }

    override fun onEvent(eventType: Int, params: Bundle?) {}
  }

  fun enqueuePcm(bytes: ByteArray) {
    if (writeClosed.get() || closed.get() || finished.get()) return
    runCatching {
      writerExecutor.execute {
        writePcm(bytes)
      }
    }
  }

  private fun writePcm(bytes: ByteArray) {
    if (writeClosed.get() || closed.get() || finished.get()) return
    runCatching {
      writeStream.write(bytes)
    }.onFailure {
      closeWriteEnd()
    }
  }

  fun finish(
    timeoutMs: Long,
    mainHandler: Handler,
    onDone: (String) -> Unit,
  ) {
    if (closed.get() || finished.get()) {
      closed.set(true)
      closeWriteEnd()
      writerExecutor.shutdownNow()
      mainHandler.post {
        runCatching { recognizer.destroy() }
      }
      onDone(latestText.get())
      return
    }
    val completed = AtomicBoolean(false)
    val settle: (String) -> Unit = { text ->
      if (completed.compareAndSet(false, true)) {
        closed.set(true)
        finished.set(true)
        finishCallback.set(null)
        closeWriteEnd()
        writerExecutor.shutdownNow()
        mainHandler.post {
          runCatching { recognizer.destroy() }
        }
        onDone(text)
      }
    }
    finishCallback.set(settle)
    if (finished.get()) {
      settle(latestText.get())
      return
    }
    closeWriteEnd()
    mainHandler.post {
      runCatching { recognizer.stopListening() }
    }
    mainHandler.postDelayed({
      settle(latestText.get())
    }, timeoutMs)
  }

  fun cancel(mainHandler: Handler) {
    if (!closed.compareAndSet(false, true)) return
    finished.set(true)
    finishCallback.getAndSet(null)?.invoke("")
    closeWriteEnd()
    writerExecutor.shutdownNow()
    mainHandler.post {
      runCatching { recognizer.cancel() }
      runCatching { recognizer.destroy() }
    }
  }

  private fun closeWriteEnd() {
    if (writeClosed.compareAndSet(false, true)) {
      runCatching { writeStream.close() }
    }
  }

  private fun extractBestTranscript(bundle: Bundle?): String? {
    val matches = bundle?.getStringArrayList(SpeechRecognizer.RESULTS_RECOGNITION) ?: return null
    val best = matches.firstOrNull()?.trim()
    return if (best.isNullOrEmpty()) null else best
  }
}
