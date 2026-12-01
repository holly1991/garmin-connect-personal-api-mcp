# Deploying

This guide puts the server on your own Cloudflare account and connects it to an MCP
client. It takes about ten minutes and fits in the Workers **free plan**, apart from one
[known limitation](#known-limitations). To run it on your own computer instead, see
[LOCAL.md](LOCAL.md).

You need:

- A Garmin Connect Personal API key
- A Cloudflare account (free)
- Node.js 24+ and a clone of this repository
- An MCP client that supports remote servers with OAuth, e.g. a Claude plan with custom
  connectors

## 1. Sign in to Cloudflare

```bash
npm install
npx wrangler login
```

This opens a browser page where you allow Wrangler to manage Workers on your account.

## 2. Deploy

```bash
npx wrangler deploy
```

The first deploy creates the two KV namespaces (`OAUTH_KV`, `GARMIN_KV`) for you and
prints the Worker's URL, e.g. `https://garmin-connect-personal-api-mcp.<subdomain>.workers.dev`.
The KV IDs are not written to `wrangler.jsonc`; later deploys keep the namespaces
already bound to the Worker.

## 3. Set the secrets

Sign-in goes through GitHub, and only one GitHub account (yours) is let in. First create
a GitHub OAuth App at <https://github.com/settings/applications/new>:

- **Homepage URL:** `https://<your-worker>`
- **Redirect URI** (callback URL): `https://<your-worker>/callback`
- Leave wildcard matching and Device Flow off.

Click **Register application**, then **Generate a new client secret**.

Then set the secrets. Each command prompts for the value without echoing it:

```bash
npx wrangler secret put GARMIN_API_KEY          # Garmin Connect → Personal API Key
npx wrangler secret put GITHUB_CLIENT_ID        # from the OAuth App page
npx wrangler secret put GITHUB_CLIENT_SECRET    # the client secret you just generated
npx wrangler secret put ALLOWED_GITHUB_USER_ID  # your numeric ID: gh api user --jq .id
```

`ALLOWED_GITHUB_USER_ID` is the numeric ID, not the login: logins can be renamed and
claimed by someone else. Until all GitHub secrets are set, the sign-in page says sign-in
isn't configured; until the Garmin key is set, Garmin tools return a setup error.

## 4. Check it

```bash
curl -i -X POST https://<your-worker>/mcp
```

Expect `401` with a `WWW-Authenticate` header pointing at
`/.well-known/oauth-protected-resource/mcp`. That means sign-in is required, as it
should be.

## 5. Connect a client

### Claude

1. In Claude (web or desktop), open **Settings → Connectors → Add custom connector**.
2. Name it, e.g. "Garmin", and enter the URL ending in `/mcp`:
   `https://<your-worker>/mcp`. Leave the advanced OAuth settings empty; Claude
   registers itself.
3. Click **Connect**. The server's sign-in page opens and shows that Claude is asking.
   Check that access goes to `claude.ai`, click **Allow and sign in with GitHub**, and
   approve on GitHub (only the first time).

The connector then works in the Claude mobile apps too. Turn it on in a chat from the
tools menu and ask, for example, "How did I sleep last night, and how was my run?"

### Other MCP clients

Add a remote MCP server with the URL `https://<your-worker>/mcp` (Streamable HTTP). The
client needs OAuth support: it registers itself, opens the server's sign-in page, and
you sign in with GitHub.

## Known limitations

**Laps on the free plan.** `garmin_get_activity_laps` reads the activity's FIT file, which
uses more CPU than the other tools. On the free plan a long activity can go over the
10 ms CPU limit, and that call then fails with a connector error (Cloudflare error 1102).
A marathon's file took 3–7 ms on a laptop, but this hasn't been measured on Cloudflare.
Every other tool is unaffected. If you hit this, switch the account to Workers Paid
($5/month); no code changes are needed. The [local server](LOCAL.md) has no such limit.

Each file is read once, and the laps (never the file) are cached in KV for 30 days.

## Updating

```bash
git pull
npm ci
npx wrangler deploy
```

Secrets, KV data and connected apps survive deploys.

## Operating

- **Logs:** `npx wrangler tail` streams requests and errors live. The API key,
  tokens and GitHub client secret are never logged. Refused sign-ins log the GitHub user
  ID that tried.
- **CPU limit (free plan):** to check whether calls hit the free plan's CPU limit, open
  the Worker in the Cloudflare dashboard → **Metrics** and look for **Exceeded CPU Time
  Limits**, or run `npx wrangler tail --format json` and look for
  `"outcome": "exceededCpu"`. Clients show these failures as a connector error
  (Cloudflare error 1102). If they appear, switch the account to Workers Paid
  ($5/month); no code changes needed.
- **Sign out every app:** on the GitHub OAuth App page, generate a new client secret,
  run `npx wrangler secret put GITHUB_CLIENT_SECRET` with it, then delete the old secret
  on GitHub. Grants carry a fingerprint of the secret, so each app needs to connect
  again.
- **Rotate the Garmin key:** `npx wrangler secret put GARMIN_API_KEY`. The Garmin token
  cache is keyed by the API key, so the new key takes effect on the next request.
- **Time zone:** dates follow the Garmin profile's time zone. To override, add
  `"vars": { "TIMEZONE": "Europe/Helsinki" }` to `wrangler.jsonc` and deploy (vars set
  only in the dashboard are removed by the next deploy).

## Removing

```bash
npx wrangler delete
```

Then delete the two KV namespaces under **Storage & Databases → Workers KV** in the
Cloudflare dashboard, and remove the connector from your MCP client.
