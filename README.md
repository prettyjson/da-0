# The O Club

A private social network for military veterans, built around live voice rooms ("nets") and chat channels.

Every member is verified once through **VA.gov**. They sign in with email or Google, then approve sharing their service history from VA. That record becomes their profile: rank, branch, component, years, era, deployments, combat service and retirement. It also decides which rooms they can enter: officers only, Army only, combat veterans, Guard and Reserve, and so on. Anyone VA can't confirm goes on a waitlist.

## Architecture

```
┌──────────────────────────────────────────────────┐
│                   Client (Vite)                  │
│  index.html + app.js + voice.js + map.js         │
└──────────┬──────────────┬───────────────┬────────┘
           │ HTTP/WS      │ WebRTC        │ OAuth
           ▼              ▼               ▼
┌──────────────┐  ┌───────────────┐  ┌──────────────────┐
│  Express +   │  │  Cloudflare   │  │  Supabase Auth   │
│  WebSocket   │  │  Realtime SFU │  │  (email, Google) │
│  server.js   │  │  (voice)      │  ├──────────────────┤
└──────┬───────┘  └───────────────┘  │  VA.gov OAuth    │
       │                             │  service history │
       ▼                             └──────────────────┘
┌──────────────┐
│  SQLite      │
│  (Railway    │
│   volume)    │
└──────────────┘
```

### Key modules

| File | What it does |
|---|---|
| `server.js` | Express API and WebSocket hub. Every `/api` route needs a signed-in, VA-verified member, except config, `/api/me` and VA start. Handles channels, messages, nets, voice coordination, invites and the VA callback |
| `lib/auth.js` | Verifies Supabase access tokens. Local development uses `dev:<email>` tokens instead |
| `lib/va.js` | "Sign in with VA" (Authorization Code Grant) against the Veteran Service History and Eligibility API. The callback is bound to the starting browser by state plus an HttpOnly cookie. One VA identity backs one account, via an HMAC of the ICN |
| `lib/service-profile.js` | Turns the VA response into a profile: branch, component, pay grade → rank title and rank group, combat, retired, character of service, eras, deployments |
| `lib/audience.js` | Audience rules for channels and nets: `branches`, `rank_groups`, `components`, `eras` (any of), plus `combat`, `retired`, `honorable` flags (all must match) |
| `lib/va-fixtures.js` | Mock VA personas for local development |
| `app.js` | Client SPA: sign-in, VA verification and waitlist screens, chat, nets, profiles, audience pickers, member map |
| `voice.js` / `cloudflare-voice.js` | WebRTC client and server-side Cloudflare Realtime room management. Roles always come from the database |

## Verification and privacy

- **Received from VA:** service periods (branch, component, pay grade, dates, character of discharge, separation reason), deployments (country), the combat service indicator, and Title 38 veteran status.
- **Not available from VA:** MOS, unit, or awards. Rank title is derived from pay grade and branch.
- **Shown to other members:** rank, branch, component, years of service, era, combat service, retired or currently serving, and deployments.
- **Never shown to anyone else:** character of discharge and Title 38 status. Members can see their own, and audience rules can use it, e.g. an "honorable discharge" room.
- **Never received or stored:** SSN, medical or disability data, or the VA access token.

## Running locally

```bash
cp .env.example .env
npm install
npm run dev          # API on :3001
npx vite             # client on :5173 (proxies /api, /auth, /ws)
npm test             # profile mapping and audience rules
```

With no Supabase or VA keys, the app runs in development mode:

- Any email signs you in, and no email is sent.
- "Verify with VA.gov" opens a mock consent screen with seven personas, including no record (waitlist) and a general discharge.
- An empty database is seeded with demo members and conversations (`SEED_DEMO`).

Set `VA_REDIRECT_URI=http://localhost:5173/auth/va/callback` when testing through Vite.

## Going live

1. **VA sandbox keys.** Request Authorization Code Grant credentials for the Veteran Service History and Eligibility API on developer.va.gov. Register `https://<host>/auth/va/callback` as the redirect URI.
2. **Production access.** VA's process for production keys is a short form plus a demo of the sandbox integration.
3. **Supabase Auth.**
   - Enable email OTP and Google.
   - Set `SUPABASE_URL` and `SUPABASE_ANON_KEY`.
   - Set `SUPABASE_SERVICE_ROLE_KEY` so account deletion also removes the sign-in account.
4. **Railway.**
   - Mount a volume and set `DATABASE_PATH=/data/oclub.db`.
   - Set `IDENTITY_HASH_SECRET` to a long random value. Without it, VA verification stays disabled.
   - Set `SEED_DEMO=false`.
5. **Cloudflare Realtime.** Set `CF_APP_ID` and `CF_APP_SECRET` for voice.
6. **Policies.** Set `LEGAL_ENTITY_NAME`, `CONTACT_EMAIL` and `POLICY_EFFECTIVE_DATE`. These fill in `/privacy` and `/terms`, which VA reviews before granting production access. If you turn on Railway volume backups, keep only daily and weekly ones: the privacy policy promises backups are gone within 45 days.

In production the server refuses dev tokens and mock VA. It disables sign-in or verification when their keys are missing.

## Account deletion

- **On request:** members can delete their account from their profile, or from the verify and waitlist screens (`DELETE /api/me`). This removes every row that refers to them, the whole conversation for their DMs, and nets they hosted. With `SUPABASE_SERVICE_ROLE_KEY` set, it also removes their Supabase sign-in.
- **Dormant accounts:** accounts with no sign-in for 24 months are deleted by a daily sweep (`lib/account.js`).
- **Tests:** `test/account.test.js` fails if a new table that references `users` isn't covered.

## Feature flags

`FEATURE_CRYPTO=true` turns back on the treasury tab, points and leaderboard routes. The wallet, USDC dues and spend-permission code (`wallet.js`, `spend-permissions.js`, `jobs/`) is kept but is not wired into the v1 sign-in.

## License

MIT
