package app.cindy.composer

import android.view.View
import android.view.inputmethod.InputMethodManager
import android.webkit.WebView
import expo.modules.kotlin.functions.Queues
import expo.modules.kotlin.modules.Module
import expo.modules.kotlin.modules.ModuleDefinition

class CindyComposerModule : Module() {
  override fun definition() = ModuleDefinition {
    Name("CindyComposer")

    AsyncFunction("showKeyboard") { container: View ->
      val editor = container.findFocus() as? WebView ?: return@AsyncFunction false
      if (!editor.isAttachedToWindow || !editor.isShown || !editor.hasWindowFocus()) return@AsyncFunction false
      val ime = editor.context.getSystemService(InputMethodManager::class.java)
      ime.isActive(editor) && ime.isAcceptingText && ime.showSoftInput(editor, 0)
    }.runOnQueue(Queues.MAIN)
  }
}
