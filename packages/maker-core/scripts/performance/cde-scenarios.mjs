// One source for legacy diagnostics and pinned batch profiles. No side effects.
import path from "node:path";
export function diagnosticScenarios(root, sdk, out) {
const scripts = path.join(root, "packages/maker-core/scripts/performance");
return [
  {
    id: "sdk-preparation",
    metrics: ["C1", "C2", "C3", "C4"],
    scope: "Pi SDK 0.85.1 in-memory preparation; heuristic counts",
    args: [
      "--import",
      "tsx",
      path.join(scripts, "cde-c4.mjs"),
      sdk,
      path.join(out, "sdk-preparation"),
      "diagnostic",
    ],
  },
  {
    id: "sdk-result-append",
    metrics: ["D3"],
    scope: "Pi SDK 0.85.1 JSONL append; UTF-8 and fsync intervals unknown",
    args: [
      path.join(scripts, "cde-d3.mjs"),
      sdk,
      path.join(out, "sdk-result-append"),
      "diagnostic",
    ],
  },
  {
    id: "sdk-next-turn",
    metrics: ["D5"],
    scope: "Pi SDK 0.85.1 newly written JSONL reopen; local fake provider",
    args: [
      "--import",
      "tsx",
      path.join(scripts, "cde-d5.mjs"),
      sdk,
      path.join(out, "sdk-next-turn"),
      "diagnostic",
    ],
  },
  {
    id: "host-stdio",
    metrics: ["D1", "D2", "D4"],
    scope: "Desktop imported-connection client; fixed local wait",
    args: [
      "--import",
      "tsx",
      path.join(scripts, "cde-mcp.mjs"),
      path.join(out, "host-stdio"),
      "stdio-diagnostic",
    ],
  },
  {
    id: "pi-mcp-chain",
    metrics: ["D1", "D2"],
    scope:
      "Real PiAgent -> production Desktop HTTP bridge -> stdio; synthetic auth",
    args: [
      path.join(scripts, "cde-full-chain.mjs"),
      path.join(out, "pi-mcp-chain"),
      "diagnostic",
    ],
  },
  {
    id: "upstream-byte-boundaries",
    metrics: ["H7"],
    scope: "Injected fetch through production adapters; no Agent identity or network timing",
    args: [
      path.join(scripts, "cde-upstream-paths.mjs"),
      path.join(out, "upstream-byte-boundaries"),
    ],
  },
  {
    id: "tool-identity-contracts",
    metrics: ["D1", "D2"],
    scope: "Synthetic native events and same-ID Claude callback outcome join; no Agent execution or RTT",
    args: [
      path.join(scripts, "cde-tool-identities.mjs"),
      path.join(out, "tool-identity-contracts"),
    ],
  },
  {
    id: "native-compaction",
    metrics: ["E1", "E2", "E3"],
    scope:
      "Bundled Pi native operations; fake summary; internal reconstruction unknown",
    args: [
      path.join(scripts, "cde-e23.mjs"),
      path.join(root, "apps/pi-bin/win32-x64/pi.exe"),
      path.join(out, "native-compaction"),
      "diagnostic",
    ],
  },
  {
    id: "native-compaction-sequence",
    metrics: ["E1", "E4"],
    scope:
      "Bundled Pi three-success sequence followed by failure/cancel; fixed summary",
    args: [
      path.join(scripts, "cde-native-pi.mjs"),
      path.join(root, "apps/pi-bin/win32-x64/pi.exe"),
      path.join(out, "native-compaction-sequence"),
      "diagnostic",
    ],
  },
];
}
