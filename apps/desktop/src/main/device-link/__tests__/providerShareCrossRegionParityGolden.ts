import type { CrossRegionParityObservation } from './providerShareCrossRegionParity';

export const CROSS_REGION_PARITY_GOLDEN: Record<string, CrossRegionParityObservation[]> = {
  "both regions list their shares": [
    {"received": ["a", "b"], "loaded": ["global"], "membership": ["global"], "unavailable": [], "unconfirmed": false, "complete": true, "marker": {"accounts": [["global"]], "emptyAccounts": []}},
    {"received": ["a", "b", "c"], "loaded": ["global", "cn"], "membership": ["global", "cn"], "unavailable": [], "unconfirmed": false, "complete": true, "marker": {"accounts": [["global", "cn"]], "emptyAccounts": []}},
  ],
  "a failed read keeps the shares it listed before and stops confirming them": [
    {"received": ["a", "b"], "loaded": ["global"], "membership": ["global"], "unavailable": [], "unconfirmed": false, "complete": true, "marker": {"accounts": [["global"]], "emptyAccounts": []}},
    {"received": ["a", "b"], "loaded": ["global"], "membership": [], "unavailable": ["a", "b"], "unconfirmed": true, "complete": true, "marker": {"accounts": [["global"]], "emptyAccounts": []}},
    {"received": ["a"], "loaded": ["global"], "membership": ["global"], "unavailable": [], "unconfirmed": false, "complete": true, "marker": {"accounts": [["global"]], "emptyAccounts": []}},
  ],
  "an authoritative denial empties the region without confirming it": [
    {"received": ["a"], "loaded": ["global"], "membership": ["global"], "unavailable": [], "unconfirmed": false, "complete": true, "marker": {"accounts": [["global"]], "emptyAccounts": []}},
    {"received": [], "loaded": ["global"], "membership": [], "unavailable": [], "unconfirmed": true, "complete": true, "marker": {"accounts": [["global"]], "emptyAccounts": []}},
  ],
  "a confirmed empty list is recorded as empty, not as shares": [
    {"received": [], "loaded": ["global"], "membership": ["global"], "unavailable": [], "unconfirmed": false, "complete": true, "marker": {"accounts": [], "emptyAccounts": [["global"]]}},
    {"received": ["a"], "loaded": ["global"], "membership": ["global"], "unavailable": [], "unconfirmed": false, "complete": true, "marker": {"accounts": [["global"]], "emptyAccounts": []}},
    {"received": [], "loaded": ["global"], "membership": ["global"], "unavailable": [], "unconfirmed": false, "complete": true, "marker": {"accounts": [], "emptyAccounts": [["global"]]}},
  ],
  "one region failing leaves the other region untouched": [
    {"received": ["a"], "loaded": ["global"], "membership": ["global"], "unavailable": [], "unconfirmed": false, "complete": true, "marker": {"accounts": [["global"]], "emptyAccounts": []}},
    {"received": ["a", "c"], "loaded": ["global", "cn"], "membership": ["global", "cn"], "unavailable": [], "unconfirmed": false, "complete": true, "marker": {"accounts": [["global", "cn"]], "emptyAccounts": []}},
    {"received": ["a", "c"], "loaded": ["global", "cn"], "membership": ["global"], "unavailable": ["c"], "unconfirmed": true, "complete": true, "marker": {"accounts": [["global", "cn"]], "emptyAccounts": []}},
    {"received": ["a", "b", "c"], "loaded": ["global", "cn"], "membership": ["global"], "unavailable": ["c"], "unconfirmed": true, "complete": true, "marker": {"accounts": [["global", "cn"]], "emptyAccounts": []}},
  ],
  "a region that never read successfully stays unconfirmed": [
    {"received": [], "loaded": [], "membership": [], "unavailable": [], "unconfirmed": true, "complete": false, "marker": {"accounts": [], "emptyAccounts": []}},
    {"received": ["c"], "loaded": ["cn"], "membership": ["cn"], "unavailable": [], "unconfirmed": true, "complete": false, "marker": {"accounts": [], "emptyAccounts": []}},
  ],
};
