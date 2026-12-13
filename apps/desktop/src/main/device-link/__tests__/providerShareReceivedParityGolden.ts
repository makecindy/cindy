import type { ParityObservation } from './providerShareReceivedParity';

export const PARITY_GOLDEN: Record<string, ParityObservation[]> = {
  'success': [
    {'label': 'first list', 'hits': 1, 'available': ['a'], 'retained': ['a'], 'epochs': [1, 0], 'snapshot': {'confirmedRegions': ['global'], 'received': ['a'], 'active': true, 'receivedChangeSequence': 1, 'regionBudget': {'global': {'remainingMs': 1800000, 'generatedAt': 1000000}}}},
    {'label': 'second share', 'hits': 2, 'available': ['a', 'b'], 'retained': ['a', 'b'], 'epochs': [1, 2], 'snapshot': {'confirmedRegions': ['global'], 'received': ['a', 'b'], 'active': true, 'receivedChangeSequence': 2, 'regionBudget': {'global': {'remainingMs': 1800000, 'generatedAt': 1060000}}}},
  ],
  'transient failure within grace': [
    {'label': 'offline keeps the share', 'hits': 2, 'available': ['a'], 'retained': ['a'], 'epochs': [1, 0], 'snapshot': {'confirmedRegions': [], 'received': ['a'], 'active': true, 'receivedChangeSequence': 3, 'regionBudget': {'global': {'remainingMs': 1790000, 'generatedAt': 1010000}}}},
    {'label': 'timeout keeps the share', 'hits': 3, 'available': ['a'], 'retained': ['a'], 'epochs': [1, 0], 'snapshot': {'confirmedRegions': [], 'received': ['a'], 'active': true, 'receivedChangeSequence': 4, 'regionBudget': {'global': {'remainingMs': 1780000, 'generatedAt': 1020000}}}},
    {'label': 'recovered', 'hits': 4, 'available': ['a'], 'retained': ['a'], 'epochs': [1, 0], 'snapshot': {'confirmedRegions': ['global'], 'received': ['a'], 'active': true, 'receivedChangeSequence': 5, 'regionBudget': {'global': {'remainingMs': 1800000, 'generatedAt': 1020000}}}},
  ],
  'transient failure past grace': [
    {'label': 'offline after 60000', 'hits': 2, 'available': ['a'], 'retained': ['a'], 'epochs': [1, 0], 'snapshot': {'confirmedRegions': [], 'received': ['a'], 'active': true, 'receivedChangeSequence': 3, 'regionBudget': {'global': {'remainingMs': 1740000, 'generatedAt': 1060000}}}},
    {'label': 'offline after 60000', 'hits': 3, 'available': [], 'retained': ['a'], 'epochs': [1, 0], 'snapshot': {'confirmedRegions': [], 'received': ['a'], 'unavailableShareIds': ['a'], 'active': true, 'receivedChangeSequence': 5, 'regionBudget': {'global': {'remainingMs': 1680000, 'generatedAt': 1120000}}}},
    {'label': 'offline after 59999', 'hits': 4, 'available': [], 'retained': ['a'], 'epochs': [1, 0], 'snapshot': {'confirmedRegions': [], 'received': ['a'], 'unavailableShareIds': ['a'], 'active': true, 'receivedChangeSequence': 6, 'regionBudget': {'global': {'remainingMs': 1620001, 'generatedAt': 1179999}}}},
    {'label': 'offline after 1', 'hits': 5, 'available': [], 'retained': ['a'], 'epochs': [1, 0], 'snapshot': {'confirmedRegions': [], 'received': ['a'], 'unavailableShareIds': ['a'], 'active': true, 'receivedChangeSequence': 7, 'regionBudget': {'global': {'remainingMs': 1620000, 'generatedAt': 1180000}}}},
  ],
  'explicit 401': [
    {'label': '401 drops the share', 'hits': 2, 'available': [], 'retained': ['a'], 'epochs': [1, 0], 'snapshot': {'confirmedRegions': [], 'received': ['a'], 'unavailableShareIds': ['a'], 'active': true, 'receivedChangeSequence': 3, 'regionBudget': {'global': {'remainingMs': 1800000, 'generatedAt': 1000000}}}},
  ],
  'explicit 403': [
    {'label': '403 drops the shares', 'hits': 2, 'available': [], 'retained': ['a', 'b'], 'epochs': [1, 2], 'snapshot': {'confirmedRegions': [], 'received': ['a', 'b'], 'unavailableShareIds': ['a', 'b'], 'active': true, 'receivedChangeSequence': 3, 'regionBudget': {'global': {'remainingMs': 1800000, 'generatedAt': 1000000}}}},
    {'label': 'fresh list after 403', 'hits': 3, 'available': ['b'], 'retained': ['b'], 'epochs': [0, 2], 'snapshot': {'confirmedRegions': ['global'], 'received': ['b'], 'active': true, 'receivedChangeSequence': 6, 'regionBudget': {'global': {'remainingMs': 1800000, 'generatedAt': 1000000}}}},
  ],
  'rate limited': [
    {'label': '429 keeps the share', 'hits': 2, 'available': ['a'], 'retained': ['a'], 'epochs': [1, 0], 'snapshot': {'confirmedRegions': [], 'received': ['a'], 'active': true, 'receivedChangeSequence': 3, 'regionBudget': {'global': {'remainingMs': 1800000, 'generatedAt': 1000000}}}},
    {'label': 'throttled without a request', 'hits': 2, 'available': ['a'], 'retained': ['a'], 'epochs': [1, 0], 'snapshot': {'confirmedRegions': [], 'received': ['a'], 'active': true, 'receivedChangeSequence': 4, 'regionBudget': {'global': {'remainingMs': 1771000, 'generatedAt': 1029000}}}},
    {'label': 'after retry-after', 'hits': 3, 'available': ['a'], 'retained': ['a'], 'epochs': [1, 0], 'snapshot': {'confirmedRegions': ['global'], 'received': ['a'], 'active': true, 'receivedChangeSequence': 5, 'regionBudget': {'global': {'remainingMs': 1800000, 'generatedAt': 1030001}}}},
  ],
  'empty list': [
    {'label': 'listed', 'hits': 1, 'available': ['a'], 'retained': ['a'], 'epochs': [1, 0], 'snapshot': {'confirmedRegions': ['global'], 'received': ['a'], 'active': true, 'receivedChangeSequence': 1, 'regionBudget': {'global': {'remainingMs': 1800000, 'generatedAt': 1000000}}}},
    {'label': 'empty', 'hits': 2, 'available': [], 'retained': [], 'epochs': [0, 0], 'snapshot': {'confirmedRegions': ['global'], 'received': [], 'active': true, 'receivedChangeSequence': 3, 'regionBudget': {'global': {'remainingMs': 1800000, 'generatedAt': 1000000}}}},
    {'label': 'rejoined', 'hits': 3, 'available': ['a'], 'retained': ['a'], 'epochs': [2, 0], 'snapshot': {'confirmedRegions': ['global'], 'received': ['a'], 'active': true, 'receivedChangeSequence': 4, 'regionBudget': {'global': {'remainingMs': 1800000, 'generatedAt': 1000000}}}},
  ],
  'out of order replies': [
    {'label': 'newer list read first', 'hits': 3, 'available': [], 'retained': ['a'], 'epochs': [1, 0], 'snapshot': {'confirmedRegions': [], 'received': ['a'], 'unavailableShareIds': ['a'], 'active': true, 'receivedChangeSequence': 2, 'regionBudget': {'global': {'remainingMs': 1799000, 'generatedAt': 1001000}}}},
    {'label': 'older reply arrives last', 'hits': 3, 'available': ['b'], 'retained': ['b'], 'epochs': [0, 2], 'snapshot': {'confirmedRegions': ['global'], 'received': ['b'], 'active': true, 'receivedChangeSequence': 3, 'regionBudget': {'global': {'remainingMs': 1800000, 'generatedAt': 1001000}}}},
    {'label': 'next poll', 'hits': 4, 'available': ['b'], 'retained': ['b'], 'epochs': [0, 2], 'snapshot': {'confirmedRegions': ['global'], 'received': ['b'], 'active': true, 'receivedChangeSequence': 4, 'regionBudget': {'global': {'remainingMs': 1800000, 'generatedAt': 1001000}}}},
  ],
};
