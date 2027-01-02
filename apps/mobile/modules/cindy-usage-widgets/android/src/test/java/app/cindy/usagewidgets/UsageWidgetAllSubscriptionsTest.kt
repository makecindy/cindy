package app.cindy.usagewidgets

import org.json.JSONArray
import org.json.JSONObject
import org.junit.Assert.assertEquals
import org.junit.Assert.assertNull
import org.junit.Assert.assertTrue
import org.junit.Test

class UsageWidgetAllSubscriptionsTest {
  private val plans = listOf(
    Triple("c1", "Plan 1", 11),
    Triple("c2", "Plan 2", 22),
    Triple("c3", "Plan 3", 33),
    Triple("c4", "Plan 4", 44),
    Triple("c5", "Plan 5", 55),
  )

  private fun source(id: String, name: String, logo: String, value: Int, extra: JSONObject.() -> Unit = {}) = JSONObject()
    .put("id", id).put("kind", "subscription").put("name", name).put("logo", logo).put("monogram", name.take(1))
    .put("value", value.toString()).put("unit", "%").put("level", "normal").put("fill", value / 100.0)
    .put("reserve", false).put("emphasized", false).put("when", "2h")
    .put("resetsAtMs", 1_800_000_000_000.0 + value * 3_600_000.0)
    .apply(extra)

  private fun member(group: String, id: String, name: String, logo: String, value: Int) = source(
    "$group/a:$id", name, logo, value,
  ) { put("sourceId", id) }

  private fun group(id: String, name: String, logo: String, value: Int, children: List<JSONObject>) = source(
    id, name, logo, value,
  ) {
    put("accountCount", children.size)
    put("children", JSONArray(children))
  }

  private fun accounts() = listOf(
    source("c1", "Plan 1", "claude", 11),
    source("c2", "Plan 2", "codex", 22),
    source("c3", "Plan 3", "claude", 33),
    source("c4", "Plan 4", "codex", 44),
    source("c5", "Plan 5", "grok", 55),
  )

  private fun state(overview: List<JSONObject>?): WidgetState {
    val snapshot = JSONObject()
      .put("version", 1).put("generatedAtMs", 1).put("locale", "en").put("moneySymbol", "$")
      .put("sources", JSONArray(accounts()))
      .put("usage", JSONObject().put("scope", "all").put("days", JSONArray()).put("daily", JSONArray()))
      .put("strings", JSONObject())
    if (overview != null) {
      snapshot.put(
        "routing",
        JSONObject().put("defaultScope", "routes").put(
          "scopes",
          JSONArray().put(
            JSONObject().put("id", "routes").put("label", "Routes").put("sources", JSONArray(overview)),
          ),
        ),
      )
    }
    return WidgetState.parse(JSONObject().put("kind", "snapshot").put("receivedAtMs", 1).put("deviceName", "Mac").put("snapshot", snapshot))
  }

  private fun key(index: Int): String {
    val parsed = state(null).snapshotOrNull!!
    return AccountKey(parsed.sources[index]).encoded
  }

  private fun shown(state: WidgetState): List<String> = state.snapshotOrNull!!.sources.map { it.id }

  private fun values(state: WidgetState): List<String> = state.snapshotOrNull!!.sources.map { it.value ?: "" }

  @Test
  fun keepsTheCombinedSummaryByDefaultAndListsEachSubscriptionInAllMode() {
    val aggregate = group("p:all", "Combined", "route", 33, accounts().mapIndexed { index, account ->
      member("p:all", account.getString("id"), account.getString("name"), account.getString("logo"), listOf(11, 22, 33, 44, 55)[index])
    })
    val routed = state(listOf(aggregate))

    val summary = routed.arranged(emptyList(), emptyList())!!
    assertEquals(listOf("p:all"), shown(summary.first))
    assertEquals(listOf("33"), values(summary.first))
    assertEquals(0, summary.second)
    assertEquals(listOf("p:all"), shown(routed.arranged(emptyList(), emptyList(), allSubscriptions = false)!!.first))

    val all = routed.arranged(emptyList(), emptyList(), allSubscriptions = true)!!
    assertEquals(listOf("c1", "c2", "c3", "c4", "c5"), shown(all.first))
    assertEquals(listOf("11", "22", "33", "44", "55"), values(all.first))
    assertEquals(0, all.second)
    val resets = all.first.snapshotOrNull!!.sources.map { it.resetsAtMs }
    assertEquals(listOf(11.0, 22.0, 33.0, 44.0, 55.0).map { 1_800_000_000_000.0 + it * 3_600_000.0 }, resets)
  }

  @Test
  fun keepsHiddenAndPinnedAccountsInAllMode() {
    val routed = state(listOf(group("p:all", "Combined", "route", 33, accounts().mapIndexed { index, account ->
      member("p:all", account.getString("id"), account.getString("name"), account.getString("logo"), listOf(11, 22, 33, 44, 55)[index])
    })))

    val hidden = routed.arranged(emptyList(), listOf(key(1)), allSubscriptions = true)!!
    assertEquals(listOf("c1", "c3", "c4", "c5"), shown(hidden.first))
    assertEquals(listOf("11", "33", "44", "55"), values(hidden.first))
    for (page in 0..3) {
      val rows = widgetQuotaRows(hidden.first.snapshotOrNull!!.sources, 0, 158f, WidgetFamily.Small, paged = true, page = page, scale = 1f).rows
      assertTrue(rows.none { it.id == "c2" || it.value == "22" })
    }

    val pinned = routed.arranged(listOf(key(3)), emptyList(), allSubscriptions = true)!!
    assertEquals(listOf("c4", "c1", "c2", "c3", "c5"), shown(pinned.first))
    assertEquals(1, pinned.second)
    val pinnedTwo = routed.arranged(listOf(key(1), key(3)), emptyList(), allSubscriptions = true)!!
    assertEquals(listOf("c2", "c4", "c1", "c3", "c5"), shown(pinnedTwo.first))
    assertEquals(2, pinnedTwo.second)
    val pinnedHidden = routed.arranged(listOf(key(3)), listOf(key(1)), allSubscriptions = true)!!
    assertEquals(listOf("c4", "c1", "c3", "c5"), shown(pinnedHidden.first))
    assertEquals(1, pinnedHidden.second)

    val codex = group("p:codex", "Codex", "codex", 40, listOf(
      member("p:codex", "c2", "Plan 2", "codex", 22),
      member("p:codex", "c4", "Plan 4", "codex", 44),
    ))
    val claude = group("p:claude", "Claude", "claude", 50, listOf(
      member("p:claude", "c1", "Plan 1", "claude", 11),
      member("p:claude", "c3", "Plan 3", "claude", 33),
      member("p:claude", "c5", "Plan 5", "grok", 55),
    ))
    val grouped = state(listOf(codex, claude))
    val codexKey = AccountKey(grouped.snapshotOrNull!!.groupedSources()!![0]).encoded
    val claudeKey = AccountKey(grouped.snapshotOrNull!!.groupedSources()!![1]).encoded
    assertEquals(listOf("c1", "c3", "c5"), shown(grouped.arranged(emptyList(), listOf(codexKey), allSubscriptions = true)!!.first))
    val claudeFirst = grouped.arranged(listOf(claudeKey), emptyList(), allSubscriptions = true)!!
    assertEquals(listOf("c1", "c3", "c5", "c2", "c4"), shown(claudeFirst.first))
    assertEquals(3, claudeFirst.second)
    val both = grouped.arranged(listOf(claudeKey), listOf(codexKey), allSubscriptions = true)!!
    assertEquals(listOf("c1", "c3", "c5"), shown(both.first))
    assertEquals(3, both.second)

    val aggregateKey = AccountKey(routed.snapshotOrNull!!.groupedSources()!![0]).encoded
    val hiddenAll = routed.arranged(emptyList(), listOf(aggregateKey), allSubscriptions = true)!!
    assertTrue(shown(hiddenAll.first).isEmpty())
    assertTrue(values(hiddenAll.first).isEmpty())
    assertEquals(0, hiddenAll.second)
    val hiddenAllPinned = routed.arranged(listOf(key(3)), listOf(aggregateKey), allSubscriptions = true)!!
    assertTrue(shown(hiddenAllPinned.first).isEmpty())
    assertEquals(0, hiddenAllPinned.second)
    val hiddenEach = routed.arranged(emptyList(), (0..4).map(::key), allSubscriptions = true)!!
    assertTrue(shown(hiddenEach.first).isEmpty())
  }

  @Test
  fun fallsBackWhenThereIsNoRoutingAndWithoutSubscriptions() {
    val legacy = state(null)
    assertNull(legacy.arranged(emptyList(), emptyList()))
    assertEquals(listOf("c1", "c2", "c3", "c4", "c5"), shown(legacy))
    val all = legacy.arranged(emptyList(), emptyList(), allSubscriptions = true)!!
    assertEquals(listOf("c1", "c2", "c3", "c4", "c5"), shown(all.first))
    assertEquals(listOf("11", "22", "33", "44", "55"), values(all.first))
    assertNull(WidgetState.Empty.arranged(emptyList(), emptyList(), allSubscriptions = true))

    val wallet = JSONObject().put("id", "wallet").put("kind", "balance").put("name", "Wallet")
      .put("value", "$5").put("fill", 0.0)
    val balancesOnly = WidgetState.parse(
      JSONObject().put("kind", "snapshot").put("receivedAtMs", 1).put("deviceName", "Mac").put(
        "snapshot",
        JSONObject().put("version", 1).put("generatedAtMs", 1).put("locale", "en").put("moneySymbol", "$")
          .put("sources", JSONArray().put(wallet).put(JSONObject(wallet.toString()).put("id", "second").put("name", "Second")))
          .put("usage", JSONObject().put("scope", "all").put("days", JSONArray()).put("daily", JSONArray()))
          .put("strings", JSONObject()),
      ),
    )
    assertNull(balancesOnly.arranged(emptyList(), emptyList(), allSubscriptions = true))
    val wallets = balancesOnly.snapshotOrNull!!.sources.map { AccountKey(it).encoded }
    val filtered = balancesOnly.arranged(emptyList(), wallets.take(1), allSubscriptions = true)
    assertEquals(listOf("second"), shown(filtered?.first ?: balancesOnly))
    val reordered = balancesOnly.arranged(wallets.takeLast(1), emptyList(), allSubscriptions = true)
    assertEquals(listOf("second", "wallet"), shown(reordered?.first ?: balancesOnly))
    assertEquals(1, reordered?.second ?: 0)
    val none = balancesOnly.arranged(emptyList(), wallets, allSubscriptions = true)
    assertTrue(shown(none?.first ?: balancesOnly).isEmpty())
  }

  @Test
  fun pagesThroughEveryAccountAndReachesTheLastPage() {
    val legacy = state(null)
    val sources = legacy.arranged(emptyList(), emptyList(), allSubscriptions = true)!!.first.snapshotOrNull!!.sources
    val smallPages = (0..3).map { widgetQuotaRows(sources, 0, 158f, WidgetFamily.Small, paged = true, page = it, scale = 1f) }
    assertEquals(listOf("c1", "c2", "c3", "c4"), smallPages[0].rows.map { it.id })
    assertEquals(0, smallPages[0].index)
    assertEquals(2, smallPages[0].count)
    assertEquals("1/2", smallPages[0].label)
    assertEquals(listOf("c5"), smallPages[1].rows.map { it.id })
    assertEquals(1, smallPages[1].index)
    assertEquals("2/2", smallPages[1].label)
    assertEquals(0, smallPages[2].index)
    assertEquals(1, smallPages[3].index)
    val medium = widgetQuotaRows(sources, 0, 338f, WidgetFamily.Medium, paged = true, page = 0, scale = 1f)
    assertEquals(listOf("c1", "c2", "c3", "c4", "c5"), medium.rows.map { it.id })
    assertEquals(1, medium.count)
    assertNull(medium.label)
    val large = widgetQuotaRows(sources, 0, 338f, WidgetFamily.Large, paged = true, page = 0, scale = 1f)
    assertEquals(5, large.rows.size)
    assertEquals(1, large.count)

    val summary = widgetQuotaRows(sources, 0, 158f, WidgetFamily.Small, paged = false, page = 0, scale = 1f)
    assertEquals(listOf("c1", "c2", "c3", "c4"), summary.rows.map { it.id })
    assertEquals(1, summary.count)
    assertNull(summary.label)
  }

  @Test
  fun keepsTheVisiblePagerAndItsTouchRegionOnTheSameRectangleOnNarrowAndWideWidgets() {
    val sizes = listOf(110f to 48f, 110f to 158f, 158f to 158f, 200f to 158f, 338f to 158f, 338f to 354f)
    for ((width, height) in sizes) {
      val family = WidgetFamily.of(width, height)
      val scale = minOf(1f, minOf(width / family.refWidth, height / family.refHeight)).coerceAtLeast(1e-4f)
      val pager = widgetPagerGeometry(width, height, scale)
      assertEquals(width - WIDGET_PAGER_MARGIN_DP, pager.boxLeftDp + pager.boxWidthDp, 0.001f)
      assertEquals(WIDGET_PAGER_MARGIN_DP, pager.boxTopDp, 0.001f)
      assertEquals(56f, pager.boxWidthDp, 0.001f)
      assertEquals(24f, pager.boxHeightDp, 0.001f)
      assertTrue(pager.boxLeftDp >= 0f && pager.boxLeftDp + pager.boxWidthDp <= width + 0.001f)
      assertTrue(pager.boxTopDp >= 0f && pager.boxTopDp + pager.boxHeightDp <= height + 0.001f)
      assertEquals(pager.boxLeftDp, pager.layoutLeft * scale, 0.001f)
      assertEquals(pager.boxTopDp, pager.layoutTop * scale, 0.001f)
      assertEquals(pager.boxWidthDp, pager.layoutWidth * scale, 0.001f)
      assertEquals(pager.boxHeightDp, pager.layoutHeight * scale, 0.001f)
      assertEquals(width - WIDGET_PAGER_MARGIN_DP, pager.layoutRight * scale, 0.001f)
    }
    val scale = 2f
    val scaled = widgetPagerGeometry(158f, 158f, scale)
    assertEquals(158f - WIDGET_PAGER_MARGIN_DP, scaled.layoutRight * scale, 0.001f)
    assertEquals(WIDGET_PAGER_HEIGHT_DP, scaled.layoutHeight * scale, 0.001f)
  }

  @Test
  fun describesOnlyTheVisibleQuotaPageSourcesForTalkBack() {
    val sources = state(null).snapshotOrNull!!.sources
    val page0 = widgetQuotaRows(sources, pinnedCount = 0, layoutWidth = 158f, family = WidgetFamily.Small, paged = true, page = 0)
    val page1 = widgetQuotaRows(sources, pinnedCount = 0, layoutWidth = 158f, family = WidgetFamily.Small, paged = true, page = 1)
    val unpaged = widgetQuotaRows(sources, pinnedCount = 0, layoutWidth = 158f, family = WidgetFamily.Small, paged = false, page = 0)
    assertEquals("Quota: Plan 1 11%, Plan 2 22%, Plan 3 33%, Plan 4 44%", describeQuotaSources("Quota", sources, page0))
    assertEquals("Quota: Plan 5 55%", describeQuotaSources("Quota", sources, page1))
    assertEquals(
      "Quota: Plan 1 11%, Plan 2 22%, Plan 3 33%, Plan 4 44%, Plan 5 55%",
      describeQuotaSources("Quota", sources, unpaged),
    )
    assertEquals(
      "Quota: Plan 1 11%, Plan 2 22%, Plan 3 33%, Plan 4 44%, Plan 5 55%",
      describeQuotaSources("Quota", sources, null),
    )
  }
}
