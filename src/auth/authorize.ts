// /authorize and /callback: the owner approves the client, then signs in with GitHub.
// GET /authorize shows the consent page; POST /authorize either denies, or sends the browser
// to GitHub. GET /callback finishes the GitHub sign-in and completes the OAuth authorization
// only for the GitHub account in ALLOWED_GITHUB_USER_ID.
//
// The library's consent and upstream helpers keep the request server-side and bind each step
// to this browser with a cookie (CSRF), so the form and GitHub's `state` carry only one-time
// handles.

import {
  AuthorizationError,
  CimdFetchError,
  authorizationErrorRedirect,
  type OAuthHelpers,
} from '@cloudflare/workers-oauth-provider';
import {
  GitHubSignInError,
  createPkce,
  githubAuthorizeUrl,
  githubConfig,
  githubUser,
  grantFingerprint,
  type GitHubConfig,
} from './github';
import { loginPage, messagePage, securityHeaders } from './page';

export const CALLBACK_ROUTE = '/callback';

/** What a grant carries; checked on every MCP request and refresh. */
export interface GrantProps {
  githubUserId: number;
  /** Fingerprint of GITHUB_CLIENT_SECRET at sign-in; rotating the secret ends the grant. */
  secretFingerprint: string;
}

/** Saved with the upstream request and returned at the callback. */
interface UpstreamData {
  verifier: string;
}

type AuthEnv = Env & { OAUTH_PROVIDER: OAuthHelpers };

function page(html: string, status = 200, headers?: Headers): Response {
  return new Response(html, { status, headers: securityHeaders(headers) });
}

function redirect(location: string, headers: Headers): Response {
  const out = new Headers(headers);
  out.set('Location', location);
  return new Response(null, { status: 302, headers: out });
}

function formText(form: FormData, name: string): string {
  const value = form.get(name);
  return typeof value === 'string' ? value : '';
}

function callbackUrl(request: Request): string {
  return `${new URL(request.url).origin}${CALLBACK_ROUTE}`;
}

/** Runs an auth step with GitHub configured, turning expected failures into pages. */
async function withAuth(
  env: AuthEnv,
  step: (config: GitHubConfig) => Promise<Response>,
): Promise<Response> {
  const config = githubConfig(env);
  if (!config) {
    return page(
      messagePage(
        'Sign-in is not set up',
        'Set the GITHUB_CLIENT_ID, GITHUB_CLIENT_SECRET and ALLOWED_GITHUB_USER_ID secrets and try again.',
      ),
      503,
    );
  }
  try {
    return await step(config);
  } catch (error) {
    if (error instanceof AuthorizationError && error.redirectTo) {
      return Response.redirect(error.redirectTo, 302);
    }
    if (error instanceof AuthorizationError) {
      return page(messagePage('Sign-in failed', error.description), 400);
    }
    if (error instanceof CimdFetchError) {
      return page(messagePage('Sign-in failed', 'This app could not be verified.'), 400);
    }
    if (error instanceof GitHubSignInError) {
      return page(messagePage('Sign-in failed', error.message), 502);
    }
    throw error;
  }
}

export function handleAuthorize(request: Request, env: AuthEnv): Promise<Response> {
  return withAuth(env, async (config) => {
    if (request.method === 'GET') return showConsent(request, env);
    if (request.method === 'POST') return submitConsent(request, env, config);
    return new Response('Method not allowed\n', { status: 405, headers: { Allow: 'GET, POST' } });
  });
}

async function showConsent(request: Request, env: AuthEnv): Promise<Response> {
  const oauth = env.OAUTH_PROVIDER;
  const authRequest = await oauth.parseAuthRequest(request);
  const details = await oauth.describeConsent(authRequest);
  const consent = await oauth.beginConsent(authRequest);
  return page(loginPage({ details, handle: consent.handle }), 200, consent.headers);
}

async function submitConsent(
  request: Request,
  env: AuthEnv,
  config: GitHubConfig,
): Promise<Response> {
  const oauth = env.OAUTH_PROVIDER;
  const form = await request.formData();
  const handle = formText(form, 'handle');

  if (form.get('decision') !== 'approve') {
    const denied = await oauth.denyConsent(request, handle);
    return redirect(denied.redirectTo, denied.headers);
  }

  const approved = await oauth.approveConsent(request, handle);
  const pkce = await createPkce();
  const upstream = await oauth.beginUpstream(approved.request, {
    data: { verifier: pkce.verifier } satisfies UpstreamData,
    headers: approved.headers,
  });
  const location = githubAuthorizeUrl(config, {
    redirectUri: callbackUrl(request),
    state: upstream.state,
    codeChallenge: pkce.challenge,
  });
  return redirect(location, upstream.headers);
}

export function handleCallback(request: Request, env: AuthEnv): Promise<Response> {
  return withAuth(env, async (config) => {
    if (request.method !== 'GET') {
      return new Response('Method not allowed\n', { status: 405, headers: { Allow: 'GET' } });
    }
    const oauth = env.OAUTH_PROVIDER;
    const resumed = await oauth.finishUpstream<UpstreamData>(request);
    const code = new URL(request.url).searchParams.get('code');
    if (!code) {
      // Cancelled or refused on GitHub: send the client its error.
      const location = authorizationErrorRedirect(
        resumed.request,
        'access_denied',
        'GitHub sign-in was cancelled.',
      );
      return redirect(location, resumed.headers);
    }

    const user = await githubUser(config, {
      code,
      redirectUri: callbackUrl(request),
      codeVerifier: resumed.data.verifier,
    });
    if (user.id !== config.allowedUserId) {
      console.warn('Sign-in refused for GitHub user ID', user.id);
      return page(
        messagePage(
          'Not allowed',
          `The GitHub account ${user.login} can't use this server. Sign in with the account that owns it.`,
        ),
        403,
        resumed.headers,
      );
    }

    const props: GrantProps = {
      githubUserId: user.id,
      secretFingerprint: await grantFingerprint(config.clientSecret),
    };
    const { redirectTo } = await oauth.completeAuthorization({
      request: resumed.request,
      userId: `github-${user.id}`,
      metadata: { label: user.login },
      scope: resumed.request.scope,
      props,
    });
    return redirect(redirectTo, resumed.headers);
  });
}
