import { useEffect } from 'react';
import { useQueryClient } from '@tanstack/react-query';
import { useMe, useSessionListState } from './api/hooks.ts';
import { useRouter } from './router.ts';
import { Spinner, TabBar } from './components/Chrome.tsx';
import { Login } from './screens/Login.tsx';
import { Endpoints } from './screens/Endpoints.tsx';
import { EndpointDetail } from './screens/EndpointDetail.tsx';
import { Sessions } from './screens/Sessions.tsx';
import { SessionDetail } from './screens/SessionDetail.tsx';

export function App() {
  const me = useMe();
  const { route, navigate, back } = useRouter();

  if (me.isLoading) {
    return (
      <div className="app">
        <div className="content">
          <Spinner label="Starting…" />
        </div>
      </div>
    );
  }

  if (!me.data) return <Login />;

  return (
    <SignedIn
      route={route}
      navigate={navigate}
      back={back}
    />
  );
}

function SignedIn({
  route,
  navigate,
  back,
}: {
  route: ReturnType<typeof useRouter>['route'];
  navigate: ReturnType<typeof useRouter>['navigate'];
  back: ReturnType<typeof useRouter>['back'];
}) {
  const { open, needsAttention } = useSessionListState();
  const client = useQueryClient();

  // Returning from RustDesk should not show stale state. `visibilitychange`
  // fires on the way back in even when the window never lost focus, which is
  // the common case after a deep link on iOS.
  useEffect(() => {
    const onVisible = (): void => {
      if (document.visibilityState === 'visible') void client.invalidateQueries();
    };
    document.addEventListener('visibilitychange', onVisible);
    return () => document.removeEventListener('visibilitychange', onVisible);
  }, [client]);

  const tab = route.name === 'sessions' || route.name === 'session' ? 'sessions' : 'endpoints';

  return (
    <div className="app">
      {route.name === 'endpoints' ? (
        <Endpoints onOpen={(endpointId) => navigate({ name: 'endpoint', endpointId })} />
      ) : null}

      {route.name === 'endpoint' ? (
        <EndpointDetail
          endpointId={route.endpointId}
          onBack={back}
          onSession={(sessionId) => navigate({ name: 'session', sessionId })}
        />
      ) : null}

      {route.name === 'sessions' ? (
        <Sessions onOpen={(sessionId) => navigate({ name: 'session', sessionId })} />
      ) : null}

      {route.name === 'session' ? (
        <SessionDetail sessionId={route.sessionId} onBack={back} />
      ) : null}

      <TabBar
        current={tab}
        openSessionCount={open.length}
        needsAttention={needsAttention.length > 0}
        onSelect={(next) =>
          navigate(next === 'sessions' ? { name: 'sessions' } : { name: 'endpoints' })
        }
      />
    </div>
  );
}
