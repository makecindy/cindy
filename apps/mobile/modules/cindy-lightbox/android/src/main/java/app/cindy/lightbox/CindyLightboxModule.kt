package app.cindy.lightbox

import android.content.Context
import android.graphics.Bitmap
import android.graphics.BitmapFactory
import android.graphics.BitmapRegionDecoder
import android.graphics.Canvas
import android.graphics.Paint
import android.graphics.Rect
import android.graphics.RectF
import android.media.ExifInterface
import android.net.Uri
import android.os.Handler
import android.os.Looper
import android.view.ViewTreeObserver
import expo.modules.kotlin.AppContext
import expo.modules.kotlin.modules.Module
import expo.modules.kotlin.modules.ModuleDefinition
import expo.modules.kotlin.views.ExpoView
import java.util.concurrent.Executors
import kotlin.math.min

class CindyLightboxModule : Module() {
  override fun definition() = ModuleDefinition {
    Name("CindyLightbox")
    Constant("regionAvailable") { true }
    View(LightboxRegionView::class) {
      Prop("fileUri") { view: LightboxRegionView, uri: String? -> view.fileUri = uri }
    }
  }
}

private data class Detail(
  val region: LightboxRegion,
  val sourceWidth: Int,
  val sourceHeight: Int,
  val bitmap: Bitmap
)

private val worker = Executors.newSingleThreadExecutor()
private val main = Handler(Looper.getMainLooper())

private class Source(val path: String) {
  private var decoder: BitmapRegionDecoder? = null

  fun close() {
    worker.execute {
      decoder?.recycle()
      decoder = null
    }
  }

  @Suppress("DEPRECATION")
  fun read(viewport: LightboxViewport, previous: Detail?): Detail? {
    val reader = decoder ?: run {
      val orientation = ExifInterface(path).getAttributeInt(ExifInterface.TAG_ORIENTATION, 1)
      if (orientation > ExifInterface.ORIENTATION_NORMAL) return null
      BitmapRegionDecoder.newInstance(path, false).also { decoder = it }
    }
    val region = viewport.region(reader.width, reader.height, previous?.region) ?: return previous
    if (region == previous?.region) return previous
    val bounds = Rect(region.left, region.top, region.right, region.bottom)
    val options = BitmapFactory.Options().apply { inSampleSize = region.sample }
    val bitmap = reader.decodeRegion(bounds, options) ?: return null
    return Detail(region, reader.width, reader.height, bitmap)
  }
}

class LightboxRegionView(context: Context, appContext: AppContext) :
  ExpoView(context, appContext), ViewTreeObserver.OnPreDrawListener {
  private val paint = Paint(Paint.FILTER_BITMAP_FLAG)
  private var source: Source? = null
  private var viewport: LightboxViewport? = null
  private var detail: Detail? = null
  private var reading = false
  var fileUri: String? = null
    set(value) {
      if (value == field) return
      field = value
      reset(isAttachedToWindow)
    }

  init {
    setWillNotDraw(false)
  }

  override fun onAttachedToWindow() {
    super.onAttachedToWindow()
    reset(true)
    viewTreeObserver.addOnPreDrawListener(this)
  }

  override fun onDetachedFromWindow() {
    viewTreeObserver.removeOnPreDrawListener(this)
    reset(false)
    super.onDetachedFromWindow()
  }

  private fun reset(attached: Boolean) {
    main.removeCallbacks(load)
    source?.close()
    source = null
    viewport = null
    detail = null
    reading = false
    if (attached) {
      val uri = fileUri?.let(Uri::parse)
      if (uri?.scheme == "file") source = uri.path?.let(::Source)
      invalidate()
    }
  }

  override fun onPreDraw(): Boolean {
    if (source == null) return true
    val next = LightboxViewport(width, height, scaleX, translationX, translationY)
    if (next == viewport) return true
    if (next.zoom <= 1.01f && (viewport?.zoom ?: 1f) > 1.01f) reset(true)
    viewport = next
    main.removeCallbacks(load)
    if (next.zoom > 1.01f && !reading) {
      main.postDelayed(load, 64)
    }
    return true
  }

  private val load = Runnable { requestDetail() }

  private fun requestDetail() {
    val current = source ?: return
    val target = viewport ?: return
    val previous = detail
    reading = true
    worker.execute {
      val result = try {
        current.read(target, previous)
      } catch (_: Exception) {
        null
      } catch (_: OutOfMemoryError) {
        null
      }
      main.post {
        if (source !== current) return@post
        reading = false
        if (result == null) {
          reset(false)
          invalidate()
        } else if (viewport != target) {
          if (scaleX > 1.01f) main.postDelayed(load, 64)
        } else if (result !== previous) {
          detail = result
          invalidate()
        }
      }
    }
  }

  override fun onDraw(canvas: Canvas) {
    super.onDraw(canvas)
    val image = detail ?: return
    if (image.bitmap.width > canvas.maximumBitmapWidth || image.bitmap.height > canvas.maximumBitmapHeight) return
    val fit = min(width.toFloat() / image.sourceWidth, height.toFloat() / image.sourceHeight)
    val x = (width - image.sourceWidth * fit) / 2
    val y = (height - image.sourceHeight * fit) / 2
    val destination = with(image.region) {
      RectF(x + left * fit, y + top * fit, x + right * fit, y + bottom * fit)
    }
    canvas.drawBitmap(image.bitmap, null, destination, paint)
  }
}
