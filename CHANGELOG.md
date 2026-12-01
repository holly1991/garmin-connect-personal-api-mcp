# Changelog

All notable changes are documented here. The project follows
[Semantic Versioning](https://semver.org/).

## [Unreleased]

### Changed (this fork)

- Sign-in on Cloudflare is GitHub sign-in for one account (`ALLOWED_GITHUB_USER_ID`)
  instead of the owner passphrase. New secrets: `GITHUB_CLIENT_ID`,
  `GITHUB_CLIENT_SECRET`, `ALLOWED_GITHUB_USER_ID`; `OWNER_PASSPHRASE` and the login
  lockout are gone. Rotating `GITHUB_CLIENT_SECRET` signs out every app

### Fixed

- A cache write that fails (for example at Workers KV's daily write limit) no longer
  fails the tool call or makes dates fall back to UTC: the Garmin token and the profile
  time zone are used without being cached
- Requests to Garmin time out after 30 seconds instead of waiting without limit, so a
  stalled connection ends as a readable tool error
- `garmin_get_day` leaves out Garmin's "no data" values (a heart rate, respiration or
  calorie total of 0, a negative stress level) as the range tools already did, instead
  of returning them as readings

## [1.1.1] - 2026-11-05

### Added

- Project icon, also declared as the MCP server icon for clients that show one

## [1.1.0] - 2026-11-05

### Added

- Local server: run it with `npx` over stdio, with no Cloudflare account. See
  [docs/LOCAL.md](docs/LOCAL.md). Hosting on Cloudflare works as before.
- `auth` saves the Garmin key on a temporary local page, with `auth --terminal` for a
  hidden prompt or stdin and `auth --check` to test the key
- `doctor` checks the local setup
- [Setup guide for AI agents](docs/AGENT-SETUP.md), so a coding agent can do the setup
- The local server uses the same key file and `GARMIN_PERSONAL_API_KEY` variable as
  Garmin's own Personal API tools, and has no Cloudflare CPU limit on
  `garmin_get_activity_laps`

### Changed

- Published to npm as `@hannta/garmin-connect-personal-api-mcp`

## [1.0.0] - 2026-11-04

First public release.

### Added

- Read-only MCP server at `/mcp` (stateless Streamable HTTP) on Cloudflare Workers, with
  27 tools for the Garmin Connect Personal API:
  - Daily overview: `garmin_get_day`, `garmin_get_days`
  - Activities: `garmin_search_activities`, `garmin_get_activity`,
    `garmin_get_activity_streams`, `garmin_get_activity_laps`,
    `garmin_get_activity_workouts`
  - Sleep and HRV: `garmin_get_sleep`, `garmin_get_sleep_summaries`, `garmin_get_hrv`,
    `garmin_get_hrv_summaries`
  - Daily metrics: `garmin_get_daily_summaries`, `garmin_get_body_battery`,
    `garmin_get_stress`, `garmin_get_steps`, `garmin_get_heart_rate`, `garmin_get_spo2`
  - Body and profile: `garmin_get_weight`, `garmin_get_weight_goals`,
    `garmin_get_fitness_age`, `garmin_get_heart_rate_zones`, `garmin_get_profile`
  - Nutrition and wellness: `garmin_get_hydration`, `garmin_get_food_log`,
    `garmin_get_wellness_activities`
  - Menstrual tracking: `garmin_get_menstrual_cycle`, `garmin_get_menstrual_day`
- Metric output with the unit in every field name, and dates in the user's time zone
- Built-in FIT reader for per-lap and per-rep data, which never reads position fields
- OAuth 2.1 sign-in with `OWNER_PASSPHRASE`: dynamic client registration and Client ID
  Metadata Documents, 1-hour access tokens, 30-day sliding refresh, failed-sign-in
  lockout, and sign-out of all apps by changing the passphrase
- [Deployment guide](docs/DEPLOY.md), including a Deploy to Cloudflare button
- [Security policy](SECURITY.md)

### Known limitations

- `garmin_get_activity_laps` can exceed the Cloudflare free plan's CPU limit on long
  activities. See [Known limitations](docs/DEPLOY.md#known-limitations).
