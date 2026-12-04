// Compile-time API contract. Checked by maker-shared tsc, not a runtime unit test.
import type { createPerformanceSdk } from '../performance/sdk.js';
import type { PerformanceObservation } from '../performanceObservation.js';
declare const sdk: ReturnType<typeof createPerformanceSdk>;
declare const base: Omit<PerformanceObservation, 'eventName' | 'capability' | 'measurements' | 'attributes'>;
function typeContract() {
  sdk.emitTyped('mobile-sample', () => ({ ...base, eventName: 'mobile-sample', capability: 'D13', measurements: [{ name: 'residentBytes', value: 1, unit: 'bytes', status: 'collected' }] }));
  // @ts-expect-error Event/capability cannot infer a wider union from factory.
  sdk.emitTyped('mobile-sample', () => ({ ...base, eventName: 'mobile-sample', capability: 'D14', measurements: [] }));
  // @ts-expect-error First argument fixes the exact event name.
  sdk.emitTyped('mobile-sample', () => ({ ...base, eventName: 'build.start', capability: 'D14', measurements: [] }));
  // @ts-expect-error Measurement names are per event, not arbitrary strings.
  sdk.emitTyped('mobile-sample', () => ({ ...base, eventName: 'mobile-sample', capability: 'D13', measurements: [{ name: 'unregisteredBytes', value: 1, unit: 'bytes', status: 'collected' }] }));
  // @ts-expect-error Measurement units are coupled to their registered field.
  sdk.emitTyped('mobile-sample', () => ({ ...base, eventName: 'mobile-sample', capability: 'D13', measurements: [{ name: 'residentBytes', value: 1, unit: 'ms', status: 'collected' }] }));
  // @ts-expect-error Attribute keys derive from the exact whitelist.
  sdk.emitTyped('mobile-sample', () => ({ ...base, eventName: 'mobile-sample', capability: 'D13', measurements: [], attributes: { unregistered: 1 } }));
}
void typeContract;
