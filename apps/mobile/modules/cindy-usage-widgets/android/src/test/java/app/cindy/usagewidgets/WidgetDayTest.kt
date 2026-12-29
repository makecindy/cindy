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
  fun keepsSameProviderAccountsGroupedWhenAccountsArePinnedOrHidden() {
    fun source(id: String, name: String, logo: String, extra: String = "") =
      """{"id":"$id","kind":"subscription","name":"$name","logo":"$logo"$extra}"""
    val flat = listOf(
      source("a", "alice", "codex"), source("b", "bob", "codex"), source("k", "kim", "claude"), source("g", "Grok", "grok"),
    )
    val team = source("p:codex", "ChatGPT", "codex",
      ""","fill":0,"cycleFill":0.7,"accountCount":2,"children":[${source("p:codex/a:a", "alice", "codex", ",\"sourceId\":\"a\"")},${source("p:codex/a:b", "bob", "codex", ",\"sourceId\":\"b\"")}]""")
    val overview = listOf(team, source("a:k", "Claude", "claude", ""","sourceId":"k""""), source("a:g", "Grok", "grok", ""","sourceId":"g""""))
    val routing = """{"defaultScope":"merged","scopes":[{"id":"merged","sources":[${overview.joinToString(",")}]}]}"""
    val state = WidgetState.parse(JSONObject("""{"kind":"snapshot","receivedAtMs":1,
      "snapshot":{"usage":{},"sources":[${flat.joinToString(",")}],"routing":$routing}}"""))
    fun key(id: String, logo: String, name: String) = AccountKey(id, logo, name).encoded
    fun shown(pinned: List<String> = emptyList(), hidden: List<String> = emptyList()) =
      (state.arranged(pinned, hidden)?.first ?: state).snapshotOrNull!!.sources.map { it.id }

    val group = state.arranged(emptyList(), emptyList())!!.first.snapshotOrNull!!.sources.first()
    assertEquals("×2", group.countLabel)
    assertEquals(0.7, group.cycleFill!!, 0.001)
    assertEquals("alice · bob", group.pickerSubtitle)
    assertEquals(listOf("p:codex", "a:k", "a:g"), state.snapshotOrNull!!.pickerSources().map { it.id })
    assertEquals(listOf("p:codex", "a:k", "a:g"), shown())
    assertEquals(listOf("a:g", "p:codex", "a:k"), shown(pinned = listOf(key("a:g", "grok", "Grok"))))
    assertEquals(1, state.arranged(listOf(key("a:g", "grok", "Grok")), emptyList())!!.second)
    assertEquals(listOf("a:k", "a:g"), shown(hidden = listOf(key("p:codex", "codex", "ChatGPT"))))

    assertEquals(listOf("a:k", "p:codex", "a:g"), shown(pinned = listOf(key("k", "claude", "kim"))))
    assertEquals(listOf("p:codex", "a:k", "a:g"), shown(pinned = listOf(key("b", "codex", "bob"), key("a", "codex", "alice"))))
    assertEquals(1, state.arranged(listOf(key("b", "codex", "bob"), key("a", "codex", "alice")), emptyList())!!.second)
    assertEquals(listOf("p:codex", "a:k", "a:g"), shown(hidden = listOf(key("b", "codex", "bob"))))
    assertEquals(listOf("a:k", "a:g"), shown(hidden = listOf(key("a", "codex", "alice"), key("b", "codex", "bob"))))
    assertEquals(listOf("p:codex", "a:k", "a:g"), shown(pinned = listOf(key("gone", "codex", "old"))))
    val picker = state.snapshotOrNull!!.pickerSources()
    val accounts = state.snapshotOrNull!!.sources
    assertEquals(true, AccountKey.covers(key("b", "codex", "bob"), group, picker, accounts))
    assertEquals(false, AccountKey.covers(key("k", "claude", "kim"), group, picker, accounts))

    val legacy = WidgetState.parse(JSONObject("""{"kind":"snapshot","receivedAtMs":1,
      "snapshot":{"usage":{},"sources":[${flat.joinToString(",")}]}}"""))
    assertEquals(listOf("k", "a", "b", "g"),
      legacy.arranged(listOf(key("k", "claude", "kim")), emptyList())!!.first.snapshotOrNull!!.sources.map { it.id })
    assertNull(legacy.arranged(emptyList(), emptyList()))
  }

  @Test
  fun resolvesLegacyAccountKeysThroughNestedGroupsSameNameMembersAndTreelessSnapshots() {
    fun source(id: String, name: String, logo: String, extra: String = "") =
      """{"id":"$id","kind":"subscription","name":"$name","logo":"$logo"$extra}"""
    fun member(id: String, name: String, logo: String) = source("m:$id", name, logo, ""","sourceId":"$id"""")
    fun key(id: String, logo: String, name: String) = AccountKey(id, logo, name).encoded
    fun state(flat: List<String>, overview: List<String>) = WidgetState.parse(JSONObject("""{"kind":"snapshot","receivedAtMs":1,
      "snapshot":{"usage":{},"sources":[${flat.joinToString(",")}],
      "routing":{"defaultScope":"s","scopes":[{"id":"s","sources":[${overview.joinToString(",")}]}]}}}"""))
    fun WidgetState.shown(pinned: List<String> = emptyList(), hidden: List<String> = emptyList()) =
      (arranged(pinned, hidden)?.first ?: this).snapshotOrNull!!.sources.map { it.id }
    val flat = listOf(source("a", "alice", "codex"), source("b", "bob", "codex"), source("g", "Grok", "grok"))

    val provider = source("p:codex", "ChatGPT", "codex",
      ""","children":[${member("a", "alice", "codex")},${member("b", "bob", "codex")}]""")
    val nested = state(flat, listOf(member("g", "Grok", "grok"), source("r:smart", "Smart", "route", ""","children":[$provider]""")))
    assertEquals(listOf("r:smart", "m:g"), nested.shown(pinned = listOf(key("b", "codex", "bob"))))
    assertEquals(listOf("m:g", "r:smart"), nested.shown(hidden = listOf(key("a", "codex", "alice"))))
    assertEquals(listOf("m:g"), nested.shown(hidden = listOf(key("a", "codex", "alice"), key("b", "codex", "bob"))))

    fun branch(model: String) = source("r:daily/$model", "OpenAI", "codex", ""","children":[${source("r:daily/$model/a", "alice", "codex", ""","sourceId":"a"""")}]""")
    val repeated = state(flat, listOf(source("r:daily", "Daily", "route", ""","children":[${branch("spark")},${branch("astra")}]"""), member("g", "Grok", "grok")))
    assertEquals(listOf("m:g"), repeated.shown(hidden = listOf(key("a", "codex", "alice"))))

    fun route(id: String) = source("r:$id", id, "route", ""","children":[${source("r:$id/a", "alice", "codex", ""","sourceId":"a"""")}]""")
    val twoRoutes = state(flat, listOf(route("one"), route("two"), member("g", "Grok", "grok")))
    val routes = twoRoutes.snapshotOrNull!!.pickerSources()
    val keys = mutableListOf(key("a", "codex", "alice"))
    assertEquals(listOf("m:g"), twoRoutes.shown(hidden = keys))
    AccountKey.unhide(keys, routes[1], routes, twoRoutes.snapshotOrNull!!.sources)
    assertEquals(listOf("r:two", "m:g"), twoRoutes.shown(hidden = keys))

    val sameName = state(
      listOf(source("c", "ChatGPT", "codex"), source("b", "bob", "codex"), source("g", "Grok", "grok")),
      listOf(source("p:codex", "ChatGPT", "codex", ""","children":[${member("c", "ChatGPT", "codex")},${member("b", "bob", "codex")}]"""),
        member("g", "Grok", "grok")),
    )
    assertEquals(listOf("p:codex", "m:g"), sameName.shown(hidden = listOf(key("c", "codex", "ChatGPT"))))
    assertEquals(listOf("m:g"), sameName.shown(hidden = listOf(key("c", "codex", "ChatGPT"), key("b", "codex", "bob"))))
    assertEquals(listOf("m:g"), sameName.shown(hidden = listOf(key("p:codex", "codex", "ChatGPT"))))
    assertEquals(listOf("p:codex", "m:g"), sameName.shown(hidden = listOf(key("removed", "codex", "ChatGPT"))))

    val singles = state(flat, listOf(member("a", "ChatGPT", "codex"), member("g", "Grok", "grok")))
    val singleRows = singles.snapshotOrNull!!.pickerSources()
    val saved = AccountKey.of(singleRows[0], singles.snapshotOrNull!!.sources).encoded
    assertEquals(key("a", "codex", "alice"), saved)
    assertEquals("ChatGPT", AccountKey.entry(saved, singleRows, singles.snapshotOrNull!!.sources)?.name)
    assertEquals(listOf("m:g"), singles.shown(hidden = listOf(saved)))
    assertEquals("p:codex", AccountKey.of(nested.snapshotOrNull!!.pickerSources()[1].children[0], nested.snapshotOrNull!!.sources).id)

    val moved = state(listOf(source("new-a", "alice", "codex"), source("g", "Grok", "grok", ""","detail":{"plan":"Pro"}""")),
      listOf(member("new-a", "ChatGPT", "codex"), member("g", "Grok", "grok")))
    assertEquals(listOf("g"), moved.shown(hidden = listOf(key("old-a", "codex", "alice"))))
    val lone = moved.arranged(emptyList(), listOf(key("new-a", "codex", "alice")))!!.first.snapshotOrNull!!.sources.single()
    assertEquals("Pro", lone.detail?.plan)

    val reused = state(listOf(source("openai", "bob", "codex"), source("g", "Grok", "grok")),
      listOf(member("openai", "bob", "codex"), member("g", "Grok", "grok")))
    assertEquals(listOf("m:openai", "m:g"), reused.shown(hidden = listOf(key("openai", "codex", "alice"))))
    assertEquals(listOf("m:g", "m:openai"), reused.shown(pinned = listOf(key("g", "grok", "Grok"), key("openai", "codex", "alice"))))
    assertEquals(listOf("m:g"), reused.shown(hidden = listOf(key("openai", "codex", "bob"))))
    val renamedShare = state(listOf(source("share:one", "New note", "claude"), source("g", "Grok", "grok")),
      listOf(member("share:one", "New note", "claude"), member("g", "Grok", "grok")))
    assertEquals(listOf("m:g"), renamedShare.shown(hidden = listOf(key("share:one", "claude", "Old note"))))
    val renamedRoute = state(flat, listOf(source("r:daily", "Renamed", "route", ""","children":[${member("a", "alice", "codex")}]"""), member("g", "Grok", "grok")))
    assertEquals(listOf("m:g"), renamedRoute.shown(hidden = listOf(key("r:daily", "route", "Daily"))))

    val lent = state(listOf(source("k", "Claude", "claude"), source("gem", "Gemini", "gemini")), listOf(
      source("p:claude", "Anthropic", "claude", ""","children":[${member("k", "Claude", "claude")},${source("p:claude/gem", "Gemini", "gemini", ""","sourceId":"gem"""")}]"""),
      member("gem", "Gemini", "gemini")))
    assertEquals(listOf("m:gem", "p:claude"), lent.shown(pinned = listOf(key("gem", "gemini", "Gemini"))))
    assertEquals(listOf("p:claude"), lent.shown(hidden = listOf(key("gem", "gemini", "Gemini"))))
    val routeOnly = state(listOf(source("k", "Claude", "claude"), source("gem", "Gemini", "gemini")), listOf(
      source("r:daily", "Daily", "route", ""","children":[${source("r:daily/c:0", "Sonnet", "claude", ""","sourceId":"k"""")}]"""),
      source("p:claude", "Anthropic", "claude", ""","children":[${member("k", "Claude", "claude")},${source("p:claude/gem", "Gemini", "gemini", ""","sourceId":"gem"""")}]"""),
    ))
    val routePicker = routeOnly.snapshotOrNull!!.pickerSources()
    val routeAccounts = routeOnly.snapshotOrNull!!.sources
    assertEquals("route", AccountKey.matched(key("r:daily", "route", "Daily"), routePicker, routeAccounts)?.displayLogo)
    assertEquals("claude", AccountKey.matched(key("k", "claude", "Claude"), routePicker, routeAccounts)?.displayLogo)
    assertEquals("gemini", AccountKey.matched(key("gem", "gemini", "Gemini"), routePicker, routeAccounts)?.displayLogo)
    val relabeled = state(listOf(source("bob", "bob", "codex"), source("g", "Grok", "grok")),
      listOf(source("a:bob", "ChatGPT", "codex", ""","sourceId":"bob""""), member("g", "Grok", "grok")))
    assertEquals(listOf("a:bob", "m:g"), relabeled.shown(hidden = listOf(key("gone", "codex", "ChatGPT"))))

    val treeless = state(flat, listOf(source("p:codex", "ChatGPT", "codex", ""","accountCount":2"""), member("g", "Grok", "grok")))
    assertEquals(listOf("a", "b", "g"), treeless.snapshotOrNull!!.pickerSources().map { it.id })
    assertEquals(listOf("p:codex", "m:g"), treeless.shown())
    assertEquals(listOf("g"), treeless.shown(hidden = listOf(key("a", "codex", "alice"), key("b", "codex", "bob"))))
    assertEquals(listOf("b", "a", "g"), treeless.shown(pinned = listOf(key("b", "codex", "bob"))))
  }

  @Test
  fun readsAcpValueAndCoverageFromCurrentAndLegacySnapshots() {
    fun checkDay(
      quote: Double?, missing: Boolean?, expectedTotal: Double, expectedMissing: Boolean,
      paid: Double = 0.0, actual: Double? = null, tokens: String = "[0,0,0,0,11635]",
    ) {
      val totalPaid = paid + (actual ?: 0.0)
      val day = JSONObject("""{"money":[0,0,$paid],"paid":$totalPaid,"tokens":$tokens}""")
      if (quote != null) day.put("acpEstimate", quote)
      if (actual != null) day.put("acpPaid", actual)
      if (missing != null) day.put("acpMissingPrice", missing)
      val state = JSONObject("""{"kind":"snapshot","receivedAtMs":1,"snapshot":{"usage":{"daily":[$day]}}}""")
      val decoded = (WidgetState.parse(state) as WidgetState.Snapshot).snapshot.usage.daily.single()
      assertEquals(expectedTotal, decoded.total, 1e-12)
      assertEquals(expectedMissing, decoded.hasMissingEstimate)
      assertEquals(totalPaid, decoded.paid, 0.0)
      assertEquals(11635.0, decoded.totalTokens, 0.0)
    }

    checkDay(0.013841, null, 0.013841, false)
    checkDay(0.013841, true, 2.013841, true, paid = 2.0)
    checkDay(0.0, null, 0.0, false)
    checkDay(0.0, true, 0.0, true)
    checkDay(null, true, 0.0, true)
    checkDay(null, null, 0.0, true)
    checkDay(null, null, 2.0, false, paid = 2.0, tokens = "[11635,0,0]")
    checkDay(null, false, 0.25, false, actual = 0.25)
    checkDay(null, true, 0.25, true, actual = 0.25)
    checkDay(null, false, 0.0, false, actual = 0.0)
  }
}
