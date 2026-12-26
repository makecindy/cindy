package app.cindy.appicon

import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertNull
import org.junit.Assert.assertTrue
import org.junit.Test

class LauncherIconsTest {
  private fun icons(vararg enabled: String) = LauncherIcons(
    listOf("AppIcon", "AppIcon-mark", "AppIcon-cat").map {
      LauncherIcon("app.test.${it.replace('-', '_')}", it, it in enabled)
    },
  )

  @Test
  fun readsStateFromTheCompiledAliases() {
    assertTrue(icons("AppIcon").supported)
    assertEquals(listOf("AppIcon-cat", "AppIcon-mark"), icons("AppIcon").available)
    assertNull(icons("AppIcon").current)
    assertEquals("AppIcon-cat", icons("AppIcon-cat").current)
  }

  @Test
  fun buildsWithoutAChoiceAreUnsupported() {
    assertFalse(LauncherIcons(emptyList()).supported)
    assertFalse(LauncherIcons(listOf(LauncherIcon("app.test.AppIcon", "AppIcon", true))).supported)
    assertNull(LauncherIcons(emptyList()).repair())
  }

  @Test
  fun acceptsOnlyTheDefaultAndCompiledAlternates() {
    val icons = icons("AppIcon")
    assertTrue(icons.includes(null))
    assertTrue(icons.includes("AppIcon-mark"))
    for (name in listOf("", "AppIcon", "AppIcon-retired", "app.test.AppIcon_mark")) {
      assertFalse(icons.includes(name))
    }
  }

  @Test
  fun selectingTheCurrentIconChangesNothing() {
    assertNull(icons("AppIcon").switchTo(null))
    assertNull(icons("AppIcon-cat").switchTo("AppIcon-cat"))
  }

  @Test
  fun enablesTheNewIconBeforeDisablingTheOldOne() {
    for ((from, to) in listOf("AppIcon" to "AppIcon-cat", "AppIcon-cat" to "AppIcon-mark", "AppIcon-cat" to null)) {
      val enabled = mutableSetOf("app.test.${from.replace('-', '_')}")
      val target = "app.test.${(to ?: "AppIcon").replace('-', '_')}"
      icons(from).switchTo(to)!!.apply { component, enable ->
        if (enable) enabled += component else enabled -= component
        assertTrue(target in enabled)
      }
      assertEquals(setOf(target), enabled)
    }
  }

  @Test
  fun aFailedEnableLeavesTheOldIconAlone() {
    val calls = mutableListOf<String>()
    val result = runCatching {
      icons("AppIcon").switchTo("AppIcon-cat")!!.apply { component, _ ->
        calls += component
        throw SecurityException("denied")
      }
    }
    assertTrue(result.isFailure)
    assertEquals(listOf("app.test.AppIcon_cat"), calls)
  }

  @Test
  fun repairsAnInterruptedSwitchAndAnUpdateThatRemovedTheCurrentIcon() {
    assertNull(icons("AppIcon-cat").repair())
    assertEquals(
      LauncherIconSwitch("app.test.AppIcon_cat", listOf("app.test.AppIcon")),
      icons("AppIcon", "AppIcon-cat").repair(),
    )
    assertEquals(LauncherIconSwitch("app.test.AppIcon", emptyList()), icons().repair())
  }
}
