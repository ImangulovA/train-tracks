// ---------------------------------------------------------------------------
// Per-fork configuration. Edit this file when you spin up a new daily game.
// ---------------------------------------------------------------------------

// URL of the global-stats Worker (see ../../backend/README.md). Leave '' to run
// LOCAL-ONLY: every network call no-ops and nothing breaks. After
// `wrangler deploy`, paste the printed workers.dev URL here and redeploy.
export const STATS_API = 'https://train-tracks-stats.ru-catfishing.workers.dev';

// Password that unlocks playing FUTURE (not-yet-released) days early. Share a
// link like `?unlock=<this>` and the visitor can play ahead; the flag persists
// in localStorage. NOTE: OBFUSCATION, not security — future days already ship in
// the static bundle, so a source-diver can still spoil them. It lives in the
// public bundle by design. Set to '' to disable the author-mode gate entirely.
export const UNLOCK_PASSWORD = 'railyard';

// Player accounts (docs/plans/accounts.md, section 0). Same-origin API behind a
// cookie session: '/api' on imangulov.uk (the imangulov-uk proxy Worker forwards
// it to the games-accounts Worker). Leave '' to turn the feature OFF: then no
// header button renders and nothing is ever fetched (the game stays local-only).
// Local dev: `node tools/acct_mock.mjs` (or `wrangler dev`) on :8787 + the vite
// /api proxy in vite.config.js.
export const ACCOUNTS_API = '/api';
