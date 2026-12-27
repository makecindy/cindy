package app.cindy.agentnet

import java.util.concurrent.ExecutorService
import java.util.concurrent.RejectedExecutionException

internal fun submitWaitTask(
  executor: ExecutorService,
  isDestroyed: () -> Boolean,
  task: Runnable,
  onRejected: () -> Unit,
): Boolean {
  if (isDestroyed() || executor.isShutdown) {
    onRejected()
    return false
  }
  return try {
    executor.execute(task)
    true
  } catch (_: RejectedExecutionException) {
    onRejected()
    false
  }
}
