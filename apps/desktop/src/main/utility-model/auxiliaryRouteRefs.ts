import { getModelGroupStartBridge } from '../model-groups/startBridge.js';
import { buildAuxiliaryRouteOptions, createAuxiliaryRouteRefs } from './auxiliaryRouteRefsCore.js';

const desktopAuxiliaryRouteRefs = createAuxiliaryRouteRefs({
  resolveLocalRoute: (request) => {
    const bridge = getModelGroupStartBridge();
    if (!bridge) return Promise.resolve({ outcome: 'missing', groupName: '', trace: [] });
    return bridge.resolve(request);
  },
});

export const localRouteCandidatesInPickOrder = desktopAuxiliaryRouteRefs.localRouteCandidatesInPickOrder;
export const expandAuxiliaryRouteRef = desktopAuxiliaryRouteRefs.expandAuxiliaryRouteRef;
export const expandAuxiliaryRouteRefStable = desktopAuxiliaryRouteRefs.expandAuxiliaryRouteRefStable;
export { buildAuxiliaryRouteOptions };
