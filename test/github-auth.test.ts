import { describe, expect, it } from 'vitest';
import {
  GITHUB_TOKEN_URL,
  GITHUB_USER_URL,
  GitHubSignInError,
  githubConfig,
  githubUser,
  grantFingerprint,
} from '../src/auth/github';

const config = { clientId: 'id', clientSecret: 'secret', allowedUserId: 42 };
const exchange = { code: 'c', redirectUri: 'https://w.example/callback', codeVerifier: 'v' };

function json(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), { status });
}

describe('githubConfig', () => {
  const full = {
    GITHUB_CLIENT_ID: ' id ',
    GITHUB_CLIENT_SECRET: 'secret',
    ALLOWED_GITHUB_USER_ID: '42',
  };

  it('reads and trims the three secrets', () => {
    expect(githubConfig(full)).toEqual(config);
  });

  it('is undefined while any secret is missing', () => {
    expect(githubConfig({})).toBeUndefined();
    expect(githubConfig({ ...full, GITHUB_CLIENT_ID: '' })).toBeUndefined();
    expect(githubConfig({ ...full, GITHUB_CLIENT_SECRET: '  ' })).toBeUndefined();
    expect(githubConfig({ ...full, ALLOWED_GITHUB_USER_ID: undefined })).toBeUndefined();
  });

  it('accepts only a numeric user ID, never a login', () => {
    for (const id of ['holly1991', '0', '-1', '4.2', '42abc', '']) {
      expect(githubConfig({ ...full, ALLOWED_GITHUB_USER_ID: id })).toBeUndefined();
    }
  });
});

describe('githubUser', () => {
  it('exchanges the code with the secret and verifier, then reads the user', async () => {
    const calls: Request[] = [];
    const user = await githubUser(config, exchange, (input, init) => {
      const request = new Request(input, init);
      calls.push(request.clone());
      if (request.url === GITHUB_TOKEN_URL) return Promise.resolve(json({ access_token: 'gho_x' }));
      return Promise.resolve(json({ id: 42, login: 'me', email: 'not-used@example.com' }));
    });

    expect(user).toEqual({ id: 42, login: 'me' });
    const [tokenCall, userCall] = calls;
    expect(tokenCall?.method).toBe('POST');
    const form = new URLSearchParams(await tokenCall?.text());
    expect(Object.fromEntries(form)).toEqual({
      client_id: 'id',
      client_secret: 'secret',
      code: 'c',
      redirect_uri: 'https://w.example/callback',
      code_verifier: 'v',
    });
    expect(userCall?.url).toBe(GITHUB_USER_URL);
    expect(userCall?.headers.get('authorization')).toBe('Bearer gho_x');
    expect(userCall?.headers.get('user-agent')).toBeTruthy();
  });

  it('fails readably when GitHub refuses the code', async () => {
    const result = githubUser(config, exchange, () =>
      Promise.resolve(json({ error: 'bad_verification_code' })),
    );
    await expect(result).rejects.toThrow(GitHubSignInError);
    await expect(result).rejects.toThrow('GitHub did not accept the sign-in');
  });

  it('fails readably on HTTP errors, network errors and odd profiles', async () => {
    await expect(
      githubUser(config, exchange, () => Promise.resolve(json({}, 500))),
    ).rejects.toThrow('HTTP 500');
    await expect(
      githubUser(config, exchange, () => {
        return Promise.reject(new TypeError('network down'));
      }),
    ).rejects.toThrow('Could not reach GitHub');
    await expect(
      githubUser(config, exchange, (input) =>
        Promise.resolve(
          new Request(input).url === GITHUB_TOKEN_URL
            ? json({ access_token: 't' })
            : json({ id: '42', login: 'me' }),
        ),
      ),
    ).rejects.toThrow('unexpected profile');
  });

  it('never puts the client secret in an error message', async () => {
    const error = await githubUser(config, exchange, () => Promise.resolve(json({}, 401))).catch(
      (e: unknown) => e,
    );
    expect(String(error)).not.toContain('secret');
  });
});

describe('grantFingerprint', () => {
  it('changes with the secret and never contains it', async () => {
    const a = await grantFingerprint('secret-one');
    expect(a).toMatch(/^[0-9a-f]{32}$/);
    expect(await grantFingerprint('secret-one')).toBe(a);
    expect(await grantFingerprint('secret-two')).not.toBe(a);
    expect(a).not.toContain('secret');
  });
});
