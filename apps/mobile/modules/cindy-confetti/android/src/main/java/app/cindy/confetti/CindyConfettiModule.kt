package app.cindy.confetti

import android.content.Context
import android.graphics.Canvas
import android.graphics.Color
import android.graphics.Paint
import android.graphics.Path
import android.os.Handler
import android.os.Looper
import android.os.SystemClock
import android.provider.Settings
import android.view.Choreographer
import android.view.View
import android.view.ViewGroup
import expo.modules.kotlin.functions.Queues
import expo.modules.kotlin.modules.Module
import expo.modules.kotlin.modules.ModuleDefinition
import kotlin.math.PI
import kotlin.math.cos
import kotlin.math.max
import kotlin.math.min
import kotlin.math.pow
import kotlin.math.round
import kotlin.math.sin
import kotlin.random.Random

/**
 * Hardware-accelerated native confetti overlay for Android.
 *
 * Mounts a single non-interactive View on the current Activity's decorView and
 * draws all particles with color-batched Paths driven by Choreographer VSync,
 * keeping the React Native view hierarchy and JS/worklet threads completely idle.
 */
class CindyConfettiModule : Module() {
  private val activeBursts = mutableMapOf<String, ConfettiOverlayView>()
  private val mainHandler = Handler(Looper.getMainLooper())

  override fun definition() = ModuleDefinition {
    Name("CindyConfetti")

    AsyncFunction("burst") { id: String, x: Double, y: Double, durationMs: Double, colors: List<String> ->
      startBurst(id, x, y, durationMs, colors)
    }.runOnQueue(Queues.MAIN)

    AsyncFunction("cancel") { id: String ->
      cancelBurst(id)
    }.runOnQueue(Queues.MAIN)

    OnDestroy {
      mainHandler.post {
        val views = activeBursts.values.toList()
        activeBursts.clear()
        views.forEach { it.stopAndDetach() }
      }
    }
  }

  private fun startBurst(
    id: String,
    xDp: Double,
    yDp: Double,
    durationMs: Double,
    colors: List<String>,
  ): Boolean {
    if (id.isEmpty() || !xDp.isFinite() || !yDp.isFinite() || !durationMs.isFinite()) return false
    val activity = appContext.currentActivity ?: return false
    if (activity.isFinishing || activity.isDestroyed) return false

    val animatorScale = runCatching {
      Settings.Global.getFloat(activity.contentResolver, Settings.Global.ANIMATOR_DURATION_SCALE, 1f)
    }.getOrDefault(1f)
    if (animatorScale <= 0f) return false

    val parsedColors = colors.mapNotNull { raw ->
      runCatching { Color.parseColor(raw.trim()) }.getOrNull()
    }.toIntArray()
    if (parsedColors.isEmpty()) return false

    val decor = activity.window?.decorView as? ViewGroup ?: return false
    val density = activity.resources.displayMetrics.density.coerceAtLeast(1f)
    val viewportWidthDp = (if (decor.width > 0) decor.width else activity.resources.displayMetrics.widthPixels) / density
    val viewportHeightDp = (if (decor.height > 0) decor.height else activity.resources.displayMetrics.heightPixels) / density
    if (viewportWidthDp <= 0f || viewportHeightDp <= 0f) return false

    cancelBurst(id)

    val clampedX = xDp.toFloat().coerceIn(0f, viewportWidthDp)
    val clampedY = yDp.toFloat().coerceIn(0f, viewportHeightDp)
    val clampedDuration = durationMs.toLong().coerceIn(200L, 6000L)

    val overlay = ConfettiOverlayView(
      context = activity,
      originXDp = clampedX,
      originYDp = clampedY,
      viewportWidthDp = viewportWidthDp,
      density = density,
      durationMs = clampedDuration,
      palette = parsedColors,
      onComplete = { activeBursts.remove(id) },
    )
    activeBursts[id] = overlay
    decor.addView(
      overlay,
      ViewGroup.LayoutParams(ViewGroup.LayoutParams.MATCH_PARENT, ViewGroup.LayoutParams.MATCH_PARENT),
    )
    overlay.start()
    return true
  }

  private fun cancelBurst(id: String) {
    activeBursts.remove(id)?.stopAndDetach()
  }
}

private class ConfettiOverlayView(
  context: Context,
  private val originXDp: Float,
  private val originYDp: Float,
  viewportWidthDp: Float,
  private val density: Float,
  private val durationMs: Long,
  private val palette: IntArray,
  private val onComplete: () -> Unit,
) : View(context) {
  companion object {
    private const val CONFETTI_TICKS = 140f
    private const val DECAY = 0.9
    private const val INV_ONE_MINUS_DECAY = 1f / (1f - 0.9f)
    private const val GRAVITY_PER_TICK = 4.4f
    private const val PHONE_PARTICLE_COUNT = 72
    private const val WIDE_PARTICLE_COUNT = 108
    private const val WIDE_BREAKPOINT_DP = 600f
    private const val EARLY_EXIT_MIN_TICKS = 15f
  }

  private val colorCount = palette.size
  private val count = if (viewportWidthDp >= WIDE_BREAKPOINT_DP) WIDE_PARTICLE_COUNT else PHONE_PARTICLE_COUNT
  private val bucketOffsets = IntArray(colorCount + 1)
  private val vx = FloatArray(count)
  private val vy = FloatArray(count)
  private val driftX = FloatArray(count)
  private val wobbleAmp = FloatArray(count)
  private val wobblePhase = FloatArray(count)
  private val wobbleSpeed = FloatArray(count)
  private val tiltPhase = FloatArray(count)
  private val tiltSpeed = FloatArray(count)
  private val spinPhase = FloatArray(count)
  private val spinSpeed = FloatArray(count)
  private val halfW = FloatArray(count)
  private val halfH = FloatArray(count)
  private val isCircle = BooleanArray(count)

  private val paint = Paint(Paint.ANTI_ALIAS_FLAG).apply { style = Paint.Style.FILL }
  private val colorPaths = Array(colorCount) { Path() }

  private var startedAtMs = -1L
  private var currentTick = 0f
  private var running = false
  private var completed = false

  private val frameCallback = object : Choreographer.FrameCallback {
    override fun doFrame(frameTimeNanos: Long) {
      if (!running) return
      val nowMs = SystemClock.uptimeMillis()
      if (startedAtMs < 0L) startedAtMs = nowMs
      val elapsed = (nowMs - startedAtMs).coerceAtLeast(0L)
      if (elapsed >= durationMs) {
        stopAndDetach()
        return
      }
      currentTick = (elapsed.toFloat() / durationMs.toFloat()) * CONFETTI_TICKS
      invalidate()
      Choreographer.getInstance().postFrameCallback(this)
    }
  }

  init {
    isClickable = false
    isFocusable = false
    elevation = 1000f * density
    importantForAccessibility = IMPORTANT_FOR_ACCESSIBILITY_NO_HIDE_DESCENDANTS

    val basePerBucket = count / colorCount
    val remainder = count % colorCount
    var cursor = 0
    for (c in 0 until colorCount) {
      bucketOffsets[c] = cursor
      cursor += basePerBucket + if (c < remainder) 1 else 0
    }
    bucketOffsets[colorCount] = count

    val baseVelocity = max(15f, min(28f, viewportWidthDp * 0.056f))
    val edgeRatio = if (viewportWidthDp > 0f) originXDp / viewportWidthDp else 0.5f
    val edgeDrift = when {
      edgeRatio > 0.8f -> -0.9f
      edgeRatio < 0.2f -> 0.9f
      else -> 0f
    }

    val twoPi = (PI * 2.0).toFloat()
    for (i in 0 until count) {
      val angle = Random.nextFloat() * twoPi
      val velocity = baseVelocity * 0.45f + Random.nextFloat() * baseVelocity
      vx[i] = cos(angle) * velocity
      vy[i] = sin(angle) * velocity
      driftX[i] = edgeDrift * (0.4f + Random.nextFloat() * 0.8f) + (Random.nextFloat() - 0.5f) * 0.5f
      wobbleAmp[i] = 5f + Random.nextFloat() * 6f
      wobblePhase[i] = Random.nextFloat() * twoPi
      wobbleSpeed[i] = min(0.11f, Random.nextFloat() * 0.1f + 0.05f)
      tiltPhase[i] = Random.nextFloat() * twoPi
      tiltSpeed[i] = 0.12f + Random.nextFloat() * 0.14f
      spinPhase[i] = Random.nextFloat() * twoPi
      spinSpeed[i] = (Random.nextFloat() - 0.5f) * 0.24f

      val shapeRoll = Random.nextFloat()
      val scale = 0.82f + Random.nextFloat() * 0.45f
      val rawW = when {
        shapeRoll < 0.52f -> 9f
        shapeRoll < 0.8f -> 7f
        else -> 6f
      }
      val rawH = when {
        shapeRoll < 0.52f -> 5f
        shapeRoll < 0.8f -> 7f
        else -> 6f
      }
      halfW[i] = round(rawW * scale) * 0.5f * density
      halfH[i] = round(rawH * scale) * 0.5f * density
      isCircle[i] = shapeRoll >= 0.8f
    }
  }

  fun start() {
    if (running || completed) return
    running = true
    Choreographer.getInstance().postFrameCallback(frameCallback)
  }

  fun stopAndDetach() {
    if (completed) return
    completed = true
    running = false
    Choreographer.getInstance().removeFrameCallback(frameCallback)
    (parent as? ViewGroup)?.removeView(this)
    onComplete()
  }

  override fun onWindowVisibilityChanged(visibility: Int) {
    super.onWindowVisibilityChanged(visibility)
    if (visibility != VISIBLE && running) {
      stopAndDetach()
    }
  }

  override fun onDetachedFromWindow() {
    super.onDetachedFromWindow()
    if (!completed) {
      completed = true
      running = false
      Choreographer.getInstance().removeFrameCallback(frameCallback)
      onComplete()
    }
  }

  override fun onDraw(canvas: Canvas) {
    if (!running) return
    val k = currentTick
    val progress = (k / CONFETTI_TICKS).coerceIn(0f, 1f)
    val alphaInt = ((1f - progress) * 255f).toInt().coerceIn(0, 255)
    if (alphaInt <= 0) return

    val decayFactor = ((1.0 - DECAY.pow(k.toDouble())).toFloat()) * INV_ONE_MINUS_DECAY
    val gravityOffset = GRAVITY_PER_TICK * k
    val viewW = width.toFloat()
    val viewH = height.toFloat()
    val cullMargin = 24f * density
    var anyStillInPlay = false

    for (c in 0 until colorCount) {
      val path = colorPaths[c]
      path.rewind()
      val start = bucketOffsets[c]
      val end = bucketOffsets[c + 1]
      var bucketHasGeometry = false

      for (i in start until end) {
        val wobble = cos(wobblePhase[i] + wobbleSpeed[i] * k) * wobbleAmp[i]
        val cx = (originXDp + vx[i] * decayFactor + driftX[i] * k + wobble) * density
        val cy = (originYDp + vy[i] * decayFactor + gravityOffset) * density
        if (cy <= viewH + cullMargin && cx >= -cullMargin && cx <= viewW + cullMargin) {
          anyStillInPlay = true
        }
        if (cx < -cullMargin || cx > viewW + cullMargin || cy < -cullMargin || cy > viewH + cullMargin) {
          continue
        }

        val tilt = cos(tiltPhase[i] + tiltSpeed[i] * k)
        val hw = halfW[i]
        val hh = halfH[i] * tilt
        if (isCircle[i]) {
          val ry = kotlin.math.abs(hh)
          if (ry > 0.3f) {
            path.addOval(cx - hw, cy - ry, cx + hw, cy + ry, Path.Direction.CW)
            bucketHasGeometry = true
          }
        } else {
          val spin = spinPhase[i] + spinSpeed[i] * k
          val cs = cos(spin)
          val sn = sin(spin)
          val dx1 = hw * cs
          val dy1 = hw * sn
          val dx2 = -hh * sn
          val dy2 = hh * cs
          path.moveTo(cx - dx1 - dx2, cy - dy1 - dy2)
          path.lineTo(cx + dx1 - dx2, cy + dy1 - dy2)
          path.lineTo(cx + dx1 + dx2, cy + dy1 + dy2)
          path.lineTo(cx - dx1 + dx2, cy - dy1 + dy2)
          path.close()
          bucketHasGeometry = true
        }
      }

      if (bucketHasGeometry) {
        paint.color = palette[c]
        paint.alpha = alphaInt
        canvas.drawPath(path, paint)
      }
    }

    if (!anyStillInPlay && k >= EARLY_EXIT_MIN_TICKS) {
      post { stopAndDetach() }
    }
  }
}
