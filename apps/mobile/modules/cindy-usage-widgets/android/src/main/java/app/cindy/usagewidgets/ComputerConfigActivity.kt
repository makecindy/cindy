package app.cindy.usagewidgets

import android.app.Activity
import android.app.AlertDialog
import android.appwidget.AppWidgetManager
import android.content.Context
import android.content.Intent
import android.content.res.Configuration
import android.graphics.Bitmap
import android.content.res.ColorStateList
import android.graphics.Canvas
import android.graphics.Color
import android.graphics.drawable.GradientDrawable
import android.graphics.drawable.BitmapDrawable
import android.os.Bundle
import android.text.SpannableStringBuilder
import android.text.Spanned
import android.text.style.ForegroundColorSpan
import android.text.style.RelativeSizeSpan
import android.view.ContextThemeWrapper
import android.view.Gravity
import android.view.View
import android.widget.LinearLayout
import android.widget.Switch
import android.widget.ScrollView
import android.widget.TextView
import java.util.Locale

class ComputerConfigActivity : Activity() {
  private var appWidgetId = AppWidgetManager.INVALID_APPWIDGET_ID
  private val locale: Locale get() = Locale.getDefault()

  override fun onCreate(savedInstanceState: Bundle?) {
    super.onCreate(savedInstanceState)
    appWidgetId = intent?.getIntExtra(AppWidgetManager.EXTRA_APPWIDGET_ID, AppWidgetManager.INVALID_APPWIDGET_ID)
      ?: AppWidgetManager.INVALID_APPWIDGET_ID
    setResult(RESULT_CANCELED, Intent().putExtra(AppWidgetManager.EXTRA_APPWIDGET_ID, appWidgetId))
    if (appWidgetId == AppWidgetManager.INVALID_APPWIDGET_ID) return finish()

    val store = WidgetStore.load(this)
    val computers = store?.computers ?: emptyList()
    if (computers.isEmpty()) {
      return done(WidgetStore.AUTO)
    }
    if (kindOf(AppWidgetManager.getInstance(this), appWidgetId) == WidgetKind.Quota) {
      QuotaSettings(this, computers, automaticLabel(store)).show()
      return
    }
    val ids = listOf(WidgetStore.AUTO) + computers.map { it.id }
    val names = listOf(automaticLabel(store)) + computers.map { it.name }
    val current = ids.indexOf(WidgetStore.computerOf(this, appWidgetId)).coerceAtLeast(0)
    AlertDialog.Builder(this, dialogTheme())
      .setTitle(text("sourceTitle"))
      .setSingleChoiceItems(names.toTypedArray(), current) { dialog, which ->
        dialog.dismiss()
        done(ids[which])
      }
      .setOnCancelListener { finish() }
      .show()
  }

  private fun done(computer: String, pinned: List<String>? = null, hidden: List<String>? = null, allSubscriptions: Boolean? = null) {
    WidgetStore.setComputer(this, appWidgetId, computer)
    if (pinned != null && hidden != null) WidgetStore.setAccounts(this, appWidgetId, pinned, hidden)
    if (allSubscriptions != null) WidgetStore.setAllSubscriptions(this, appWidgetId, allSubscriptions)
    UsageWidgetProviderBase.updateAsync(this, intArrayOf(appWidgetId), kindOf(AppWidgetManager.getInstance(this), appWidgetId))
    setResult(RESULT_OK, Intent().putExtra(AppWidgetManager.EXTRA_APPWIDGET_ID, appWidgetId))
    finish()
  }

  private fun automaticLabel(store: WidgetStore?): CharSequence {
    val title = listOfNotNull(text("sourceAuto"), store?.automaticName).joinToString(" · ")
    val hint = store?.automaticStandsInFor?.let { text("sourceAway").replace("{{name}}", it) } ?: text("sourceAutoHint")
    return SpannableStringBuilder(title).append("\n").apply {
      val start = length
      append(hint)
      setSpan(RelativeSizeSpan(0.8f), start, length, Spanned.SPAN_EXCLUSIVE_EXCLUSIVE)
      setSpan(ForegroundColorSpan(WidgetPalette(night).ink3), start, length, Spanned.SPAN_EXCLUSIVE_EXCLUSIVE)
    }
  }

  private fun text(key: String) = WidgetText.text(this, key, locale)

  private val night: Boolean
    get() = (resources.configuration.uiMode and Configuration.UI_MODE_NIGHT_MASK) == Configuration.UI_MODE_NIGHT_YES

  private fun dialogTheme() =
    if (night) android.R.style.Theme_DeviceDefault_Dialog_Alert else android.R.style.Theme_DeviceDefault_Light_Dialog_Alert

  private fun kindOf(manager: AppWidgetManager, id: Int): WidgetKind =
    if (manager.getAppWidgetInfo(id)?.provider?.className == UsageWidgetProvider::class.java.name) WidgetKind.Usage else WidgetKind.Quota

  private inner class QuotaSettings(
    context: Context,
    private val computers: List<WidgetStore.Computer>,
    private val automaticLabel: CharSequence,
  ) {
    private val ui = ContextThemeWrapper(context, dialogTheme())
    private var computer = WidgetStore.computerOf(context, appWidgetId)
      .takeIf { id -> id == WidgetStore.AUTO || computers.any { it.id == id } } ?: WidgetStore.AUTO
    private val pinned = WidgetStore.pinnedOf(context, appWidgetId).toMutableList()
    private val hidden = WidgetStore.hiddenOf(context, appWidgetId).toMutableList()
    private var allSubscriptions = WidgetStore.allSubscriptionsOf(context, appWidgetId)
    private val accountsBox = LinearLayout(ui).apply { orientation = LinearLayout.VERTICAL }

    private val pal = WidgetPalette(night)

    fun show() {
      val content = LinearLayout(ui).apply {
        orientation = LinearLayout.VERTICAL
        setPadding(dp(22), dp(22), dp(22), dp(6))
        addView(TextView(ui).apply {
          text = text("quotaName")
          textSize = 20f
          typeface = WidgetPainter.systemFace(Weight.Semibold)
          setTextColor(pal.ink)
        })
        addView(header(text("configComputer")))
        addView(computerChoice())
        addView(allSubscriptionsChoice())
        addView(accountsBox)
      }
      renderAccounts()
      val dialog = AlertDialog.Builder(ui)
        .setView(ScrollView(ui).apply { addView(content) })
        .setPositiveButton(text("configDone")) { _, _ -> done(computer, pinned.toList(), hidden.toList(), allSubscriptions) }
        .setNegativeButton(text("configCancel")) { _, _ -> finish() }
        .setOnCancelListener { finish() }
        .create()
      dialog.setOnShowListener {
        dialog.window?.setBackgroundDrawable(shape(pal.background, pal.line, 28, 1))
        for (which in listOf(AlertDialog.BUTTON_POSITIVE, AlertDialog.BUTTON_NEGATIVE)) {
          dialog.getButton(which)?.apply {
            isAllCaps = false
            setTextColor(if (which == AlertDialog.BUTTON_POSITIVE) pal.plenty else pal.ink2)
          }
        }
      }
      dialog.show()
    }

    private fun shape(fill: Int, stroke: Int, radius: Int, strokeDp: Int = 1) = GradientDrawable().apply {
      setColor(fill)
      cornerRadius = dp(radius).toFloat()
      if (strokeDp > 0) setStroke(dp(strokeDp), stroke)
    }

    private fun computerChoice(): View {
      val ids = listOf(WidgetStore.AUTO) + computers.map { it.id }
      val names = listOf(automaticLabel) + computers.map { it.name }
      val box = LinearLayout(ui).apply { orientation = LinearLayout.VERTICAL }
      fun render() {
        box.removeAllViews()
        ids.forEachIndexed { index, id ->
          val chosen = id == computer
          box.addView(LinearLayout(ui).apply {
            orientation = LinearLayout.HORIZONTAL
            gravity = Gravity.CENTER_VERTICAL
            minimumHeight = dp(46)
            setPadding(dp(14), 0, dp(14), 0)
            background = if (chosen) shape(withAlpha(pal.plenty, 0.10f), pal.plenty, 14, 2) else shape(pal.tile, pal.line, 14, 1)
            addView(TextView(ui).apply {
              text = names[index]
              textSize = 15f
              setPadding(0, dp(6), 0, dp(6))
              setTextColor(pal.ink)
            }, LinearLayout.LayoutParams(0, LinearLayout.LayoutParams.WRAP_CONTENT, 1f))
            if (chosen) addView(TextView(ui).apply {
              text = "✓"
              textSize = 16f
              typeface = WidgetPainter.systemFace(Weight.Semibold)
              setTextColor(pal.plenty)
            })
            setOnClickListener {
              if (computer != id) {
                computer = id
                render()
                renderAccounts()
              }
            }
          }, LinearLayout.LayoutParams(LinearLayout.LayoutParams.MATCH_PARENT, LinearLayout.LayoutParams.WRAP_CONTENT).apply { topMargin = dp(6) })
        }
      }
      render()
      return box
    }

    private fun allSubscriptionsChoice(): View {
      val toggle = Switch(ui).apply {
        isChecked = allSubscriptions
        contentDescription = text("configAllSubscriptions")
        thumbTintList = ColorStateList(
          arrayOf(intArrayOf(android.R.attr.state_checked), intArrayOf()), intArrayOf(pal.plenty, pal.ink3),
        )
        trackTintList = ColorStateList(
          arrayOf(intArrayOf(android.R.attr.state_checked), intArrayOf()), intArrayOf(withAlpha(pal.plenty, 0.35f), pal.ink4),
        )
        setOnCheckedChangeListener { _, checked -> allSubscriptions = checked }
      }
      return LinearLayout(ui).apply {
        orientation = LinearLayout.HORIZONTAL
        gravity = Gravity.CENTER_VERTICAL
        minimumHeight = dp(46)
        setPadding(dp(14), 0, dp(14), 0)
        background = shape(pal.tile, pal.line, 14, 1)
        addView(TextView(ui).apply {
          text = text("configAllSubscriptions")
          textSize = 15f
          setTextColor(pal.ink)
        }, LinearLayout.LayoutParams(0, LinearLayout.LayoutParams.WRAP_CONTENT, 1f))
        addView(toggle)
        layoutParams = LinearLayout.LayoutParams(LinearLayout.LayoutParams.MATCH_PARENT, LinearLayout.LayoutParams.WRAP_CONTENT).apply { topMargin = dp(14) }
      }
    }

    private fun snapshot(): WidgetSnapshot? = WidgetStore.loadState(ui, computer).snapshotOrNull

    private fun renderAccounts() {
      accountsBox.removeAllViews()
      val snapshot = snapshot()
      val sources = snapshot?.pickerSources() ?: emptyList()
      val accounts = snapshot?.sources ?: emptyList()
      accountsBox.addView(header(text("configPinned")))
      pinned.forEachIndexed { index, encoded ->
        val key = AccountKey.decode(encoded)
        val logo = AccountKey.matching(listOf(encoded), sources, accounts).firstOrNull()?.displayLogo
          ?: widgetDisplayLogo(key.id, key.name, key.logo)
        accountsBox.addView(row(logo, AccountKey.entry(encoded, sources, accounts)?.name ?: key.name) {
          addView(glyphButton("↑", text("configMoveUp"), index > 0) { move(index, -1) })
          addView(glyphButton("↓", text("configMoveDown"), index < pinned.size - 1) { move(index, 1) })
          addView(glyphButton("✕", text("configRemove"), true) {
            pinned.removeAt(index)
            renderAccounts()
          })
        })
      }
      val pinnedIds = AccountKey.matching(pinned, sources, accounts).map { it.id }.toSet()
      val addable = sources.filter { it.id !in pinnedIds }
      if (pinned.size < MAX_PINNED && addable.isNotEmpty()) {
        accountsBox.addView(TextView(ui).apply {
          text = "+  " + text("configAdd")
          setTextColor(pal.plenty)
          textSize = 14f
          typeface = WidgetPainter.systemFace(Weight.Medium)
          gravity = Gravity.CENTER
          background = shape(Color.TRANSPARENT, withAlpha(pal.plenty, 0.5f), 14, 1)
          setOnClickListener { pickPinned(addable, accounts) }
        }, LinearLayout.LayoutParams(LinearLayout.LayoutParams.MATCH_PARENT, dp(42)).apply { topMargin = dp(8) })
      }
      accountsBox.addView(hint(text("configPinnedHint")))

      accountsBox.addView(header(text("configHidden")))
      if (sources.isEmpty()) accountsBox.addView(hint(text("noSources")))
      val hiddenIds = AccountKey.hidden(hidden, sources, accounts)
      for (source in sources) {
        val switch = Switch(ui).apply {
          isChecked = source.id in hiddenIds
          thumbTintList = ColorStateList(
            arrayOf(intArrayOf(android.R.attr.state_checked), intArrayOf()), intArrayOf(pal.plenty, pal.ink3),
          )
          trackTintList = ColorStateList(
            arrayOf(intArrayOf(android.R.attr.state_checked), intArrayOf()), intArrayOf(withAlpha(pal.plenty, 0.35f), pal.ink4),
          )
          setOnCheckedChangeListener { _, checked ->
            AccountKey.unhide(hidden, source, sources, accounts)
            if (checked) hidden.add(AccountKey.of(source, accounts).encoded)
          }
        }
        accountsBox.addView(row(source.displayLogo, source.name, source.pickerSubtitle) { addView(switch) })
      }
    }

    private fun move(index: Int, by: Int) {
      val target = index + by
      if (target !in pinned.indices) return
      pinned.add(target, pinned.removeAt(index))
      renderAccounts()
    }

    private fun pickPinned(addable: List<WidgetSource>, accounts: List<WidgetSource>) {
      AlertDialog.Builder(ui)
        .setTitle(text("configPinned"))
        .setItems(addable.map { source -> listOfNotNull(source.name, source.pickerSubtitle).joinToString("\n") }.toTypedArray()) { _, which ->
          pinned.add(AccountKey.of(addable[which], accounts).encoded)
          renderAccounts()
        }
        .show()
    }

    private fun row(logo: String?, name: String, subtitle: String? = null, actions: LinearLayout.() -> Unit) = LinearLayout(ui).apply {
      orientation = LinearLayout.HORIZONTAL
      gravity = Gravity.CENTER_VERTICAL
      minimumHeight = dp(46)
      setPadding(dp(14), 0, dp(8), 0)
      background = shape(pal.tile, pal.line, 14, 1)
      addView(TextView(ui).apply {
        text = if (subtitle == null) name else SpannableStringBuilder(name).append("\n").apply {
          val start = length
          append(subtitle)
          setSpan(RelativeSizeSpan(0.8f), start, length, Spanned.SPAN_EXCLUSIVE_EXCLUSIVE)
          setSpan(ForegroundColorSpan(pal.ink3), start, length, Spanned.SPAN_EXCLUSIVE_EXCLUSIVE)
        }
        setPadding(0, dp(6), 0, dp(6))
        textSize = 15f
        setTextColor(pal.ink)
        setCompoundDrawablesRelativeWithIntrinsicBounds(logo(logo, name.take(1).uppercase()), null, null, null)
        compoundDrawablePadding = dp(10)
      }, LinearLayout.LayoutParams(0, LinearLayout.LayoutParams.WRAP_CONTENT, 1f))
      actions()
      layoutParams = LinearLayout.LayoutParams(LinearLayout.LayoutParams.MATCH_PARENT, LinearLayout.LayoutParams.WRAP_CONTENT).apply { topMargin = dp(6) }
    }

    private fun glyphButton(glyph: String, label: String, enabled: Boolean, onClick: () -> Unit) = TextView(ui).apply {
      text = glyph
      contentDescription = label
      textSize = 16f
      gravity = Gravity.CENTER
      setTextColor(pal.ink2)
      alpha = if (enabled) 1f else 0.25f
      isEnabled = enabled
      setOnClickListener { onClick() }
      layoutParams = LinearLayout.LayoutParams(dp(38), dp(38))
    }

    private fun header(label: String) = TextView(ui).apply {
      text = label
      textSize = 12f
      typeface = WidgetPainter.systemFace(Weight.Medium)
      letterSpacing = 0.04f
      setTextColor(pal.ink3)
      setPadding(dp(2), dp(20), 0, dp(0))
    }

    private fun hint(label: String) = TextView(ui).apply {
      text = label
      textSize = 12f
      setTextColor(pal.ink3)
      setPadding(dp(2), dp(8), 0, dp(0))
    }

    private fun logo(logo: String?, monogram: String): BitmapDrawable {
      val density = ui.resources.displayMetrics.density
      val size = 20f
      val bitmap = Bitmap.createBitmap((size * density).toInt(), (size * density).toInt(), Bitmap.Config.ARGB_8888)
      val canvas = Canvas(bitmap).apply { scale(density, density) }
      WidgetPainter(ui, canvas, pal).logo(logo, monogram, 0f, 0f, size, pal.ink2)
      return BitmapDrawable(ui.resources, bitmap)
    }

    private fun dp(value: Int) = (value * ui.resources.displayMetrics.density).toInt()
  }

  companion object {
    private const val MAX_PINNED = 7
  }
}
