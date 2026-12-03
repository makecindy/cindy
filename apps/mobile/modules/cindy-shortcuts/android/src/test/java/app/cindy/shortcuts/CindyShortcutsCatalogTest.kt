package app.cindy.shortcuts

import org.junit.Assert.assertEquals
import org.junit.Assert.assertNotNull
import org.junit.Assert.assertNull
import org.junit.Assert.assertTrue
import org.junit.Test

class CindyShortcutsCatalogTest {
  @Test
  fun parsesCatalogAndSelectsPrimaryComputerAndBuddies() {
    val json = """
      {
        "version": 1,
        "updatedAtMs": 1700000000000,
        "accountId": "user-1",
        "defaultDeviceId": "mac-2",
        "computers": [
          { "id": "mac-1", "name": "MacBook Air", "online": true, "platform": "darwin" },
          { "id": "mac-2", "name": "Mac Studio", "online": true, "platform": "darwin" },
          { "id": "win-1", "name": "Gaming PC", "online": false, "platform": "win32" }
        ],
        "companions": [
          { "id": "a-ops", "botId": "bot-ops", "name": "Ops", "deviceId": "mac-1", "hostName": "MacBook Air", "hostOnline": true, "isDefault": false },
          { "id": "a-cindy", "botId": "bot-cindy", "name": "Cindy", "deviceId": "mac-2", "hostName": "Mac Studio", "hostOnline": true, "isDefault": true }
        ],
        "taskStatus": {
          "waitingCount": 2,
          "unreadCount": 1,
          "runningCount": 3,
          "topTaskTitle": "Fix build",
          "topTaskDeviceName": "Mac Studio",
          "topTaskLink": "cindycn://sessions/s-1?deviceId=mac-2"
        }
      }
    """.trimIndent()

    val parsed = CindyShortcutsCatalog.parse(json)
    assertNotNull(parsed)
    assertEquals("user-1", parsed!!.accountId)
    assertEquals("mac-2", CindyShortcutsCatalog.primaryOnlineComputer(parsed)?.id)
    assertEquals("Cindy", CindyShortcutsCatalog.defaultCompanion(parsed)?.name)
    assertEquals("Ops", CindyShortcutsCatalog.secondaryCompanion(parsed)?.name)
    assertEquals(2, parsed.taskStatus?.waitingCount)
    assertEquals(1, parsed.taskStatus?.unreadCount)
    assertEquals(3, parsed.taskStatus?.runningCount)
  }

  @Test
  fun buildsValidatedShortcutDeepLinksAndRejectsUnknownActions() {
    val voice = CindyShortcutsCatalog.buildDeepLinkString(
      scheme = "cindycn",
      action = CindyShortcutsCatalog.ACTION_VOICE_NEW_TASK,
      deviceId = "mac-1",
      deviceName = "Mac Studio",
      draft = "Check PR #42 & tests",
      nonce = "n-1",
    )
    assertEquals(
      "cindycn://shortcut/voice_new_task?deviceId=mac-1&deviceName=Mac%20Studio&draft=Check%20PR%20%2342%20%26%20tests&nonce=n-1",
      voice,
    )

    val callDefault = CindyShortcutsCatalog.buildDeepLinkString(
      scheme = "CINDY",
      action = CindyShortcutsCatalog.ACTION_VOICE_CALL,
      companionId = "default",
      nonce = "n-2",
    )
    assertEquals("cindy://shortcut/voice_call?nonce=n-2", callDefault)

    val openBadDest = CindyShortcutsCatalog.buildDeepLinkString(
      scheme = "javascript://evil",
      action = CindyShortcutsCatalog.ACTION_OPEN_DESTINATION,
      destination = "../../secret",
      nonce = "n-3",
    )
    assertEquals("cindy://shortcut/open?destination=pending-tasks&nonce=n-3", openBadDest)

    val unknown = CindyShortcutsCatalog.buildDeepLinkString(
      scheme = "cindy",
      action = "app.cindy.action.SEND_TASK_SILENT",
      nonce = "n-4",
    )
    assertNull(unknown)
  }

  @Test
  fun boundsOversizedDraftsAndIgnoresMalformedJson() {
    assertNull(CindyShortcutsCatalog.parse("{not-json"))
    val hugeDraft = "a".repeat(6000)
    val link = CindyShortcutsCatalog.buildDeepLinkString(
      scheme = "cindy",
      action = CindyShortcutsCatalog.ACTION_NEW_TASK,
      draft = hugeDraft,
      nonce = "n-5",
    )
    assertNotNull(link)
    assertTrue(link!!.length < 4100)
  }
}
