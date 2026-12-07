import { useEffect, useMemo, useRef } from 'react';
import { useAuth } from '@/auth/AuthContext';
import { getMobileAuthOwner, isMobileAuthOwnerCurrent } from '@/auth/authOwnerGeneration';
import { getActiveMobileSessionRealm, getMobileEndpointForRealm, loadMobileEndpointsForRealm } from '@/config/env';
import { createGiftCardApi } from './giftCardApi';

export function useGiftCardClient() {
  const auth = useAuth();
  const realm = getActiveMobileSessionRealm();
  const owner = `${auth.user?.id ?? ''}:${auth.accountGeneration}:${realm}`;
  const active = useRef(owner); active.current = owner;
  const mounted = useRef(true);
  useEffect(() => { mounted.current = true; return () => { mounted.current = false; }; }, []);
  const deps = useRef(auth); deps.current = auth;
  const client = useMemo(() => {
    const authOwner = getMobileAuthOwner();
    const current = () => mounted.current && active.current === owner
      && getActiveMobileSessionRealm() === realm && isMobileAuthOwnerCurrent(authOwner);
    const check = () => { if (!current()) throw new Error('OWNER_CHANGED'); };
    const baseUrl = () => {
      const url = getMobileEndpointForRealm(realm, 'modelAccessApiBaseUrl').replace(/\/+$/, '');
      if (!url) throw new Error('GIFT_CARD_ENDPOINT_UNAVAILABLE');
      return url;
    };
    const endpoint = async () => {
      check();
      try { return baseUrl(); } catch { }
      await loadMobileEndpointsForRealm(realm, { refresh: true });
      check();
      return baseUrl();
    };
    const api = createGiftCardApi(async (path, body, signal) => {
      const url = await endpoint();
      const result = await deps.current.apiFetch<unknown>(path, {
        baseUrl: url, method: 'POST', body, cache: 'no-store', redirect: 'error',
        ...(signal ? { signal } : {}), assertCurrent: check,
      });
      check();
      return result;
    });
    return { ...api, owner, realm, current };
  }, [owner, realm]);
  const personal = auth.user?.membershipKind !== 'org';
  return useMemo(() => ({ ...client, personal }), [client, personal]);
}
