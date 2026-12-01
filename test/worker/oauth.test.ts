// End-to-end OAuth flow in workerd with local KV: discovery, client registration, the
// consent page, GitHub sign-in (against a fake GitHub), token exchange, MCP access and
// sign-out by rotating the GitHub client secret.

import { createExecutionContext, waitOnExecutionContext } from 'cloudflare:test';
import { env } from 'cloudflare:workers';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import worker from '../../src/index';
import { GITHUB_AUTHORIZE_URL, GITHUB_TOKEN_URL, GITHUB_USER_URL } from '../../src/auth/github';

const ORIGIN = 'http://localhost';
const REDIRECT_URI = 'https://claude.ai/api/mcp/auth_callback';
const OWNER_ID = 1001;
const STRANGER_ID = 2002;

async function call(
  path: string,
  init: RequestInit = {},
  envOverrides: Partial<Env> = {},
): Promise<Response> {
  const ctx = createExecutionContext();
  const request = new Request(`${ORIGIN}${path}`, { redirect: 'manual', ...init });
  const response = await worker.fetch(
    request as Parameters<typeof worker.fetch>[0],
    { ...env, ...envOverrides },
    ctx,
  );
  await waitOnExecutionContext(ctx);
  return response;
}

function base64url(bytes: Uint8Array): string {
  return btoa(String.fromCharCode(...bytes))
    .replace(/\+/g, '-')
    .replace(/\//g, '_')
    .replace(/=+$/, '');
}

async function s256(verifier: string): Promise<string> {
  const digest = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(verifier));
  return base64url(new Uint8Array(digest));
}

async function pkce() {
  const verifier = base64url(crypto.getRandomValues(new Uint8Array(32)));
  return { verifier, challenge: await s256(verifier) };
}

// --- Fake GitHub ----------------------------------------------------------------------

interface IssuedCode {
  userId: number;
  challenge: string;
  redirectUri: string;
}

const github = {
  codes: new Map<string, IssuedCode>(),
  tokens: new Map<string, number>(),
  counter: 0,
  /** What GitHub's /user endpoint returns per user ID. */
  logins: new Map([
    [OWNER_ID, 'owner-login'],
    [STRANGER_ID, 'stranger-login'],
  ]),
  /** Simulates the user approving on GitHub: returns a code for `userId`. */
  issueCode(authorizeUrl: URL, userId: number): string {
    this.counter += 1;
    const code = `code-${this.counter}`;
    this.codes.set(code, {
      userId,
      challenge: authorizeUrl.searchParams.get('code_challenge') ?? '',
      redirectUri: authorizeUrl.searchParams.get('redirect_uri') ?? '',
    });
    return code;
  },
};

function json(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { 'content-type': 'application/json' },
  });
}

async function fakeGitHub(input: RequestInfo | URL, init?: RequestInit): Promise<Response> {
  const request = new Request(input, init);
  if (request.url === GITHUB_TOKEN_URL && request.method === 'POST') {
    const data = await request.formData();
    const field = (name: string) => {
      const value = data.get(name);
      return typeof value === 'string' ? value : '';
    };
    const issued = github.codes.get(field('code'));
    github.codes.delete(field('code'));
    const valid =
      issued &&
      field('client_id') === env.GITHUB_CLIENT_ID &&
      field('client_secret') === env.GITHUB_CLIENT_SECRET &&
      field('redirect_uri') === issued.redirectUri &&
      (await s256(field('code_verifier'))) === issued.challenge;
    // GitHub answers 200 with an error body for a bad code.
    if (!valid) return json({ error: 'bad_verification_code' });
    const token = `gho_fake_${github.counter}`;
    github.tokens.set(token, issued.userId);
    return json({ access_token: token, token_type: 'bearer', scope: '' });
  }
  if (request.url === GITHUB_USER_URL) {
    const token = request.headers.get('authorization')?.replace(/^Bearer /, '') ?? '';
    const userId = github.tokens.get(token);
    if (userId === undefined) return json({ message: 'Bad credentials' }, 401);
    return json({ id: userId, login: github.logins.get(userId) });
  }
  throw new Error(`Unexpected fetch in test: ${request.method} ${request.url}`);
}

beforeEach(() => {
  vi.spyOn(globalThis, 'fetch').mockImplementation(fakeGitHub);
});

afterEach(() => {
  vi.restoreAllMocks();
});

// --- Flow helpers ---------------------------------------------------------------------

async function registerClient(name = 'Claude') {
  const response = await call('/oauth/register', {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({
      client_name: name,
      redirect_uris: [REDIRECT_URI],
      token_endpoint_auth_method: 'none',
      grant_types: ['authorization_code', 'refresh_token'],
      response_types: ['code'],
    }),
  });
  expect(response.status).toBe(201);
  const body: { client_id: string } = await response.json();
  return body.client_id;
}

/** Cookies from Set-Cookie headers, merged into an existing Cookie header value. */
function withCookies(response: Response, existing = ''): string {
  const jar = new Map(
    existing
      .split('; ')
      .filter(Boolean)
      .map((pair) => [pair.split('=')[0], pair] as const),
  );
  for (const cookie of response.headers.getSetCookie()) {
    const pair = cookie.split(';')[0] ?? '';
    jar.set(pair.split('=')[0], pair);
  }
  return [...jar.values()].join('; ');
}

function handleFrom(html: string): string {
  const match = /name="handle" value="([^"]+)"/.exec(html);
  if (!match?.[1]) throw new Error('no handle on the page');
  return match[1];
}

interface Consent {
  query: string;
  verifier: string;
  page: Response;
  html: string;
  cookie: string;
  handle: string;
}

async function startConsent(clientId: string, envOverrides: Partial<Env> = {}): Promise<Consent> {
  const { verifier, challenge } = await pkce();
  const query = new URLSearchParams({
    response_type: 'code',
    client_id: clientId,
    redirect_uri: REDIRECT_URI,
    code_challenge: challenge,
    code_challenge_method: 'S256',
    state: 'state-123',
    resource: `${ORIGIN}/mcp`,
  }).toString();
  const page = await call(`/authorize?${query}`, {}, envOverrides);
  const html = await page.text();
  return { query, verifier, page, html, cookie: withCookies(page), handle: handleFrom(html) };
}

function submitConsent(
  consent: Pick<Consent, 'query' | 'cookie' | 'handle'>,
  decision = 'approve',
  envOverrides: Partial<Env> = {},
) {
  return call(
    `/authorize?${consent.query}`,
    {
      method: 'POST',
      headers: { 'content-type': 'application/x-www-form-urlencoded', cookie: consent.cookie },
      body: new URLSearchParams({ handle: consent.handle, decision }),
    },
    envOverrides,
  );
}

interface AtGitHub {
  consent: Consent;
  githubUrl: URL;
  cookie: string;
}

/** Consent approved: the browser is on its way to GitHub. */
async function toGitHub(clientId: string, envOverrides: Partial<Env> = {}): Promise<AtGitHub> {
  const consent = await startConsent(clientId, envOverrides);
  const approved = await submitConsent(consent, 'approve', envOverrides);
  expect(approved.status).toBe(302);
  const githubUrl = new URL(approved.headers.get('Location') ?? '');
  return { consent, githubUrl, cookie: withCookies(approved, consent.cookie) };
}

function callback(params: Record<string, string>, cookie: string, envOverrides = {}) {
  return call(
    `/callback?${new URLSearchParams(params).toString()}`,
    { headers: { cookie } },
    envOverrides,
  );
}

/** GitHub sends the browser back to /callback, signed in as `userId`. */
function returnFromGitHub(at: AtGitHub, userId = OWNER_ID, envOverrides: Partial<Env> = {}) {
  const code = github.issueCode(at.githubUrl, userId);
  const state = at.githubUrl.searchParams.get('state') ?? '';
  return callback({ code, state }, at.cookie, envOverrides);
}

async function token(params: Record<string, string>, envOverrides: Partial<Env> = {}) {
  return call(
    '/oauth/token',
    {
      method: 'POST',
      headers: { 'content-type': 'application/x-www-form-urlencoded' },
      body: new URLSearchParams(params),
    },
    envOverrides,
  );
}

interface Tokens {
  access_token: string;
  refresh_token: string;
  expires_in: number;
}

async function signIn(): Promise<{ clientId: string; tokens: Tokens }> {
  const clientId = await registerClient();
  const at = await toGitHub(clientId);
  const done = await returnFromGitHub(at);
  expect(done.status).toBe(302);
  const location = new URL(done.headers.get('Location') ?? '');
  expect(location.origin + location.pathname).toBe(REDIRECT_URI);
  expect(location.searchParams.get('state')).toBe('state-123');
  const response = await token({
    grant_type: 'authorization_code',
    code: location.searchParams.get('code') ?? '',
    redirect_uri: REDIRECT_URI,
    client_id: clientId,
    code_verifier: at.consent.verifier,
    resource: `${ORIGIN}/mcp`,
  });
  expect(response.status).toBe(200);
  return { clientId, tokens: await response.json() };
}

function listTools(accessToken?: string, envOverrides: Partial<Env> = {}) {
  return call(
    '/mcp',
    {
      method: 'POST',
      headers: {
        host: 'localhost',
        'content-type': 'application/json',
        accept: 'application/json, text/event-stream',
        'mcp-protocol-version': '2025-06-18',
        ...(accessToken && { authorization: `Bearer ${accessToken}` }),
      },
      body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/list', params: {} }),
    },
    envOverrides,
  );
}

// --- Tests ----------------------------------------------------------------------------

describe('test environment', () => {
  it('uses test secrets, never .dev.vars', () => {
    expect(env.GARMIN_API_KEY).toBe('test-api-key-not-real');
    expect(env.GITHUB_CLIENT_SECRET).toBe('test-github-client-secret');
    expect(env.ALLOWED_GITHUB_USER_ID).toBe(String(OWNER_ID));
  });
});

describe('discovery', () => {
  it('answers unauthenticated MCP requests with a 401 challenge', async () => {
    const response = await listTools();
    expect(response.status).toBe(401);
    const challenge = response.headers.get('WWW-Authenticate') ?? '';
    expect(challenge).toMatch(/^Bearer /);
    const metadataUrl = /resource_metadata="([^"]+)"/.exec(challenge)?.[1];
    expect(metadataUrl).toBeTruthy();

    const metadata = await call(new URL(metadataUrl ?? '').pathname);
    const resource: { resource: string; authorization_servers: string[] } = await metadata.json();
    expect(resource.resource).toBe(`${ORIGIN}/mcp`);
    expect(resource.authorization_servers).toEqual([ORIGIN]);
  });

  it('publishes authorization server metadata', async () => {
    const response = await call('/.well-known/oauth-authorization-server');
    const metadata: Record<string, unknown> = await response.json();
    expect(metadata).toMatchObject({
      issuer: ORIGIN,
      authorization_endpoint: `${ORIGIN}/authorize`,
      token_endpoint: `${ORIGIN}/oauth/token`,
      registration_endpoint: `${ORIGIN}/oauth/register`,
    });
  });
});

describe('consent page', () => {
  it('shows the client and redirect host, escaped, with strict headers', async () => {
    const clientId = await registerClient('<script>alert(1)</script>');
    const { page, html } = await startConsent(clientId);

    expect(page.status).toBe(200);
    expect(html).toContain('&#60;script&#62;');
    expect(html).not.toContain('<script>');
    expect(html).toContain('claude.ai');
    expect(html).toContain('sign in with GitHub');
    expect(html).not.toContain('type="password"');
    expect(page.headers.get('Content-Security-Policy')).toContain("default-src 'none'");
    expect(page.headers.get('Content-Security-Policy')).toContain("frame-ancestors 'none'");
    expect(page.headers.get('Cache-Control')).toBe('no-store');
    expect(page.headers.get('X-Frame-Options')).toBe('DENY');
  });

  it('sends the browser to GitHub with state, PKCE and no scopes', async () => {
    const { githubUrl } = await toGitHub(await registerClient());

    expect(githubUrl.origin + githubUrl.pathname).toBe(GITHUB_AUTHORIZE_URL);
    expect(githubUrl.searchParams.get('client_id')).toBe(env.GITHUB_CLIENT_ID);
    expect(githubUrl.searchParams.get('redirect_uri')).toBe(`${ORIGIN}/callback`);
    expect(githubUrl.searchParams.get('state')).toBeTruthy();
    expect(githubUrl.searchParams.get('state')).not.toBe('state-123');
    expect(githubUrl.searchParams.get('code_challenge_method')).toBe('S256');
    expect(githubUrl.searchParams.get('code_challenge')).toMatch(/^[\w-]{43}$/);
    expect(githubUrl.searchParams.get('scope')).toBe('');
    expect(githubUrl.searchParams.get('allow_signup')).toBe('false');
  });

  it('refuses a form without the browser cookie (CSRF)', async () => {
    const consent = await startConsent(await registerClient());
    const response = await submitConsent({ ...consent, cookie: '' });
    expect(response.status).toBe(400);
    expect(response.headers.get('Location')).toBeNull();
  });

  it('redirects back with access_denied when the owner denies', async () => {
    const consent = await startConsent(await registerClient());
    const response = await submitConsent(consent, 'deny');
    expect(response.status).toBe(302);
    const location = new URL(response.headers.get('Location') ?? '');
    expect(location.origin + location.pathname).toBe(REDIRECT_URI);
    expect(location.searchParams.get('error')).toBe('access_denied');
    expect(location.searchParams.get('state')).toBe('state-123');
  });

  it('is unavailable until the GitHub secrets are set', async () => {
    const clientId = await registerClient();
    for (const missing of [
      { GITHUB_CLIENT_ID: '' },
      { GITHUB_CLIENT_SECRET: '' },
      { ALLOWED_GITHUB_USER_ID: '' },
      { ALLOWED_GITHUB_USER_ID: 'owner-login' },
    ]) {
      const response = await call(`/authorize?client_id=${clientId}`, {}, missing);
      expect(response.status).toBe(503);
      expect(await response.text()).toContain('ALLOWED_GITHUB_USER_ID');
    }
  });
});

describe('GitHub callback', () => {
  it('refuses any GitHub account but the allowed one', async () => {
    const at = await toGitHub(await registerClient());
    const response = await returnFromGitHub(at, STRANGER_ID);
    expect(response.status).toBe(403);
    expect(response.headers.get('Location')).toBeNull();
    expect(await response.text()).toContain('stranger-login');
  });

  it('refuses a callback from another browser (state bound to the cookie)', async () => {
    const at = await toGitHub(await registerClient());
    const response = await returnFromGitHub({ ...at, cookie: '' });
    expect(response.status).toBe(400);
    expect(response.headers.get('Location')).toBeNull();
  });

  it('accepts each state only once', async () => {
    const at = await toGitHub(await registerClient());
    expect((await returnFromGitHub(at)).status).toBe(302);
    expect((await returnFromGitHub(at)).status).toBe(400);
  });

  it('refuses a made-up state', async () => {
    const at = await toGitHub(await registerClient());
    const response = await callback({ code: 'x', state: 'made-up' }, at.cookie);
    expect(response.status).toBe(400);
  });

  it('sends the client access_denied when the sign-in is cancelled on GitHub', async () => {
    const at = await toGitHub(await registerClient());
    const state = at.githubUrl.searchParams.get('state') ?? '';
    const response = await callback({ error: 'access_denied', state }, at.cookie);
    expect(response.status).toBe(302);
    const location = new URL(response.headers.get('Location') ?? '');
    expect(location.origin + location.pathname).toBe(REDIRECT_URI);
    expect(location.searchParams.get('error')).toBe('access_denied');
    expect(location.searchParams.get('state')).toBe('state-123');
  });

  it('shows an error page when GitHub rejects the code', async () => {
    const at = await toGitHub(await registerClient());
    const state = at.githubUrl.searchParams.get('state') ?? '';
    const response = await callback({ code: 'not-issued', state }, at.cookie);
    expect(response.status).toBe(502);
    expect(await response.text()).toContain('GitHub did not accept the sign-in');
  });
});

describe('several hostnames', () => {
  it('signs in on each hostname even when workerd reuses one env object', async () => {
    const shared = { ...env };
    const ctx = createExecutionContext();
    const fetchWith = (url: string, init?: RequestInit) =>
      worker.fetch(new Request(url, init) as Parameters<typeof worker.fetch>[0], shared, ctx);

    // A request on another hostname first (like a preview URL) …
    expect((await fetchWith('https://preview.example.workers.dev/')).status).toBe(200);
    // … must not break the authorization page on this one.
    const consent = await startConsent(await registerClient());
    const response = await fetchWith(`${ORIGIN}/authorize?${consent.query}`);
    await waitOnExecutionContext(ctx);
    expect(response.status).toBe(200);
  });
});

describe('tokens and MCP access', () => {
  it('completes the flow and serves MCP with the access token', async () => {
    const { tokens } = await signIn();
    expect(tokens.expires_in).toBe(3600);
    expect(tokens.refresh_token).toBeTruthy();

    const response = await listTools(tokens.access_token);
    expect(response.status).toBe(200);
    expect(await response.text()).toContain('garmin_get_day');
  });

  it('refreshes tokens', async () => {
    const { clientId, tokens } = await signIn();
    const response = await token({
      grant_type: 'refresh_token',
      refresh_token: tokens.refresh_token,
      client_id: clientId,
    });
    expect(response.status).toBe(200);
    const refreshed: Tokens = await response.json();
    expect((await listTools(refreshed.access_token)).status).toBe(200);
  });

  it('rejects a made-up token', async () => {
    expect((await listTools('owner:fake:token')).status).toBe(401);
  });

  it('stops serving a grant when ALLOWED_GITHUB_USER_ID changes', async () => {
    const { tokens } = await signIn();
    const other = { ALLOWED_GITHUB_USER_ID: String(STRANGER_ID) };
    expect((await listTools(tokens.access_token, other)).status).toBe(401);
  });

  it('signs everyone out when the GitHub client secret is rotated', async () => {
    const { clientId, tokens } = await signIn();
    const rotated = { GITHUB_CLIENT_SECRET: 'a brand new client secret' };

    expect((await listTools(tokens.access_token, rotated)).status).toBe(401);

    const refresh = await token(
      { grant_type: 'refresh_token', refresh_token: tokens.refresh_token, client_id: clientId },
      rotated,
    );
    expect(refresh.status).toBe(400);
    expect(await refresh.json()).toMatchObject({ error: 'invalid_grant' });

    // The grant is revoked, not just rejected: restoring the old secret doesn't revive it.
    const again = await token({
      grant_type: 'refresh_token',
      refresh_token: tokens.refresh_token,
      client_id: clientId,
    });
    expect(again.status).toBe(400);
  });
});
