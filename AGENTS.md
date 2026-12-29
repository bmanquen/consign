# inventory-management: an Exact 3 app

Exact is not on npm. Clone https://github.com/expo/exact beside this repository, check out the commit
`scripts/build-web.sh` pins (`EXACT_COMMIT`) and build its CLI there with `cargo build --locked -p exact-cli --bin exact` (and `cargo build --locked -p contract --features ts-imports` for `contract vocab`)
(and `bun install` once, for `exact test web`). Below, `exact` means `../exact/target/debug/exact`.

`app.contract` holds the screens and the data: its `api consign` and `api visitor` blocks call the server, and
waiting changes live in persisted state, so there is no `app.ts`. `app.forma` holds the colours and icons,
`app.test.contract` the tests and `app.json` the manifest. ../exact/docs/site/pages/start.md and contract.md are the
guides; `../exact/target/debug/contract vocab <name>` answers a name, and `exact explain <id>` a diagnostic.
`exact check web|ios|android app.contract` checks one host. `exact migrate` ported this app from Exact 2.

## This app

Consign (formerly Co-op Inventory): coffee stock at each store, on Turso. People sign in with email and password (Better Auth,
`src/server/auth.ts`; a 6-digit code sent by email sets a first or forgotten password) and belong to organizations (a vendor owns its products). The old shared
`TEAM_CODE` still works as Off By One for builds already on phones, until it is removed from EAS.
The repo root is the Exact app (`app.contract`, `app.forma`, `app.test.contract`, `app.json`)
plus a small Expo project that only hosts it:

- `src/server/api.ts`: the REST API handler, shared by `server.ts` (local dev) and
  Expo Hosting's `/api/*` (`src/app/api/[...path]+api.ts`). `src/server/db.ts` holds the tables both create.
- `src/app/index+api.ts`, `src/app/[page]+api.ts`: answer `/`, `/products` and `/stores` with Exact's
  `shell.html`. Add a new route in `routes nav` to `PAGES` in `src/server/page.ts` too.
- `app.config.json`: Expo's config (hosting and EAS). `app.json` is Exact's manifest, not Expo's.
- `scripts/build-web.sh`: builds the app into `public/`, which `expo export` ships beside `/api`.

`npm install` installs the Expo host and the database client `server.ts` uses; nothing comes from the Exact checkout.

- `TURSO_DATABASE_URL=… TURSO_AUTH_TOKEN=… BETTER_AUTH_SECRET=… ADMIN_EMAIL=… bun server.ts`: the API on 127.0.0.1:8787,
  on Turso. Without `RESEND_API_KEY` it prints password codes to its console. Every request needs
  `Authorization: Bearer <session token or team code>`.
- `npm run web`: the app on 127.0.0.1:8765 (`exact dev web`), calling `server.ts` at `API_BASE_URL` (127.0.0.1:8787).
- `scripts/test.sh`: the app's tests, which answer every request with fixtures (`answer fetch`), so no server runs:
  `app.test.contract` hostless, as iOS and Android, and in Chrome (set `CHROME` to it); `tests/hostless` (typing
  that a browser field rewrites), `tests/native` (swipe actions) and `tests/web` (browser-only rows). Change IDs in
  tests are `0-0-<n>`. `exact verify` refuses this app (it needs a host), so these are the gate.
- `bun test tools/`: the API on its own, on an in-memory database (`tools/` never makes Exact's build stale).
- `npx tsc --noEmit`, `npx tsc --noEmit -p tools` (the API tests, with Bun's types) and `npx expo lint .`: the typecheck and lint.
  Run all of these before declaring a task done.

Where this app differs from Exact's templates on purpose: production's API is Expo Router routes on
Expo Hosting, on Turso (`server.ts` serves the same handler only for local dev and tests); the session
token is `state code persist`, not `secret.keep`, so phones on the old team code move to it without signing out. The screens mix the two:
Exact draws the fields, switches, flat lists (`listStyle="plain"`), list rows, dialogs and system text styles; the app draws its brand: buttons (`BrandButton`),
chips (`Chip`), Stock's +/− counter, the web's tab row, each tab's title bar (`navigationBar="none"`, so iOS keeps it) and the web's store dropdown. Status pills (`Level`) and the Stores tab's count are Exact's `Badge` in the app's tones; iOS draws that tab count as UIKit's own red badge. The counter stays painted on purpose: each tap is sent as +1 or −1,
which a platform stepper would turn into a typed count. On the web, product and people rows show a Delete or Remove button, since a swipe has no mouse equivalent; store rows don't, because Remove Store is on the store's page.

Don't change `app.id` in `app.json`: it is the iOS bundle ID registered with Apple for TestFlight and
the App Store (team Off By One LLC), and it can't change after an upload. (The web keeps the saved
team code under the page's origin, not `app.id`.)

## Expo (hosting only)

The Expo side is Expo Router API routes deployed to Expo Hosting with EAS; there are no React Native
screens and no Expo Go. Expo ships breaking changes every SDK release, so before touching an Expo or
EAS API, read the `expo` major version in `package.json` and fetch
`https://docs.expo.dev/versions/v<major>.0.0/` (or https://docs.expo.dev/llms.txt) instead of answering
from memory. Add packages with `npx expo install <package>`, and run EAS as `npx eas-cli@latest <command>`.
