<!-- exact:begin (exact new writes this block; bun exact.mjs update rewrites it) -->
# inventory-management: an Exact app

Run `bun exact.mjs --help` first to create `.exact/checkout`; set `EXACT=<checkout>` if needed.

`app.contract` is the view, `app.ts` the data module, `app.test.contract` the tests, `app.json`
the manifest: set `app.name` and `app.id` before building. The app uses Exact at
`.exact/checkout` by path (`EXACT` overrides it).

Start from the nearest pattern: `bun exact.mjs
pattern` lists them and `pattern <name>` writes one, tested. .exact/checkout/docs/start-here-site.md (a site) or
.exact/checkout/docs/start-here.md is the only required reading. `bun exact.mjs contract vocab <name>` answers a
name (none: the card); `bun exact.mjs docs <heading words>` a guide's
section. Run `bun exact.mjs verify` when the features work, and `verify ios|android` at the end for a
phone app. When an iPhone app is ready to try, run `bun exact.mjs share` and send its link;
repeat for each change the person should see. `bun exact.mjs help` lists the verbs, including
app.json's `"commands"`.
`bun exact.mjs update` refreshes files. Native verbs (`ios`, `mac`, `linux`, `android`, `windows`)
name their platform in app.json on first use and build in a generated workspace;
`update --without <platform>` stops shipping it.
`bun .exact/checkout/scripts/exact.mjs setup --check` names what a native build lacks (`--platform ios --device` for a phone's: `share`, `ios --device`).

Generated, so don't edit: `exact.mjs` and this block.

## Feedback (required)

When a doc was wrong or missing, a workaround was needed, something took several tries or a
command confused you, record it: `bun exact.mjs feedback note "<what happened>"`. It attaches
exact2's commit and the last exit code, never output or code. `bun exact.mjs feedback status` says
whether notes are sent and whether to keep a diary; under `never`, skip all of this.
<!-- exact:end -->

## This app

Consign (formerly Co-op Inventory): coffee stock at each store, on Turso. People sign in with email and password (Better Auth,
`src/server/auth.ts`; a 6-digit code sent by email sets a first or forgotten password) and belong to organizations (a vendor owns its products). The old shared
`TEAM_CODE` still works as Off By One for builds already on phones, until it is removed from EAS.
The repo root is the Exact app (`app.contract`, `app.ts`, `app.forma`, `app.test.contract`, `app.json`)
plus a small Expo project that only hosts it:

- `src/server/api.ts`: the REST API handler, shared by `server.ts` (local dev and Exact's tests) and
  Expo Hosting's `/api/*` (`src/app/api/[...path]+api.ts`). `src/server/db.ts` holds the tables both create.
- `src/app/index+api.ts`, `src/app/[page]+api.ts`: answer `/`, `/products` and `/stores` with Exact's
  `shell.html`. Add a new route in `routes nav` to `PAGES` in `src/server/page.ts` too.
- `app.config.json`: Expo's config (hosting and EAS). `app.json` is Exact's manifest, not Expo's.
- `scripts/build-web.sh`: builds the app into `public/`, which `expo export` ships beside `/api`.

Exact is not on npm: clone https://github.com/expo/exact, run `bun scripts/exact.mjs setup` there once,
and `exact.mjs` finds it beside this repository or through `EXACT=<checkout>`. Then run `bun exact.mjs --help`
(it links `.exact/checkout`) before `npm install`: package.json takes `@exact/background` from that checkout by path,
and the database client `server.ts` uses from npm.

- `TURSO_DATABASE_URL=… TURSO_AUTH_TOKEN=… BETTER_AUTH_SECRET=… ADMIN_EMAIL=… bun server.ts`: the API on 127.0.0.1:8787,
  on Turso. Without `RESEND_API_KEY` it prints password codes to its console. Every request needs
  `Authorization: Bearer <session token or team code>`.
- `bun exact.mjs web`: the app on 127.0.0.1:8765.
- `bun exact.mjs test web` / `verify`: the tests, on a scratch database where admin@example.com signs in with
  `test-password`, emailed codes are 123456, `/join/test-invite` joins Off By One, Test Market is a synced Clover store whose House Blend and Cold Brew carry Off By One's name (a stubbed catalog), roaster@example.com (also `test-password`) is Valley Roasters, with sales at Test Market in late February and March 2026, and the old team code is `test-code`
  (stop `server.ts` first).
- `bun test tools/`: the API on its own, on an in-memory database (`tools/` never makes Exact's build stale).
- `npx tsc --noEmit`, `npx tsc --noEmit -p tools` (the API tests, with Bun's types) and `npx expo lint .`: the typecheck and lint. Exact type-checks `app.ts` on
  every build. Run all of these before declaring a task done.

Where this app differs from Exact's templates on purpose: production's API is Expo Router routes on
Expo Hosting, on Turso (`server.ts` serves the same handler only for local dev and tests); the session
token is `state code persist`, not `secret.keep`, so phones on the old team code move to it without signing out. The screens mix the two:
Exact draws the fields, switches, flat lists (`listStyle="plain"`), list rows, dialogs and system text styles; the app draws its brand: buttons (`BrandButton`),
chips (`Chip`), status pills (`Level`), Stock's +/− counter, the web's tab row, each tab's title bar and the web's store dropdown. The counter stays painted on purpose: each tap is sent as +1 or −1,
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
