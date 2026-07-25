import { useState } from 'react';
import { useLogin } from '../api/hooks.ts';
import { ApiRequestError } from '../api/client.ts';

export function Login() {
  const login = useLogin();
  const [username, setUsername] = useState('');
  const [password, setPassword] = useState('');
  const [totp, setTotp] = useState('');

  const submit = (event: React.FormEvent): void => {
    event.preventDefault();
    login.mutate({ username, password, totp: totp.replace(/\s+/g, '') });
  };

  const error =
    login.error instanceof ApiRequestError
      ? login.error.message
      : login.error
        ? 'Sign-in failed. Try again.'
        : null;

  return (
    <div className="app">
      <header className="topbar">
        <h1>A1 Mobile</h1>
      </header>
      <div className="content">
        <p className="muted small" style={{ marginTop: 0 }}>
          Remote support for your Action1-managed endpoints.
        </p>

        <form onSubmit={submit} className="card">
          <label className="field">
            <span className="field__label">Username</span>
            <input
              value={username}
              onChange={(event) => setUsername(event.target.value)}
              autoComplete="username"
              autoCapitalize="none"
              autoCorrect="off"
              spellCheck={false}
              required
            />
          </label>

          <label className="field">
            <span className="field__label">Password</span>
            <input
              type="password"
              value={password}
              onChange={(event) => setPassword(event.target.value)}
              autoComplete="current-password"
              required
            />
          </label>

          <label className="field">
            <span className="field__label">Authenticator code</span>
            <input
              value={totp}
              onChange={(event) => setTotp(event.target.value)}
              // numeric keypad, and let iOS/Android autofill the SMS-style code
              inputMode="numeric"
              autoComplete="one-time-code"
              pattern="[0-9 ]*"
              maxLength={9}
              placeholder="123456"
              required
            />
          </label>

          {error ? (
            <div className="error" role="alert" style={{ marginBottom: 12 }}>
              {error}
            </div>
          ) : null}

          <button type="submit" className="btn btn--primary" disabled={login.isPending}>
            {login.isPending ? <span className="spinner" aria-hidden="true" /> : null}
            {login.isPending ? 'Signing in…' : 'Sign in'}
          </button>
        </form>
      </div>
    </div>
  );
}
