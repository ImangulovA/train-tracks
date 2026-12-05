<script>
  // ===========================================================================
  // GAME SHELL — PLATFORM code. Loads the right day, owns the timer, persistence,
  // backend events, the end screen and the share loop. The actual puzzle is the
  // pluggable <GAME.component>. You should rarely need to touch this per fork.
  // ===========================================================================
  import { onMount, onDestroy } from 'svelte';
  import { base } from '$app/paths';
  import { GAME } from '$lib/game/index.js';
  import { resolveDay, todayIndex, fmtDate, msUntilLocalMidnight } from '$lib/platform/days.js';
  import { shareResult } from '$lib/platform/share.js';
  import AcctPrompt from '$lib/platform/AcctPrompt.svelte';
  import { loadDay as loadRecord, saveDay } from '$lib/platform/storage.js';
  import { makeTimer, fmtTime } from '$lib/platform/timer.js';
  import { submitStart, submitFinish, fetchAgg, statsEnabled } from '$lib/platform/api.js';
  import { applyUnlockFromUrl, isUnlocked } from '$lib/platform/unlock.js';
  import { waitFirstSync } from '$lib/platform/account.js';
  import { resultsEnabled, submitResult, fetchResults, cachedPlace } from '$lib/platform/results.js';

  let dayIdx = $state(0);
  let puzzle = $state(null);
  let record = $state(null);
  let view = $state('loading'); // loading | intro | play | end | empty
  let isFuture = $state(false);
  let agg = $state(null); // global cross-player numbers for this day
  let untilMidnight = $state('');
  let viewingSolved = $state(false); // "view the solved puzzle" from the end screen
  let place = $state(null); // { place, players } in the day's results table

  let timer = null;
  let tick = null;

  // Accounts: a sync that lands after the page rendered (slow network, first
  // sign-in) re-reads this day, unless the player is mid-game.
  function onSynced(e) {
    if (e.detail?.game !== GAME.id || !e.detail.changed.includes(dayIdx)) return;
    if (view !== 'intro' && view !== 'end') return;
    record = loadRecord(dayIdx);
    if (record.finished && view !== 'end') {
      timer?.destroy();
      timer = makeTimer(record.elapsedMs || 0);
      view = 'end';
    }
  }

  onMount(async () => {
    window.addEventListener('acct:synced', onSynced);
    const unlocked = applyUnlockFromUrl();
    const requested = new URLSearchParams(location.search).get('day');
    dayIdx = resolveDay(requested, new Date(), unlocked);
    puzzle = GAME.loadDay(dayIdx);
    if (!puzzle) {
      view = 'empty';
      return;
    }
    isFuture = dayIdx > todayIndex();
    // Accounts (feature on + signed in): wait up to 1.5 s for the first sync so
    // another device's progress shows; no-op when ACCOUNTS_API is ''.
    await waitFirstSync(GAME.id, 1500);
    record = loadRecord(dayIdx);

    timer = makeTimer(record.elapsedMs || 0);

    if (record.finished) {
      view = 'end';
      loadAgg({ settle: true });
      loadPlace();
    } else if (record.started) {
      timer.start();
      view = 'play';
    } else {
      view = 'intro';
    }

    tick = setInterval(() => {
      untilMidnight = fmtTime(msUntilLocalMidnight());
    }, 30000);
    untilMidnight = fmtTime(msUntilLocalMidnight());
  });

  onDestroy(() => {
    if (typeof window !== 'undefined') window.removeEventListener('acct:synced', onSynced);
    timer?.destroy();
    if (tick) clearInterval(tick);
  });

  function persist() {
    saveDay(dayIdx, record);
  }

  function beginPlay() {
    view = 'play';
  }

  // --- callbacks handed to the game component -------------------------------
  function handleStart() {
    if (!record.started) {
      record.started = true;
      record.startedAt = Date.now();
      record.live = dayIdx === todayIndex();
      timer.start();
      persist();
      submitStart(dayIdx);
    }
  }

  function handleProgress(state) {
    record.state = state;
    record.elapsedMs = timer.elapsed();
    persist();
  }

  async function handleFinish(result) {
    const ms = timer.stop();
    record.finished = true;
    record.finishedAt = Date.now();
    record.elapsedMs = ms;
    record.result = { ...result, ms };
    persist();
    view = 'end';
    // Wait for the finish to be recorded before reading aggregates, so the end
    // screen counts our own solve. (settle: true adds a short buffer on top, in
    // case D1's read-after-write lags slightly behind the write ack.)
    loadPlace();
    await submitFinish(dayIdx, ms, GAME.scoreOf ? GAME.scoreOf(record.result) : null);
    loadAgg({ settle: true });
  }

  // Results table: send the first finish (once; retried on later visits), then
  // read our place. Silent no-op when accounts/results are off.
  async function loadPlace() {
    if (!resultsEnabled()) return;
    place = cachedPlace(dayIdx);
    const sent = await submitResult(dayIdx, record);
    if (sent) place = sent;
    const d = await fetchResults(dayIdx);
    if (d?.me) place = { place: d.me.place, players: d.players };
  }
  const ordEn = (n) => {
    const m100 = n % 100, m10 = n % 10;
    const suf = m100 >= 11 && m100 <= 13 ? 'th' : m10 === 1 ? 'st' : m10 === 2 ? 'nd' : m10 === 3 ? 'rd' : 'th';
    return `${n}${suf}`;
  };

  // --- end screen -----------------------------------------------------------
  const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
  async function loadAgg({ settle = false } = {}) {
    if (!statsEnabled()) return;
    agg = await fetchAgg([dayIdx]);
    if (settle) {
      // Give a just-submitted finish a moment to become visible, then refresh
      // so our own solve is reflected in the counts and time distribution.
      await sleep(1200);
      const fresh = await fetchAgg([dayIdx]);
      if (fresh) agg = fresh;
    }
  }

  function dayAgg() {
    return agg?.agg?.[dayIdx] || null;
  }

  // Percentile tier from the cross-player time distribution: how the player's
  // time compares to everyone else who solved this day. `times` may or may not
  // already include the player's own time (finish beacon race), so we drop one
  // matching entry before ranking.
  function speedTier() {
    if (!record.result?.won) return null;
    const my = record.result?.ms;
    if (my == null) return null;
    const times = (dayAgg()?.times || []).slice();
    const i = times.indexOf(my);
    if (i >= 0) times.splice(i, 1);
    if (times.length === 0) return { label: '🥇 First to solve!', pctFaster: null };
    const slower = times.filter((t) => t > my).length;
    const pctFaster = Math.round((100 * slower) / times.length);
    let label;
    if (pctFaster >= 90) label = '🥇 Top 10%';
    else if (pctFaster >= 75) label = '🥈 Top 25%';
    else if (pctFaster >= 50) label = '🥉 Faster than half';
    else label = '🚂 Finished';
    return { label, pctFaster };
  }

  function shareText() {
    const url = `${location.origin}${base}/`;
    return GAME.shareLine(record.result, dayIdx, url);
  }

  let shared = $state('');

  let shareFallback = $state(''); // shown when no copy route worked (in-app browsers)

  // Phones: native share sheet; desktop: clipboard (platform/share.js).
  async function share() {
    const text = shareText();
    shareFallback = '';
    const how = await shareResult(text);
    if (how === 'copied') {
      shared = 'Copied!';
      setTimeout(() => (shared = ''), 2000);
    } else if (how === 'failed') {
      shared = 'Copy the result below:';
      shareFallback = text;
    } else {
      shared = '';
    }
  }

  const pct = (x) => Math.round((x || 0) * 100);
</script>

{#if view === 'loading'}
  <p class="status">Loading…</p>
{:else if view === 'empty'}
  <div class="card">
    <h1>No puzzle for this day</h1>
    <p class="muted">This day isn’t available yet. <a href="{base}/archive">Open the archive →</a></p>
  </div>
{:else}
  <div class="daybar">
    <span class="daychip" class:future={isFuture}>
      #{dayIdx} · {fmtDate(dayIdx, 'en-US')}{#if isFuture} · preview{/if}
    </span>
  </div>

  {#if view === 'intro'}
    <div class="card intro">
      <h1>{GAME.title}</h1>
      <p class="muted">{GAME.tagline}</p>
      {#if isFuture}<p class="future-note">🔓 Author mode: future day</p>{/if}
      <button class="primary" onclick={beginPlay}>Play</button>
    </div>
  {/if}

  {#if view === 'play'}
    <div class="card">
      <GAME.component
        {puzzle}
        {dayIdx}
        saved={record.state}
        onstart={handleStart}
        onprogress={handleProgress}
        onfinish={handleFinish}
      />
    </div>
  {/if}

  {#if view === 'end' && viewingSolved}
    <div class="card">
      <GAME.component {puzzle} {dayIdx} readonly reveal />
      <div class="actions">
        <button class="ghost" onclick={() => (viewingSolved = false)}>← Back to results</button>
      </div>
    </div>
  {/if}

  {#if view === 'end' && !viewingSolved}
    <div class="card end">
      <h1>{record.result?.won ? '🚂 Solved!' : 'Game over'}</h1>
      <div class="bigstats">
        <div><span class="num">{record.result?.size ?? '—'}</span><span class="lbl">grid</span></div>
        <div><span class="num">{fmtTime(record.elapsedMs)}</span><span class="lbl">time</span></div>
      </div>

      {#if record.result?.won}
        {@const t = speedTier()}
        {#if t}
          <div class="tier">
            <span class="tier-badge">{t.label}</span>
            {#if t.pctFaster != null}
              <span class="tier-sub">Faster than {t.pctFaster}% of players</span>
            {/if}
          </div>
        {/if}
      {/if}

      {#if dayAgg()}
        <div class="global">
          <h2>All players</h2>
          <div class="grow">
            <div><span class="num">{dayAgg().started}</span><span class="lbl">started</span></div>
            <div><span class="num">{dayAgg().finished}</span><span class="lbl">finished</span></div>
          </div>
        </div>
      {/if}

      {#if place}
        <p class="place">
          {#if place.place}You placed <b>{ordEn(place.place)}</b> of {place.players}{:else}Players: {place.players}{/if}
          · <a href="{base}/results?day={dayIdx}">Daily leaderboard →</a>
        </p>
      {/if}

      <div class="actions">
        <button class="primary" onclick={share}>Share</button>
        <button class="ghost" onclick={() => (viewingSolved = true)}>🔍 View puzzle</button>
        <a class="ghost" href="{base}/stats">All stats →</a>
      </div>
      {#if shared}<p class="copied">{shared}</p>{/if}
      {#if shareFallback}
        <textarea
          class="share-fallback"
          readonly
          rows="5"
          value={shareFallback}
          onfocus={(e) => e.currentTarget.select()}
          onclick={(e) => e.currentTarget.select()}
        ></textarea>
      {/if}

      <AcctPrompt />

      <p class="nextgame">Next puzzle in {untilMidnight}</p>
    </div>
  {/if}
{/if}

<style>
  .place {
    margin: 4px 0 14px;
    font-size: 16px;
  }
  .place a {
    color: var(--ink);
    font-weight: 600;
  }
  .status {
    text-align: center;
    color: var(--muted);
    margin-top: 40px;
  }
  .daybar {
    display: flex;
    justify-content: center;
    margin-bottom: 12px;
  }
  .daychip {
    font-family: var(--mono);
    font-size: 13px;
    border: var(--border);
    background: var(--surface);
    box-shadow: var(--shadow);
    border-radius: 999px;
    padding: 4px 12px;
  }
  .daychip.future {
    border-style: dashed;
    color: var(--accent-2);
  }
  .card {
    background: var(--surface);
    border: var(--border);
    box-shadow: var(--shadow);
    border-radius: 14px;
    padding: 22px;
  }
  .intro,
  .end {
    text-align: center;
  }
  h1 {
    margin: 0 0 8px;
    font-size: 26px;
  }
  h2 {
    font-size: 16px;
    margin: 0 0 10px;
  }
  .muted {
    color: var(--muted);
  }
  .future-note {
    color: var(--accent-2);
    font-weight: 600;
  }
  .primary {
    border: var(--border);
    background: var(--accent);
    color: #111;
    box-shadow: var(--shadow);
    border-radius: 10px;
    padding: 10px 22px;
    font-weight: 800;
    font-size: 16px;
    cursor: pointer;
  }
  .primary:active {
    transform: translate(2px, 2px);
    box-shadow: none;
  }
  .ghost {
    color: var(--ink);
    font-weight: 600;
    text-decoration: none;
    font-size: 15px;
  }
  .ghost:hover {
    text-decoration: underline;
  }
  .bigstats,
  .grow {
    display: flex;
    justify-content: center;
    gap: 26px;
    margin: 16px 0;
  }
  .bigstats div,
  .grow div {
    display: flex;
    flex-direction: column;
    gap: 2px;
  }
  .num {
    font-family: var(--mono);
    font-size: 28px;
    font-weight: 700;
  }
  .grow .num {
    font-size: 22px;
  }
  .lbl {
    color: var(--muted);
    font-size: 12px;
  }
  .tier {
    display: flex;
    flex-direction: column;
    align-items: center;
    gap: 4px;
    margin: 6px 0 4px;
  }
  .tier-badge {
    font-size: 20px;
    font-weight: 800;
    color: var(--accent);
  }
  .tier-sub {
    color: var(--muted);
    font-size: 13px;
  }
  .global {
    border-top: var(--border);
    margin-top: 16px;
    padding-top: 14px;
  }
  .actions {
    display: flex;
    align-items: center;
    justify-content: center;
    gap: 18px;
    margin-top: 18px;
  }
  .copied {
    color: var(--good);
    font-size: 14px;
    margin: 8px 0 0;
  }
  .share-fallback {
    display: block;
    width: 100%;
    max-width: 420px;
    margin: 6px auto 0;
    padding: 8px;
    box-sizing: border-box;
    font: inherit;
    font-size: 14px;
    line-height: 1.4;
    color: inherit;
    background: transparent;
    border: 1px solid currentColor;
    border-radius: 8px;
    resize: none;
  }
  .nextgame {
    color: var(--muted);
    font-family: var(--mono);
    font-size: 13px;
    margin: 16px 0 0;
  }
</style>
