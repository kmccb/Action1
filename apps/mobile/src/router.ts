import { useCallback, useEffect, useState } from 'react';

export type Route =
  | { name: 'endpoints' }
  | { name: 'endpoint'; endpointId: string }
  | { name: 'sessions' }
  | { name: 'session'; sessionId: string };

/**
 * Minimal history-based router.
 *
 * Deliberately not react-router: four routes do not justify the dependency, and
 * what actually matters on a phone is that the hardware/gesture back button
 * works — which needs real history entries, not hash fragments.
 */
export function parseRoute(pathname: string): Route {
  const parts = pathname.replace(/^\/+|\/+$/g, '').split('/');

  if (parts[0] === 'endpoints' && parts[1]) return { name: 'endpoint', endpointId: decode(parts[1]) };
  if (parts[0] === 'sessions' && parts[1]) return { name: 'session', sessionId: decode(parts[1]) };
  if (parts[0] === 'sessions') return { name: 'sessions' };
  return { name: 'endpoints' };
}

export function routeToPath(route: Route): string {
  switch (route.name) {
    case 'endpoints':
      return '/';
    case 'endpoint':
      return `/endpoints/${encodeURIComponent(route.endpointId)}`;
    case 'sessions':
      return '/sessions';
    case 'session':
      return `/sessions/${encodeURIComponent(route.sessionId)}`;
  }
}

export function useRouter(): {
  route: Route;
  navigate: (route: Route, options?: { replace?: boolean }) => void;
  back: () => void;
} {
  const [route, setRoute] = useState<Route>(() => parseRoute(window.location.pathname));

  useEffect(() => {
    const onPop = (): void => setRoute(parseRoute(window.location.pathname));
    window.addEventListener('popstate', onPop);
    return () => window.removeEventListener('popstate', onPop);
  }, []);

  const navigate = useCallback((next: Route, options: { replace?: boolean } = {}): void => {
    const path = routeToPath(next);
    if (options.replace) window.history.replaceState(null, '', path);
    else window.history.pushState(null, '', path);
    setRoute(next);
    // A fresh screen should start at the top, as a native push would.
    window.scrollTo({ top: 0 });
  }, []);

  const back = useCallback((): void => {
    // If this is the first entry (opened straight from a shared link), going
    // "back" should land somewhere sensible rather than leaving the app.
    if (window.history.length > 1) window.history.back();
    else navigate({ name: 'endpoints' }, { replace: true });
  }, [navigate]);

  return { route, navigate, back };
}

function decode(value: string): string {
  try {
    return decodeURIComponent(value);
  } catch {
    return value;
  }
}
