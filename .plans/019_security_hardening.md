# 019 — Security hardening (review of 2026-11-25)

Status: **items 1, 3, 4, 5 and 7 deployed 2026-11-25 (Worker `2e9a0a11`, Pages
`f01f2574` master and `93979b33` main). Item 2 done; see the landed-work log
for its deploy.**

## 1. Wrong guesses wait — done

A room token is the password's blake3 digest, so likely passwords can be hashed
offline and tried online at three doors: `/admin/login`, a Bearer token at
`/admin/*`, and a token at any room (REST, websocket, integration API). Before
this, none of them limited anything.

- Policy: `ontime_core::guard` (26 tests in `tests/guard_tests.rs`). A client
  is counted under its keys (`CF-Connecting-IP`): an IPv4 address, or an IPv6
  /64 **and** its /48, which may fail 16 times as often, so one site cycling
  through its 65,536 /64s shares one count. Per key: 10 free failures, then
  a wait of 1 s that doubles per failure up to 15 min (about 100 guesses a
  day). Forgotten after an hour without failures. A success does not reset
  the count, so a person on the same network cannot hand a guesser a fresh
  allowance. While any key is locked, **every** request carrying a token is
  refused with `429` + `Retry-After`, the right one too, or the lock would
  hide nothing.
- **The same wrong token again counts once** (the last 8 distinct guesses are
  kept per key, as 64-bit fingerprints). Without this, screens left open
  behind one venue's address after a password change, all retrying the old
  token, would lock the whole venue out during a show.
- At most 4,096 keys. Forgotten ones are swept only when the table is full,
  then the quietest **unlocked** key goes, so a flood of fresh addresses
  cannot push a lock out (found by mutation testing, item 7).
- A room (`room.rs::fetch`) checks before handling and counts after: a `401`
  or `403` whose token is neither the room's nor the master's
  (`api::is_known_token`). A stale token in an open room is let in, so it is
  never counted; guessing the master token at an open room's admin-only
  routes is refused, so it is.
- The admin routes run in the stateless Worker, so they ask the registry
  instance (`POST /registry/guard`, `guard_host.rs`). Only the attempt's
  fingerprint is sent, never the password. One extra registry call per admin
  request; admin traffic is small.
- `tests/e2e/guard.mjs` (needs ADMIN_PASSWORD, local only, as it fakes client
  addresses): all three doors, the right answer refused while locked,
  recovery after the wait, clients counted apart, right answers never
  counted, a stale token retried counted once, an open room's stale token not
  counted. The full `run.sh` still
  passes, as do the five admin suites.

Not covered, by choice:

- **Many IPv4 addresses or many /48s** (a botnet) each get their own allowance. A count per
  room across all clients would let anyone lock a room's real users out
  with junk tokens, which is worse.
- **The native server** (`apps/server-native`) is a LAN install and does not
  use the guard yet. The policy is in the core, so it can be added when the
  native server faces the internet.
- **Eviction** hands out a fresh allowance, but a guesser keeps the instance
  alive with its own requests.

## 2. Random room tokens — done (argon2 dropped, on reading the code)

The review proposed argon2 for the stored password and a separate random
token. Reading the code changed that:

- **No room password is ever checked again.** There is no page that asks
  for it: it is typed once, turned into the token, and everyone after uses a
  link carrying `?token=`. An argon2 verifier would guard nothing, and would
  cost CPU the free tier does not have.
- **The token has to stay readable.** `/data/session/url` builds share links
  for owners and the admin with it, so keeping only its digest would break
  them.

What was done instead: locking a room makes a **random** token
(`project::fresh_room_token`, 244 bits from the crypto RNG, 64 hex like the
old ones). The password is not kept and nothing is derived from it, so no
list of likely passwords gets anyone closer. That ends online and offline
guessing, which was the real risk; the guard (item 1) stays as a second line.

- `POST /data/session/password`: `{ lock: true }` from our client, and
  `{ password }` from upstream's still locks; `{ password: null }` reopens.
  Locking a locked room makes a new token and retires the old one.
- The client's Room access panel has no password field any more: **Lock
  room**, **Make a new link** (asks first, as every shared link stops
  working), **Unlock room**.
- **Migration: none needed.** A room locked before (raknong among them)
  keeps its token and every link made with it. It gets a random token only
  when someone holding the link, an owner or the admin presses *Make a new
  link*. Best done between events.
- The master token is unchanged: the digest of `SESSION_PASSWORD`, a secret
  kept in the Worker, not in storage.
- Accepted: the token is stored as it is (share links need it). DO storage
  is only reachable through our code, and backups (`/data/db/download`) strip
  it.
- `tests/room_token_tests.rs` (8 tests): random and distinct tokens, the
  same password twice gives two tokens, a password's digest no longer opens
  the room, a new link retires the old, an old room keeps its link, share
  links carry the new token. All e2e suites and the 520 client tests pass.

## 3. Security headers on Pages — done

`apps/client/public/_headers`, copied into the build by Vite:

- Every page: `X-Content-Type-Options: nosniff`, `Referrer-Policy:
  no-referrer` (share links carry `?token=`), a `Permissions-Policy` turning
  off camera, microphone, location, payment and USB.
- Nothing may frame a page (`X-Frame-Options: DENY`, CSP `frame-ancestors
  'none'`, plus `object-src 'none'; base-uri 'self'`), except the read-only
  views people embed on purpose: `/timer`, `/countdown`, `/backstage`,
  `/studio`, `/timeline`, `/info`, `/teleprompter`. An allow-list, because an
  unknown path redirects inside the app and could otherwise frame the editor.
- No `script-src`: `index.html` has an inline script for old browsers and the
  editor injects the operator's custom CSS. Nothing renders a person's HTML.
- Checked on a local `wrangler pages dev build`: each path gets the expected
  headers, and the wasm, scripts, service worker and manifest are served with
  the right types, so `nosniff` blocks none of them.
- Known gap: a framed viewer can navigate inside the app to a control page.
  Browsers partition a framed page's storage, so it holds no room token or
  session there, and an open room can be edited without framing at all.

## 5. `cargo deny` in CI — done

- `deny.toml` at the root, `.github/workflows/audit_rust.yml` runs it for each
  of the four crates (they are not one workspace): on push and pull request
  when a manifest or lockfile changes, and every Monday, because a new
  advisory arrives without any change here.
- Checks: vulnerabilities and yanked crates fail; licences must be on the
  allow-list (all GPL-3.0-compatible); crates only from crates.io; no
  wildcard versions. Our four crates now say `license = "GPL-3.0-or-later"`
  (as `LICENSE.md`) and `publish = false`.
- What the first run found, and what was done:
  - **`url` 2.5.8 in the Worker** (RUSTSEC-2026-0592, a stack overflow in
    `Url::origin()` on nested `blob:` URLs): updated to 2.5.9.
  - **`tokio` 1.53.1** (RUSTSEC-2026-0386, unsound `AsyncFd` constructors,
    not used by us): updated to 1.54.1 in all three lockfiles.
  - **`chrono` is unmaintained** (RUSTSEC-2026-0543, no fix exists):
    ignored with a reason. See item 9.

## 4. Weekly upstream check — done

`.github/workflows/upstream_watch.yml`, Mondays and by hand: fetches upstream
master, runs `scripts/upstream-oracle/generate.sh` over it and then the
ontime-core tests. The tests decide, not a diff: `rundown_edits.json` comes
out different on every run (upstream makes random ids when it clones or adds
an event), and the tests still pass on it. Checked locally on 2026-11-25:
the fixtures were made from upstream `0ca4d79b2`, which is still upstream
master, and a fresh generation passes every test.

The repository has issues turned off, so the job does not open one: a
failed scheduled run is emailed to whoever last edited the workflow, and the
run summary names both upstream commits, with a compare link. Nothing is
committed back. The fixtures are made-up cases, so this is safe on the
public repository.

## 7. Mutation testing — done for the code that decides who gets in

`scripts/mutants.sh` runs `cargo-mutants` over `guard.rs`, `api/access.rs`,
`identity.rs`, `directory.rs` and the token helpers in `project.rs`, into
numbered reports under `target/mutants/`. It runs **in place** (some core
tests read files from outside the crate), so nothing that uses ontime-core
may be built, tested or deployed while it runs.

What it found, all fixed with tests:

- `api/access.rs`: 24 of 24 caught. No gap.
- `guard.rs`, first version: 18 of 46 missed. The memory-bound test held
  even with `len()` returning 0, and nothing tested eviction. Writing those
  tests showed a **real hole**: a flood of fresh addresses evicted the
  quietest key, which could be a guesser's own lock. Eviction now drops
  unlocked keys first. A dead clause (a locked key is never quiet) was
  removed, and the compiler now enforces why it is dead. 0 missed now, apart
  from 4 mutants that time out (an endless loop is caught too).
- `project.rs::token_matches`: `acc | (a ^ b)` → `acc ^ (a ^ b)` survived,
  which accepts a token whose differences cancel out. Now tested.
- `identity.rs` / `directory.rs`: 21 missed. The ones that mattered: nothing
  checked that "sign out everywhere" reports a change (the registry would
  then not store it), that revoking keeps other people's invites, that
  pruning runs on a write, or the invite and session lifetimes.
  `tests/identity_policy_tests.rs` (12 tests) covers them. Rerun: 162
  mutants, 142 caught, 9 missed. Left alone: 8 in `device_label` (how a
  device is named on the admin page, cosmetic) and 1 equivalent mutant
  (`directory.rs` team guard: with neither owners nor operators the branch
  loops over nothing and hands on to the same `registry::handle`).
- Token helpers: 10 of 10 caught after the new test.

## 9. Replace chrono — deferred

chrono is unmaintained. ontime-core, server-native and server-rs use it in
four files, but `worker` 0.4 depends on it too, so dropping it means moving
to `jiff` and to a newer `worker` together. Nothing is broken today; remove
the ignore in `deny.toml` when this is done.

Checked 2026-11-25: the newest `worker`, 0.9.0, still depends on chrono, and
not as an optional dependency, so the crate stays in the Worker build whatever
we do. Moving our four files to `jiff` would not let us remove the
`deny.toml` ignore. Blocked on upstream `worker`; look again when a release
makes chrono optional.

Checked again 2026-11-30 (crates.io API): 0.9.0 (2026-11-11) is still the
newest, chrono is still a required dependency (only `chrono-tz` is optional,
behind `timezone`). Still blocked.

## 10. Dependabot's npm alerts — triaged, low priority

GitHub listed 8 on 2026-11-25, all npm, none in what is deployed:

- `xlsx` (4, high, no fixed release on npm): only in `apps/server`, the
  upstream TypeScript server, which is never deployed (and must not be run
  locally, as it writes to the desktop app's data). The client bundle has
  only the word `.xlsx` in file names; our spreadsheet import is calamine,
  in Rust.
- `minimatch`, `glob`, `uuid`, `esbuild` (medium): build and dev tooling in
  `pnpm-lock.yaml`. `esbuild`'s advisory is about its dev server, which we do
  not use (the upstream oracle only bundles with it).

2026-11-25, `pnpm audit` filtered to what we build (not `apps/server`, not
`apps/electron`, both upstream and never deployed by us) left only `glob`
and `minimatch`:

- via `rimraf` (root dev script): fixed by the catalog bump 6.0.1 → 6.1.4
  (glob ^14). Client build and 520 tests pass.
- via `@sentry/vite-plugin` 5.4.0 → `@sentry/bundler-plugins` 10.x (glob 13,
  every 10.x release): left. The plugin only runs when `SENTRY_AUTH_TOKEN`
  is set, which our builds never do; the advisories (AbortSignal timeout,
  pattern ReDoS) need hostile patterns or a timeout the plugin does not use;
  the fix is a 5 → 11 major bump of an upstream client dependency, better
  taken with an upstream pull.

`xlsx`, `multer`, `proxy-addr` (`apps/server`) and `electron` and its
builder (`apps/electron`) are upstream's; drop or bump them when an
upstream pull touches those apps.

2026-12-01 recheck: the same 8 open alerts (#243 #244 #250 #251 xlsx, #252
esbuild, #291 uuid, #330 minimatch, #331 glob), nothing new.

- `glob` 13.0.7 is now out, inside `@sentry/bundler-plugins`' `^13.0.6`, so
  it is lifted by an override like the others (`glob@>=13.0.0 <13.0.7`);
  client build and 537 tests pass. The alert stays open on GitHub: it scans
  `master` (upstream's line), which this branch does not change.
- `minimatch` 10.x (from glob 13 and electron-builder) has no fixed 10.x;
  the fix is 11.0.1, a major. Left.
- `uuid` 9 comes from `googleapis-common` in `apps/server` only, and the
  advisory needs v3/v5/v6 with a `buf`, which that code does not call. Left.
- `xlsx`: npm still ends at 0.18.5 (SheetJS publishes fixes only on its own
  CDN). Left with `apps/server`.
