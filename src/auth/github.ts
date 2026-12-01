// GitHub sign-in for the owner. The consent form on /authorize sends the browser to GitHub;
// /callback exchanges the code (with PKCE) and accepts only the GitHub account whose numeric
// user ID is ALLOWED_GITHUB_USER_ID. The ID is used, not the login, because logins can be
// renamed and then claimed by someone else.
//
// Grants carry a fingerprint of GITHUB_CLIENT_SECRET, so rotating that secret signs out
// every connected app.

export const GITHUB_AUTHORIZE_URL = 'https://github.com/login/oauth/authorize';
export const GITHUB_TOKEN_URL = 'https://github.com/login/oauth/access_token';
export const GITHUB_USER_URL = 'https://api.github.com/user';

const REQUEST_TIMEOUT_MS = 10_000;
const USER_AGENT = 'garmin-connect-personal-api-mcp';

export interface GitHubConfig {
  clientId: string;
  clientSecret: string;
  allowedUserId: number;
}

export interface GitHubEnv {
  GITHUB_CLIENT_ID?: string;
  GITHUB_CLIENT_SECRET?: string;
  ALLOWED_GITHUB_USER_ID?: string;
}

export interface GitHubUser {
  id: number;
  login: string;
}

/** A sign-in failure whose message is safe to show on the page. */
export class GitHubSignInError extends Error {
  override name = 'GitHubSignInError';
}

/** The GitHub settings, or undefined until all three secrets are set and valid. */
export function githubConfig(env: GitHubEnv): GitHubConfig | undefined {
  const clientId = env.GITHUB_CLIENT_ID?.trim();
  const clientSecret = env.GITHUB_CLIENT_SECRET?.trim();
  const userId = env.ALLOWED_GITHUB_USER_ID?.trim() ?? '';
  if (!clientId || !clientSecret || !/^[1-9]\d{0,15}$/.test(userId)) return undefined;
  return { clientId, clientSecret, allowedUserId: Number(userId) };
}

function base64url(bytes: Uint8Array): string {
  return btoa(String.fromCharCode(...bytes))
    .replace(/\+/g, '-')
    .replace(/\//g, '_')
    .replace(/=+$/, '');
}

async function sha256(value: string): Promise<Uint8Array> {
  return new Uint8Array(await crypto.subtle.digest('SHA-256', new TextEncoder().encode(value)));
}

/** A PKCE verifier and its S256 challenge (RFC 7636). */
export async function createPkce(): Promise<{ verifier: string; challenge: string }> {
  const verifier = base64url(crypto.getRandomValues(new Uint8Array(32)));
  return { verifier, challenge: base64url(await sha256(verifier)) };
}

export function githubAuthorizeUrl(
  config: GitHubConfig,
  options: { redirectUri: string; state: string; codeChallenge: string },
): string {
  const url = new URL(GITHUB_AUTHORIZE_URL);
  url.search = new URLSearchParams({
    client_id: config.clientId,
    redirect_uri: options.redirectUri,
    state: options.state,
    // No scope: only the public profile (the user ID) is read.
    scope: '',
    allow_signup: 'false',
    code_challenge: options.codeChallenge,
    code_challenge_method: 'S256',
  }).toString();
  return url.toString();
}

/** Exchanges the callback's code for a token and returns who signed in. */
export async function githubUser(
  config: GitHubConfig,
  options: { code: string; redirectUri: string; codeVerifier: string },
  fetchImpl: typeof fetch = (input, init) => fetch(input, init),
): Promise<GitHubUser> {
  const tokenBody = await requestJson(fetchImpl, GITHUB_TOKEN_URL, {
    method: 'POST',
    headers: {
      Accept: 'application/json',
      'Content-Type': 'application/x-www-form-urlencoded',
      'User-Agent': USER_AGENT,
    },
    body: new URLSearchParams({
      client_id: config.clientId,
      client_secret: config.clientSecret,
      code: options.code,
      redirect_uri: options.redirectUri,
      code_verifier: options.codeVerifier,
    }),
  });
  const accessToken = (tokenBody as { access_token?: unknown } | null)?.access_token;
  if (typeof accessToken !== 'string' || accessToken === '') {
    // GitHub answers 200 with {"error": …} for a bad or reused code, or a wrong secret.
    throw new GitHubSignInError('GitHub did not accept the sign-in. Try again.');
  }

  const user = (await requestJson(fetchImpl, GITHUB_USER_URL, {
    headers: {
      Accept: 'application/vnd.github+json',
      Authorization: `Bearer ${accessToken}`,
      'User-Agent': USER_AGENT,
      'X-GitHub-Api-Version': '2022-11-28',
    },
  })) as { id?: unknown; login?: unknown } | null;
  if (typeof user?.id !== 'number' || typeof user.login !== 'string') {
    throw new GitHubSignInError('GitHub returned an unexpected profile.');
  }
  return { id: user.id, login: user.login };
}

async function requestJson(fetchImpl: typeof fetch, url: string, init: RequestInit) {
  let response: Response;
  let text: string;
  try {
    response = await fetchImpl(url, { ...init, signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS) });
    text = await response.text();
  } catch {
    throw new GitHubSignInError('Could not reach GitHub. Try again.');
  }
  if (!response.ok) {
    throw new GitHubSignInError(`GitHub answered HTTP ${response.status}. Try again.`);
  }
  try {
    return JSON.parse(text) as unknown;
  } catch {
    throw new GitHubSignInError('GitHub returned an unexpected response.');
  }
}

/** A short, non-reversible identifier of the client secret, stored in grant props. */
export async function grantFingerprint(clientSecret: string): Promise<string> {
  const digest = await sha256(`grant-fingerprint:${clientSecret}`);
  return Array.from(digest.slice(0, 16), (byte) => byte.toString(16).padStart(2, '0')).join('');
}
