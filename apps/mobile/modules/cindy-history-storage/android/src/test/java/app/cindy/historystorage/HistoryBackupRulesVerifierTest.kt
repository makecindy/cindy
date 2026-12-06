package app.cindy.historystorage

import org.junit.Assert.assertFalse
import org.junit.Assert.assertTrue
import org.junit.Test
import org.kxml2.io.KXmlParser
import java.io.StringReader

class HistoryBackupRulesVerifierTest {
  private fun parserFor(xml: String): KXmlParser = KXmlParser().apply {
    setInput(StringReader(xml.trimIndent()))
  }

  @Test
  fun acceptsExpoSecureStoreIncludeOnlyRules() {
    val legacyXml = """
      <?xml version="1.0" encoding="utf-8"?>
      <full-backup-content>
        <include domain="sharedpref" path="."/>
        <exclude domain="sharedpref" path="SecureStore"/>
      </full-backup-content>
    """
    val modernXml = """
      <?xml version="1.0" encoding="utf-8"?>
      <data-extraction-rules>
        <cloud-backup>
          <include domain="sharedpref" path="."/>
          <exclude domain="sharedpref" path="SecureStore"/>
        </cloud-backup>
        <device-transfer>
          <include domain="sharedpref" path="."/>
          <exclude domain="sharedpref" path="SecureStore"/>
        </device-transfer>
      </data-extraction-rules>
    """
    assertTrue(HistoryBackupRulesVerifier.legacyBackupXmlExcludesHistoryDir(parserFor(legacyXml)))
    assertTrue(HistoryBackupRulesVerifier.dataExtractionXmlExcludesHistoryDir(parserFor(modernXml)))
  }

  @Test
  fun rejectsDataExtractionRulesWhenOneSectionOmitsIncludeOrIncludesFiles() {
    val emptyDeviceTransfer = """
      <data-extraction-rules>
        <cloud-backup>
          <include domain="sharedpref" path="."/>
        </cloud-backup>
        <device-transfer />
      </data-extraction-rules>
    """
    val missingDeviceTransfer = """
      <data-extraction-rules>
        <cloud-backup>
          <include domain="sharedpref" path="."/>
        </cloud-backup>
      </data-extraction-rules>
    """
    val includesFiles = """
      <data-extraction-rules>
        <cloud-backup>
          <include domain="file" path="."/>
        </cloud-backup>
        <device-transfer>
          <include domain="sharedpref" path="."/>
        </device-transfer>
      </data-extraction-rules>
    """
    val includesRoot = """
      <data-extraction-rules>
        <cloud-backup>
          <include domain="root" path="."/>
        </cloud-backup>
        <device-transfer>
          <include domain="sharedpref" path="."/>
        </device-transfer>
      </data-extraction-rules>
    """
    assertFalse(HistoryBackupRulesVerifier.dataExtractionXmlExcludesHistoryDir(parserFor(emptyDeviceTransfer)))
    assertFalse(HistoryBackupRulesVerifier.dataExtractionXmlExcludesHistoryDir(parserFor(missingDeviceTransfer)))
    assertFalse(HistoryBackupRulesVerifier.dataExtractionXmlExcludesHistoryDir(parserFor(includesFiles)))
    assertFalse(HistoryBackupRulesVerifier.dataExtractionXmlExcludesHistoryDir(parserFor(includesRoot)))
  }

  @Test
  fun failsClosedOnUnknownDomainsUnsafePathsAndWrongRootRelativeExclude() {
    val unknownDomain = """
      <full-backup-content>
        <include domain="nonexistent" path="."/>
      </full-backup-content>
    """
    val parentTraversal = """
      <full-backup-content>
        <include domain="sharedpref" path="../prefs"/>
      </full-backup-content>
    """
    val doubleSlash = """
      <full-backup-content>
        <include domain="sharedpref" path="a//b"/>
      </full-backup-content>
    """
    val wrongRootExclude = """
      <full-backup-content>
        <exclude domain="root" path="history-views-v1"/>
      </full-backup-content>
    """
    val validRootExclude = """
      <full-backup-content>
        <exclude domain="root" path="files/history-views-v1"/>
      </full-backup-content>
    """
    assertFalse(HistoryBackupRulesVerifier.legacyBackupXmlExcludesHistoryDir(parserFor(unknownDomain)))
    assertFalse(HistoryBackupRulesVerifier.legacyBackupXmlExcludesHistoryDir(parserFor(parentTraversal)))
    assertFalse(HistoryBackupRulesVerifier.legacyBackupXmlExcludesHistoryDir(parserFor(doubleSlash)))
    assertFalse(HistoryBackupRulesVerifier.legacyBackupXmlExcludesHistoryDir(parserFor(wrongRootExclude)))
    assertTrue(HistoryBackupRulesVerifier.legacyBackupXmlExcludesHistoryDir(parserFor(validRootExclude)))
  }

  @Test
  fun enforcesDataExtractionRulesOnAndroid12EvenWhenAllowBackupIsFalse() {
    assertFalse(
      HistoryBackupRulesVerifier.isBackupExcludedForSdk(
        sdkInt = 31,
        allowBackup = false,
        fullBackupContentFalse = true,
        legacyRulesExclude = { true },
        dataExtractionRulesExclude = { false },
      ),
    )
    assertTrue(
      HistoryBackupRulesVerifier.isBackupExcludedForSdk(
        sdkInt = 30,
        allowBackup = false,
        fullBackupContentFalse = false,
        legacyRulesExclude = { false },
        dataExtractionRulesExclude = { false },
      ),
    )
  }
}
