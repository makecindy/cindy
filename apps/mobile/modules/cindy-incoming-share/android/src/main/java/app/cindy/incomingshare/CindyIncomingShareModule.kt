package app.cindy.incomingshare

import android.net.Uri
import expo.modules.kotlin.functions.Coroutine
import expo.modules.kotlin.modules.Module
import expo.modules.kotlin.modules.ModuleDefinition
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.withContext

/**
 * Android counterpart of CindyIncomingShareModule.swift.
 * Exposes the exact same JS API so incomingShareNative.ts works identically on iOS and Android.
 */
class CindyIncomingShareModule : Module() {
  private fun slot(): IncomingShareSlot =
    IncomingShareSlot.forContext(requireNotNull(appContext.reactContext))

  override fun definition() = ModuleDefinition {
    Name("CindyIncomingShare")

    Function("readSnapshot") {
      slot().read(wait = false)
    }

    AsyncFunction("readSnapshotAsync") Coroutine { ->
      withContext(Dispatchers.IO) {
        slot().read(wait = true)
      }
    }

    Function("clearSnapshot") { expected: String ->
      slot().clear(expected, wait = false, retryTimeoutMs = 150L)
    }

    AsyncFunction("clearSnapshotAsync") Coroutine { expected: String ->
      withContext(Dispatchers.IO) {
        slot().clear(expected, wait = true)
      }
    }

    Function("discardSnapshot") { expected: String ->
      slot().discard(expected, wait = false, retryTimeoutMs = 150L)
    }

    AsyncFunction("completeDiscardSnapshotAsync") Coroutine { expected: String ->
      withContext(Dispatchers.IO) {
        slot().completeDiscard(expected, wait = true)
      }
    }

    Function("rejectUnreadableSnapshot") {
      slot().rejectUnreadable()
    }

    Function("getShareContainerUri") {
      Uri.fromFile(slot().containerDir).toString()
    }
  }
}
