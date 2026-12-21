package app.cindy.usagewidgets

import org.json.JSONObject
import org.junit.Assert.assertEquals
import org.junit.Assert.assertNotNull
import org.junit.Assert.assertNull
import org.junit.Test

class WidgetDayTest {
  @Test
  fun resolvesGoogleLogoForAntigravityPluginSourcesIncludingPooledAndExtractedAccounts() {
    assertNotNull(WidgetLogos.paths["google"])
    assertEquals("google", widgetDisplayLogo("acp-plugin:cindy-antigravity-acp:antigravity", "Google Gemini", null))
    assertEquals("google", widgetDisplayLogo("acp-plugin:_root__cindy-antigravity-acp:antigravity", "alice", null))
    assertEquals("google", widgetDisplayLogo("acp-plugin:_root__cindy-antigravity-acp:antigravity~ab12cd34", "Work", null))
    assertEquals("google", widgetDisplayLogo("acp-plugin:_root__cindy-antigravity-acp:antigravity:account:acc-2", "bob", null))
    assertEquals("google", widgetDisplayLogo("remote:mac-studio:acp-plugin:_root__cindy-antigravity-acp:antigravity:account:acc-2", "bob · Studio", null))
    assertEquals("google", widgetDisplayLogo("acp-plugin:legacy:cli", "Antigravity", null))
    assertEquals("google", widgetDisplayLogo("acp-plugin:legacy:cli:account:acc-2", "Google Gemini · Studio", null))
    assertEquals("google", widgetDisplayLogo("acp-plugin:legacy:cli", "alice", null, detailTitle = "Google Gemini"))
    assertNull(widgetDisplayLogo("acp-plugin:dsh:dsh", "DSH", null))
    assertEquals("claude", widgetDisplayLogo("anthropic", "Claude", "claude"))
  }

  @Test
  fun selectsTheMenuOverviewUnlessAccountsArePinnedOrHidden() {
    val flat = """[{"id":"a","kind":"subscription","name":"A"},{"id":"b","kind":"subscription","name":"B"}]"""
    val group = """{"id":"team","name":"Team","kind":"subscription","fill":0,"cycleFill":0.7,"accountCount":2}"""
    val routing = """{"defaultScope":"merged","scopes":[{"id":"merged","sources":[$group]}]}"""
    val state = WidgetState.parse(JSONObject("""{"kind":"snapshot","receivedAtMs":1,
      "snapshot":{"usage":{},"sources":$flat,"routing":$routing}}"""))
    fun shown(pinned: List<String> = emptyList(), hidden: List<String> = emptyList()) =
      (state.arranged(pinned, hidden)?.first ?: state).snapshotOrNull!!.sources
    assertEquals("×2", shown().single().countLabel)
    assertEquals(0.7, shown().single().cycleFill!!, 0.001)
    assertEquals(listOf("b", "a"), shown(pinned = listOf("b")).map { it.id })
    assertEquals("a", shown(hidden = listOf("b")).single().id)
  }

  @Test
  fun readsAcpValueAndCoverageFromCurrentAndLegacySnapshots() {
    fun checkDay(
      quote: Double?, missing: Boolean?, expectedTotal: Double, expectedMissing: Boolean,
      paid: Double = 0.0, tokens: String = "[0,0,0,0,11635]",
    ) {
      val day = JSONObject("""{"money":[0,0,$paid],"paid":$paid,"tokens":$tokens}""")
      if (quote != null) day.put("acpEstimate", quote)
      if (missing != null) day.put("acpMissingPrice", missing)
      val state = JSONObject("""{"kind":"snapshot","receivedAtMs":1,"snapshot":{"usage":{"daily":[$day]}}}""")
      val decoded = (WidgetState.parse(state) as WidgetState.Snapshot).snapshot.usage.daily.single()
      assertEquals(expectedTotal, decoded.total, 1e-12)
      assertEquals(expectedMissing, decoded.hasMissingEstimate)
      assertEquals(paid, decoded.paid, 0.0)
      assertEquals(11635.0, decoded.totalTokens, 0.0)
    }

    checkDay(0.013841, null, 0.013841, false)
    checkDay(0.013841, true, 2.013841, true, paid = 2.0)
    checkDay(0.0, null, 0.0, false)
    checkDay(0.0, true, 0.0, true)
    checkDay(null, true, 0.0, true)
    checkDay(null, null, 0.0, true)
    checkDay(null, null, 2.0, false, paid = 2.0, tokens = "[11635,0,0]")
  }
}
