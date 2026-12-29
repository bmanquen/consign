# inventory-management: an Exact 3 app

Exact is not on npm. Clone https://github.com/expo/exact, check out the commit `scripts/build-web.sh` pins
(`EXACT_COMMIT`), and install its CLI there with `bun install --frozen-lockfile && cargo install --locked --path cli`
(start.md in that clone covers the tools). Keep the clone: `exact` builds apps from its sources.

`app.contract` is the whole app (screens, state, and the API it calls in `api server`), `app.forma` its colours and
icons, `app.test.contract` the tests, `app.json` the manifest. There is no `app.ts`. The guides are in the clone's
`docs/site/pages/` (start.md, contract.md, testing.md); `exact explain <id>` explains a finding, and
`exact help` lists the verbs.

## This app

Consign (formerly Co-op Inventory): coffee stock at each store, on Turso. People sign in with email and password (Better Auth,
`src/server/auth.ts`; a 6-digit code sent by email sets a first or forgotten password) and belong to organizations (a vendor owns its products). The old shared
`TEAM_CODE` still works as Off By One for builds already on phones, until it is removed from EAS.
The repo root is the Exact app (`app.contract`, `app.forma`, `app.test.contract`, `app.json`)
plus a small Expo project that only hosts it:

- `src/server/api.ts`: the REST API handler, shared by `server.ts` (local dev and Exact's tests) and
  Expo Hosting's `/api/*` (`src/app/api/[...path]+api.ts`). `src/server/db.ts` holds the tables both create.
- `src/app/index+api.ts`, `src/app/[page]+api.ts`, `src/app/store/[id]+api.ts`, `src/app/join/[id]+api.ts`: answer each
  app page with the document Exact built for it, as the build's `routes.json` lists (`src/server/page.ts`). A new route
  in `routes nav` with more path segments needs a matching Expo route file too.
- `app.config.json`: Expo's config (hosting and EAS). `app.json` is Exact's manifest, not Expo's.
- `scripts/build-web.sh`: builds the app into `public/`, which `expo export` ships beside `/api`.

The app keeps its data on the device first: stores, products and each store's stock are `persist` state
(`keptStores`, `keptProducts`, `keptStock`), and every +/−, typed count and add waits in `outbox` until the server
takes it (POST `/changes`, by change ID, so a resend counts once). It needs no sync service.

- `TURSO_DATABASE_URL=… TURSO_AUTH_TOKEN=… BETTER_AUTH_SECRET=… ADMIN_EMAIL=… bun server.ts`: the API on 127.0.0.1:8787,
  on Turso. `DB=<file> bun server.ts` runs it on a scratch database instead, where admin@example.com signs in with
  `test-password`, emailed codes are 123456, `/join/test-invite` joins Off By One, Test Market is a synced Clover store,
  roaster@example.com (also `test-password`) is Valley Roasters with sales at Test Market in late February and March 2026,
  and the old team code is `test-code`. Without `RESEND_API_KEY` it prints password codes to its console. Every request
  needs `Authorization: Bearer <session token or team code>`.
- `exact dev web`: the app on 127.0.0.1:8765, calling the API at `API_BASE_URL` (set it in `.env.local`, such as
  `API_BASE_URL=http://127.0.0.1:8787`).
- `exact test` / `exact verify`: the app's tests, hostless. They never reach a server: each test answers the app's
  requests with `answer fetch` fixtures, taken from server.ts's replies on the scratch database above. When an endpoint's
  reply changes, update its fixtures.
- `exact check web app.contract` (then `ios`, `android`): the host checks.
- `bun test tools/`: the API on its own, on an in-memory database.
- `npx tsc --noEmit`, `npx tsc --noEmit -p tools` (the API tests, with Bun's types) and `npx expo lint .`: the typecheck
  and lint. Run all of these before declaring a task done.

Where this app differs from Exact's templates on purpose: production's API is Expo Router routes on
Expo Hosting, on Turso (`server.ts` serves the same handler only for local dev and tests); the session
token is `state code persist`, not `secret.keep`, so phones on the old team code move to it without signing out. The screens mix the two:
Exact draws the fields, switches, flat lists (`listStyle="plain"`), list rows, dialogs and system text styles; the app draws its brand: buttons (`BrandButton`),
chips (`Chip`), status pills (`Level`), Stock's +/− counter, the web's tab row, each tab's title bar and the store sheet. The counter stays painted on purpose: each tap is sent as +1 or −1,
which a platform stepper would turn into a typed count. Product and people rows show a Delete or Remove button on every host, since Exact 3's web refuses swipe actions; store rows don't, because Remove Store is on the store's page. The status pills are Exact's `Badge` with the app's tint and ink.

Don't change `app.id` in `app.json`: it is the iOS bundle ID registered with Apple for TestFlight and
the App Store (team Off By One LLC), and it can't change after an upload. (The web keeps the saved
team code under the page's origin, not `app.id`.)

## Expo (hosting only)

The Expo side is Expo Router API routes deployed to Expo Hosting with EAS; there are no React Native
screens and no Expo Go. Expo ships breaking changes every SDK release, so before touching an Expo or
EAS API, read the `expo` major version in `package.json` and fetch
`https://docs.expo.dev/versions/v<major>.0.0/` (or https://docs.expo.dev/llms.txt) instead of answering
from memory. Add packages with `npx expo install <package>`, and run EAS as `npx eas-cli@latest <command>`.
