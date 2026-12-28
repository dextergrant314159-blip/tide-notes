'use strict';
/**
 * Tide Notes phone dashboard. All names and content live only in the encrypted
 * data file. This file draws the unlocked boards: bots, usage, projects, and
 * the waiting list. It depends on data.enc.json and the Web Crypto API.
 */
(() => {
  const DATA_URL = 'data.enc.json';
  const DB = 'k',
    STORE = 'k',
    KEY_ID = 'main';
  const root = document.getElementById('root');
  // Live countdown on the usage meters; cleared on lock or redraw.
  let usageTick = 0;
  let usageResumeTimer = 0;
  const enc = new TextEncoder(),
    dec = new TextDecoder();
  const b64 = (s) => Uint8Array.from(atob(s), (c) => c.charCodeAt(0));

  // ---- tiny DOM helper (text only, never innerHTML) ----
  function h(tag, attrs, ...kids) {
    const el = document.createElement(tag);
    for (const [k, v] of Object.entries(attrs || {})) {
      if (v == null || v === false) continue;
      if (k.startsWith('on')) el.addEventListener(k.slice(2), v);
      else if (k === 'style') Object.assign(el.style, v);
      else el.setAttribute(k === 'className' ? 'class' : k, v === true ? '' : String(v));
    }
    for (const kid of kids.flat())
      if (kid != null && kid !== false) el.append(kid instanceof Node ? kid : String(kid));
    return el;
  }

  // ---- key storage: non-extractable AES key in IndexedDB ----
  function idb() {
    return new Promise((res, rej) => {
      const r = indexedDB.open(DB, 1);
      r.onupgradeneeded = () => r.result.createObjectStore(STORE);
      r.onsuccess = () => res(r.result);
      r.onerror = () => rej(r.error);
    });
  }
  async function kv(mode, fn) {
    const db = await idb();
    return new Promise((res, rej) => {
      const tx = db.transaction(STORE, mode);
      const req = fn(tx.objectStore(STORE));
      tx.oncomplete = () => res(req && req.result);
      tx.onerror = () => rej(tx.error);
    });
  }
  const getKey = () => kv('readonly', (s) => s.get(KEY_ID)).catch(() => null);
  const putKey = (k) => kv('readwrite', (s) => s.put(k, KEY_ID));
  // fail closed: if the stored key can't be deleted, wipe the whole database; if that fails too, block auto-unlock for this tab
  let keyBlocked = false;
  const dropKey = () =>
    kv('readwrite', (s) => s.delete(KEY_ID)).catch(
      () =>
        new Promise((res) => {
          keyBlocked = true;
          try {
            const r = indexedDB.deleteDatabase(DB);
            r.onsuccess = r.onerror = r.onblocked = () => res();
          } catch {
            res();
          }
        }),
    );
  const dropDataCache = () =>
    'caches' in self ? caches.delete('data').catch(() => {}) : Promise.resolve();

  async function deriveKey(pass, env) {
    const base = await crypto.subtle.importKey('raw', enc.encode(pass), 'PBKDF2', false, [
      'deriveKey',
    ]);
    return crypto.subtle.deriveKey(
      { name: 'PBKDF2', hash: 'SHA-256', salt: b64(env.salt), iterations: env.iter },
      base,
      { name: 'AES-GCM', length: 256 },
      false,
      ['decrypt'],
    );
  }
  async function decrypt(key, env) {
    const pt = await crypto.subtle.decrypt(
      { name: 'AES-GCM', iv: b64(env.iv), additionalData: enc.encode('v' + env.v) },
      key,
      b64(env.ct),
    );
    return JSON.parse(dec.decode(pt));
  }
  async function fetchEnv() {
    const r = await fetch(DATA_URL + '?t=' + Date.now(), { cache: 'no-store' });
    if (!r.ok) throw new Error('fetch ' + r.status);
    const env = await r.json();
    if (
      env.v !== 1 ||
      env.kdf !== 'PBKDF2-SHA256' ||
      !(Number.isInteger(env.iter) && env.iter >= 310000 && env.iter <= 5000000)
    )
      throw new Error('bad format');
    return env;
  }

  // ---- lock screen ----
  function showLock(env, msg) {
    const err = h('div', { className: 'err' }, msg || '');
    const pass = h('input', {
      type: 'password',
      autocomplete: 'current-password',
      placeholder: 'Passphrase',
      'aria-label': 'Passphrase',
    });
    const keep = h('input', { type: 'checkbox', checked: true });
    const btn = h('button', { type: 'submit' }, 'Unlock');
    const form = h(
      'form',
      {
        onsubmit: async (e) => {
          e.preventDefault();
          btn.disabled = true;
          err.textContent = 'Unlocking…';
          try {
            const e2 = env || (await fetchEnv());
            const key = await deriveKey(pass.value, e2);
            const data = await decrypt(key, e2);
            pass.value = '';
            if (keep.checked) await putKey(key);
            sessionKey = key;
            render(data, e2);
          } catch (x) {
            err.textContent = 'That did not unlock it. Check the passphrase.';
            btn.disabled = false;
          }
        },
      },
      h('div', { className: 'dot' }),
      pass,
      h('label', {}, keep, 'Remember on this phone'),
      btn,
      err,
    );
    root.replaceChildren(h('div', { className: 'lock' }, form));
    pass.focus();
  }

  // ---- dashboard ----
  let sessionKey = null,
    current = null,
    speakTimer = null;
  const PARTICLES = [
    [8, 12, 0, 3],
    [18, 78, 1.2, 2],
    [26, 6, 2.4, 4],
    [34, 91, 0.6, 2],
    [48, 4, 3.1, 3],
    [56, 86, 1.8, 2],
    [64, 22, 4, 3],
    [72, 70, 2.7, 2],
    [80, 15, 0.9, 3],
    [12, 48, 3.6, 2],
    [88, 54, 1.5, 4],
    [40, 62, 2.1, 2],
  ];
  const label = (s) =>
    ({
      online: 'Online',
      paused: 'Paused',
      blocked: 'Blocked',
      standby: 'Standby',
      offline: 'Offline',
    })[s] || 'Idle';
  // Projects: percent is an estimate (clamped 0-100); state says whether work is moving or blocked on someone.
  const STATES = {
    processing: 'Processing',
    waiting: 'Waiting',
    done: 'Done',
    canceled: 'Canceled',
  };
  const STALE_MS = 14 * 24 * 60 * 60 * 1000;
  const pct = (v) => Math.max(0, Math.min(100, Math.round(Number(v) || 0)));
  const projState = (p) => (STATES[p.state] ? p.state : 'processing');
  const statusVerb = (state) => {
    if (state === 'done') {
      return 'Done: ';
    }
    if (state === 'canceled') {
      return 'Canceled: ';
    }
    return 'Now: ';
  };

  // BEGIN tide-freshness (browser copy of tools/tide-freshness.mjs; a test keeps the two equal)
  const TIDE_MINUTE_MS = 60 * 1000;
  const TIDE_HOUR_MS = 60 * TIDE_MINUTE_MS;
  const TIDE_DAY_MS = 24 * TIDE_HOUR_MS;
  const TIDE_DEFAULT_INTERVAL_SEC = 600;
  const TIDE_HEARTBEAT_TICKS = 3;
  const TIDE_WINDOWS = {
    grokBot: 30 * TIDE_MINUTE_MS,
    claude: 30 * TIDE_MINUTE_MS,
    claudeSession: 30 * TIDE_MINUTE_MS,
    muse: 24 * TIDE_HOUR_MS,
    copilot: 24 * TIDE_HOUR_MS,
    gemini: 24 * TIDE_HOUR_MS,
    chatgpt: 24 * TIDE_HOUR_MS,
    botLast: 48 * TIDE_HOUR_MS,
    projectActivity: 14 * TIDE_DAY_MS,
  };

  /** Short age such as "just now", "12m ago", "5h ago" or "3d ago". */
  function ageText(ageMs) {
    if (ageMs < TIDE_MINUTE_MS) {
      return 'just now';
    }
    if (ageMs < TIDE_HOUR_MS) {
      return `${Math.floor(ageMs / TIDE_MINUTE_MS)}m ago`;
    }
    if (ageMs < TIDE_DAY_MS) {
      return `${Math.floor(ageMs / TIDE_HOUR_MS)}h ago`;
    }
    return `${Math.floor(ageMs / TIDE_DAY_MS)}d ago`;
  }

  /** "3d" from one day up, else whole hours with a floor of 1. */
  function staleSpan(ageMs) {
    if (ageMs >= TIDE_DAY_MS) {
      return `${Math.floor(ageMs / TIDE_DAY_MS)}d`;
    }
    return `${Math.max(1, Math.floor(ageMs / TIDE_HOUR_MS))}h`;
  }

  /** Freshness of one timestamped field: { state: fresh|stale|unknown, text }. */
  function freshnessLabel(at, windowMs, nowMs) {
    const stamp = typeof at === 'string' ? Date.parse(at) : NaN;
    if (!Number.isFinite(stamp)) {
      return { state: 'unknown', text: 'age unknown' };
    }
    const age = Math.max(0, nowMs - stamp);
    if (age <= windowMs) {
      return { state: 'fresh', text: ageText(age) };
    }
    return { state: 'stale', text: `stale (${staleSpan(age)})` };
  }

  /** What one Copilot / Gemini / ChatGPT meter shows now (a passed reset shows no data). */
  function aiMeterView(meter, nowMs, windowMs = TIDE_WINDOWS.copilot) {
    if (!meter || typeof meter !== 'object') {
      return { state: 'nodata' };
    }
    if (meter.state === 'reading' && Number.isFinite(meter.percent)) {
      return {
        state: 'reading',
        percent: meter.percent,
        freshness: freshnessLabel(meter.at, windowMs, nowMs),
      };
    }
    if (meter.state !== 'capped') {
      return { state: 'nodata' };
    }
    const reset = typeof meter.resetsAt === 'string' ? Date.parse(meter.resetsAt) : NaN;
    if (Number.isFinite(reset)) {
      if (reset <= nowMs) {
        return { state: 'nodata' };
      }
      return {
        state: 'capped',
        resetsAt: meter.resetsAt,
        freshness: freshnessLabel(meter.at, Infinity, nowMs),
      };
    }
    return { state: 'capped', freshness: freshnessLabel(meter.at, windowMs, nowMs) };
  }

  /** Header failsafe: "auto-fill stopped (Nd)" once the generator misses 3 ticks. */
  function heartbeatView(generated, nowMs) {
    if (!generated || typeof generated !== 'object') {
      return { stale: false, text: '' };
    }
    const tick =
      Number.isFinite(generated.intervalSec) && generated.intervalSec > 0
        ? generated.intervalSec
        : TIDE_DEFAULT_INTERVAL_SEC;
    const at = typeof generated.at === 'string' ? Date.parse(generated.at) : NaN;
    if (!Number.isFinite(at)) {
      return { stale: true, text: 'auto-fill stopped (age unknown)' };
    }
    const age = Math.max(0, nowMs - at);
    if (age > TIDE_HEARTBEAT_TICKS * tick * 1000) {
      return { stale: true, text: `auto-fill stopped (${staleSpan(age)})` };
    }
    return { stale: false, text: '' };
  }
  // END tide-freshness

  // ---- Auto-fill: source and age lines, AI meters, bot items, accuracy ----------------------

  /** Text from page data, capped; anything that is not text becomes empty. */
  function capText(value, max) {
    return typeof value === 'string' ? value.slice(0, max) : '';
  }

  /** True when the payload's generator heartbeat is older than 3 ticks. */
  function autoFillStopped(nowMs) {
    return heartbeatView(current && current.generated, nowMs).stale;
  }

  /**
   * Small "source · age" line under a field. Past its window the line greys out and reads
   * "stale (...)"; a generated field also greys out when the generator itself has stopped.
   */
  function srcAge(source, at, windowMs, nowMs, forceStale) {
    const label = freshnessLabel(at, windowMs, nowMs);
    const stale = forceStale || label.state === 'stale';
    const age = forceStale && label.state === 'fresh' ? 'stale (auto-fill stopped)' : label.text;
    return h(
      'div',
      { className: 'src-age' + (stale ? ' is-stale-field' : '') },
      (capText(source, 120) || 'source unknown') + ' · ' + age,
    );
  }

  /** Pacific clock text for a reset instant, e.g. "Mon 7:24 AM PT". */
  function resetClock(iso) {
    const ms = Date.parse(iso || '');
    if (!Number.isFinite(ms)) {
      return '';
    }
    const text = new Date(ms).toLocaleString('en-US', {
      timeZone: 'America/Los_Angeles',
      weekday: 'short',
      month: 'short',
      day: 'numeric',
      hour: 'numeric',
      minute: '2-digit',
    });
    return text + ' PT';
  }

  /**
   * One Copilot / Gemini / ChatGPT row (also used for a reviewer meter with no data): a percent
   * bar, "CAPPED until <time>", or "no data". These rows never take the amber or red outline.
   */
  function aiMeterRow(name, meter, nowMs, allStale) {
    const slot = meter && typeof meter === 'object' ? meter : {};
    const view = aiMeterView(slot, nowMs, TIDE_WINDOWS.copilot);
    const forced = allStale && slot.origin === 'generated';
    const stale = forced || (view.freshness && view.freshness.state === 'stale');
    const label = h(
      'span',
      { className: 'usage-label' },
      h('span', { className: 'usage-name' }, name),
      h('span', { className: 'usage-kind' }, view.state === 'nodata' ? '' : view.state),
    );
    let value;
    if (view.state === 'reading') {
      const v = pct(view.percent);
      value = [
        h(
          'div',
          {
            className: 'usage-bar',
            role: 'progressbar',
            'aria-valuemin': '0',
            'aria-valuemax': '100',
            'aria-valuenow': String(v),
            'aria-label': name + ' usage ' + v + ' percent',
          },
          h('div', {
            className: 'fill usage-fill',
            'aria-hidden': 'true',
            style: { width: v + '%' },
          }),
        ),
        h('span', { className: 'usage-pct' }, v + '%'),
      ];
    } else if (view.state === 'capped') {
      const until = view.resetsAt ? 'CAPPED until ' + resetClock(view.resetsAt) : '';
      value = [h('span', { className: 'ai-capped-text' }, until || 'CAPPED (reset time unknown)')];
    } else {
      value = [h('span', { className: 'ai-nodata-text' }, 'no data')];
    }
    let meta = null;
    if (view.state !== 'nodata') {
      const source = capText(slot.source, 120) + (slot.inferred ? ' · inferred' : '');
      // A cap with a reset time is current until the reset; everything else has the 24 h window.
      const windowMs = view.resetsAt ? Infinity : TIDE_WINDOWS.copilot;
      meta = srcAge(source, slot.at, windowMs, nowMs, forced);
    } else if (slot.reason) {
      meta = h('div', { className: 'src-age' }, capText(slot.reason, 160));
    }
    return h(
      'div',
      {
        className: 'usage-row usage-ai ai-' + view.state + (stale ? ' is-stale-field' : ''),
        'data-ai-meter': name,
      },
      label,
      ...value,
      meta,
    );
  }

  /** Last-line source (avoiding "posted by hand" for generated lines) and age, plus open items. */
  function botAutoFill(bot, nowMs, allStale) {
    if (!bot || typeof bot !== 'object') {
      return null;
    }
    const generated = bot.lastOrigin === 'generated';
    // A bot with no line at all ('none') must not be labelled "posted by hand" either.
    // An empty or missing last line has no source either, whatever lastOrigin says.
    const noLine = typeof bot.last !== 'string' || bot.last.trim() === '' || bot.last === 'no data';
    const noSource = generated || bot.lastOrigin === 'none' || noLine;
    const lastSource = bot.lastSource || (noSource ? 'no source' : 'posted by hand');
    const parts = [
      srcAge(lastSource, bot.lastAt, TIDE_WINDOWS.botLast, nowMs, allStale && generated),
    ];
    if (Number.isFinite(bot.openCount)) {
      parts.push(h('div', { className: 'open-items-head' }, 'open items: ' + bot.openCount));
      const items = Array.isArray(bot.open) ? bot.open : [];
      if (items.length) {
        parts.push(
          h(
            'ul',
            { className: 'open-items' + (allStale ? ' is-stale-field' : '') },
            ...items.map((item) =>
              h(
                'li',
                {},
                h('span', {}, capText(item.text, 160)),
                srcAge(item.source, item.since, Infinity, nowMs, false),
              ),
            ),
          ),
        );
      }
    }
    return h('div', { className: 'bot-autofill' }, ...parts);
  }

  /** Builder and reviewer accuracy from the ledger; reviewer rates show defects found. */
  function accuracyTable(generated, nowMs, allStale) {
    const rows =
      generated && Array.isArray(generated.accuracy)
        ? generated.accuracy
            .filter((row) => row && typeof row === 'object' && !Array.isArray(row))
            .slice(0, 60)
        : [];
    if (!rows.length) {
      return null;
    }
    const num = (v) => (Number.isFinite(v) ? String(v) : '?');
    const cell = (text) => h('td', {}, text);
    const rateText = (row) =>
      Number.isFinite(row.errorsPerRow)
        ? row.errorsPerRow.toFixed(2) + (row.role === 'reviewer' ? ' found' : '')
        : 'no rate';
    const heads = [
      'Role',
      'Name',
      'Rows',
      'Rows with known errors',
      'Errors',
      'Unknown',
      'Per row',
    ];
    const windowMs =
      TIDE_HEARTBEAT_TICKS * (generated.intervalSec || TIDE_DEFAULT_INTERVAL_SEC) * 1000;
    return h(
      'section',
      { className: 'accuracy', 'aria-label': 'Build and review accuracy' },
      h('h2', {}, 'ACCURACY'),
      h(
        'table',
        { className: 'accuracy-table' + (allStale ? ' is-stale-field' : '') },
        h('thead', {}, h('tr', {}, ...heads.map((text) => h('th', {}, text)))),
        h(
          'tbody',
          {},
          ...rows.map((row) =>
            h(
              'tr',
              {},
              cell(row.role === 'reviewer' ? 'reviewer' : 'builder'),
              cell(capText(row.name, 60)),
              cell(num(row.rows)),
              cell(num(row.rowsWithKnownErrors)),
              cell(num(row.errorsKnown)),
              cell(num(row.unknown)),
              cell(rateText(row)),
            ),
          ),
        ),
      ),
      h(
        'p',
        { className: 'accuracy-note' },
        'Builder rows: errors per row. Reviewer rows: defects found per row reviewed, not the ' +
          "reviewer's own error rate.",
      ),
      srcAge('review ledger', generated.at, windowMs, nowMs, allStale),
    );
  }

  /** Last-touch instant from updatedAt (ISO). Zero if the stamp is missing. */
  const touchedMs = (p) => {
    const ms = Date.parse(p && p.updatedAt ? p.updatedAt : '');
    return Number.isFinite(ms) ? ms : 0;
  };
  const sortByTouch = (list) =>
    list.slice().sort((a, b) => {
      const diff = touchedMs(b) - touchedMs(a);
      return diff !== 0 ? diff : String(a.name || '').localeCompare(String(b.name || ''));
    });

  /** Open work with no update for 14 days is stale; done and canceled are not. */
  const projectIsStale = (p) => {
    const state = projState(p);
    if (state === 'done' || state === 'canceled') {
      return false;
    }
    const ms = touchedMs(p);
    return ms > 0 && Date.now() - ms >= STALE_MS;
  };

  /** A zombie's chip text, e.g. "stale (9d)", from the last time anything touched it. */
  const zombieLabel = (p, nowMs) => {
    const label = freshnessLabel(p.zombieSince, 0, nowMs);
    return label.state === 'unknown' ? 'stale (age unknown)' : label.text;
  };

  /**
   * Project card, three lines: name and state, one plain sentence, then age. Progress bars only
   * for active work (waiting, blocked, processing) that has an estimate. Commit hashes, database
   * numbers, log lines and review codes sit behind a "Details" tap.
   */
  function projectCard(p, owner) {
    const state = projState(p);
    const group = projectGroup(p, owner);
    const hasPercent = Number.isFinite(p.percent);
    const v = hasPercent ? pct(p.percent) : 0;
    const stale = projectIsStale(p);
    const nowMs = Date.now();
    const allStale = autoFillStopped(nowMs);
    const active = group === 'waiting' || group === 'blocked' || group === 'processing';
    const showEstimate = active && hasPercent && v > 0;
    const sentenceSource =
      state === 'waiting'
        ? p.waiting_on || p.status || 'not stated'
        : p.status || (p.lastActivity && p.lastActivity.text) || '';
    const lead =
      group === 'waiting' || group === 'blocked'
        ? (group === 'waiting' ? 'Waiting on: ' : 'Blocked on: ')
        : '';
    const sentence = clipWords(stripZone(sentenceSource), 120);
    const chips = [h('span', { className: 'chip ' + (group === 'blocked' ? 'is-blocked' : group) }, GROUP_LABELS[group])];
    if (p.autoClosed) {
      chips.push(h('span', { className: 'chip auto-closed' }, 'auto-closed'));
    }
    if (p.zombie) {
      chips.push(h('span', { className: 'chip stale-tag zombie' }, zombieLabel(p, nowMs)));
    } else if (stale) {
      chips.push(h('span', { className: 'chip stale-tag' }, 'Stale'));
    }
    const touched = touchedMs(p);
    const age = touched ? agoText(touched, nowMs) : stripZone(p.updated || '');
    const details = [];
    if (showEstimate) {
      details.push(h('div', { className: 'proj-note' }, '~' + v + '% estimated'));
    }
    if (p.status && stripZone(p.status) !== stripZone(sentenceSource)) {
      details.push(
        h('div', { className: 'proj-note' }, h('b', {}, statusVerb(state)), stripZone(p.status)),
      );
    }
    if (sentenceSource && clipWords(stripZone(sentenceSource), 120) !== stripZone(sentenceSource).trim()) {
      details.push(h('div', { className: 'proj-note' }, lead + stripZone(sentenceSource)));
    }
    if (p.autoClosed) {
      details.push(h('div', { className: 'proj-note' }, 'Closed automatically: ' + p.closedReason));
    }
    if (p.lastActivity) {
      details.push(h('div', { className: 'proj-activity' }, stripZone(p.lastActivity.text)));
      details.push(
        srcAge(p.lastActivity.source, p.lastActivity.at, TIDE_WINDOWS.projectActivity, nowMs, allStale),
      );
    }
    if (p.owner) {
      details.push(h('div', { className: 'proj-note' }, 'Owner: ' + p.owner));
    }
    return h(
      'article',
      { className: 'proj ' + (group === 'blocked' ? 'is-blocked' : group) + (stale ? ' is-stale' : ''), 'data-proj-group': group },
      h(
        'div',
        { className: 'proj-head' },
        h('h3', { className: 'proj-name' }, p.name),
        h('div', { className: 'chips' }, ...chips),
      ),
      sentence
        ? h(
            'div',
            { className: 'proj-status ' + (group === 'blocked' ? 'is-blocked' : group) },
            lead ? h('b', {}, lead) : null,
            sentence,
          )
        : null,
      h(
        'div',
        { className: 'proj-meta' },
        h('span', {}, age || 'age unknown'),
        showEstimate ? h('span', {}, '~' + v + '% est.') : null,
      ),
      showEstimate
        ? h(
            'div',
            {
              className: 'bar',
              role: 'progressbar',
              'aria-valuemin': '0',
              'aria-valuemax': '100',
              'aria-valuenow': String(v),
              'aria-valuetext': 'about ' + v + '% (estimate)',
              'aria-label': p.name + ' estimated progress',
            },
            h('div', {
              className: 'fill ' + state,
              'aria-hidden': 'true',
              style: { width: v + '%' },
            }),
          )
        : null,
      details.length
        ? h(
            'details',
            { className: 'proj-details' },
            h('summary', {}, 'Details'),
            ...details,
          )
        : null,
    );
  }
  function formatUsageAt(at) {
    const ms = Date.parse(at || '');
    if (!Number.isFinite(ms)) {
      return '';
    }
    return new Date(ms).toLocaleString('en-US', {
      timeZone: 'America/Los_Angeles',
      month: 'short',
      day: 'numeric',
      hour: 'numeric',
      minute: '2-digit',
    });
  }

  function formatResetAt(at) {
    const ms = Date.parse(at || '');
    if (!Number.isFinite(ms)) {
      return '';
    }
    return new Date(ms).toLocaleString('en-US', {
      timeZone: 'America/Los_Angeles',
      weekday: 'short',
      month: 'short',
      day: 'numeric',
      hour: 'numeric',
      minute: '2-digit',
    });
  }

  // Keep the same Pacific clock time when adding weeks, including across DST.
  function rollForwardReset(resetsAt, now) {
    let ms = Date.parse(resetsAt || '');
    if (!Number.isFinite(ms)) {
      return '';
    }
    const tz = 'America/Los_Angeles';
    const partsOf = (date) => {
      const map = {};
      new Intl.DateTimeFormat('en-US', {
        timeZone: tz,
        year: 'numeric',
        month: '2-digit',
        day: '2-digit',
        hour: '2-digit',
        minute: '2-digit',
        second: '2-digit',
        hourCycle: 'h23',
      })
        .formatToParts(date)
        .forEach((p) => {
          map[p.type] = p.value;
        });
      return map;
    };
    const civilDate = (year, month, day, hour, minute, second) => {
      const want = year + '-' + month + '-' + day + 'T' + hour + ':' + minute + ':' + second;
      for (const offset of ['-08:00', '-07:00']) {
        const date = new Date(want + offset);
        const p = partsOf(date);
        if (
          p.year + '-' + p.month + '-' + p.day + 'T' + p.hour + ':' + p.minute + ':' + p.second ===
          want
        ) {
          return date.getTime();
        }
      }
      return NaN;
    };
    let guard = 0;
    while (ms <= now && guard < 60) {
      const p = partsOf(new Date(ms));
      const noon = Date.UTC(Number(p.year), Number(p.month) - 1, Number(p.day) + 7, 12, 0, 0);
      const n = partsOf(new Date(noon));
      ms = civilDate(n.year, n.month, n.day, p.hour, p.minute, p.second);
      if (!Number.isFinite(ms)) {
        return '';
      }
      guard += 1;
    }
    return ms > now ? new Date(ms).toISOString() : '';
  }

  function formatTimeLeft(until, now) {
    const end = Date.parse(until || '');
    if (!Number.isFinite(end)) {
      return '';
    }
    let ms = end - now;
    if (ms < 0) {
      ms = 0;
    }
    const totalMin = Math.floor(ms / 60000);
    const days = Math.floor(totalMin / (60 * 24));
    const hours = Math.floor((totalMin % (60 * 24)) / 60);
    const minutes = totalMin % 60;
    return days + 'd ' + hours + 'h ' + minutes + 'm left';
  }

  function formatTimeLeftCompact(until, now) {
    const end = Date.parse(until || '');
    if (!Number.isFinite(end)) {
      return '';
    }
    const start = now instanceof Date ? now.getTime() : now;
    let ms = end - start;
    if (ms < 0) {
      ms = 0;
    }
    const totalMin = Math.floor(ms / 60000);
    const days = Math.floor(totalMin / (60 * 24));
    const hours = Math.floor((totalMin % (60 * 24)) / 60);
    const minutes = totalMin % 60;
    if (days > 0) {
      return days + 'd ' + hours + 'h';
    }
    if (hours > 0) {
      return hours + 'h ' + minutes + 'm';
    }
    return minutes + 'm';
  }

  function stopUsageCountdown() {
    if (usageTick) {
      clearInterval(usageTick);
      usageTick = 0;
    }
    if (usageResumeTimer) {
      clearTimeout(usageResumeTimer);
      usageResumeTimer = 0;
    }
  }

  function startUsageCountdown() {
    stopUsageCountdown();
    const nodes = root.querySelectorAll('[data-resets-at]');
    const rows = root.querySelectorAll('[data-usage-row]');
    if (!nodes.length && !rows.length) {
      return;
    }
    const tick = () => {
      const now = Date.now();
      nodes.forEach((el) => {
        const raw = el.getAttribute('data-resets-at');
        if (el.getAttribute('data-session-reset') === '1') {
          const ms = Date.parse(raw || '');
          el.textContent = Number.isFinite(ms) && ms > now ? formatTimeLeftCompact(raw, now) : '';
          return;
        }
        const rolled = rollForwardReset(raw, now);
        el.textContent = rolled ? formatTimeLeftCompact(rolled, now) : '';
      });
      root.querySelectorAll('[data-usage-row]').forEach((el) => applyUsageTone(el, now));
    };
    tick();
    usageTick = setInterval(tick, 15000);
    let nextCap = Infinity;
    root.querySelectorAll('[data-usage-row]').forEach((el) => {
      const ms = Date.parse(el.getAttribute('data-usage-resets-at') || '');
      if (Number.isFinite(ms) && ms > Date.now() && ms < nextCap) {
        nextCap = ms;
      }
    });
    if (Number.isFinite(nextCap) && nextCap < Infinity) {
      usageResumeTimer = setTimeout(tick, nextCap - Date.now() + 50);
    }
  }

  function formatSessionResumeTime(date, now) {
    const ms = date instanceof Date ? date.getTime() : Date.parse(date);
    if (!Number.isFinite(ms)) {
      return '';
    }
    const time = new Date(ms).toLocaleString('en-US', {
      timeZone: 'America/Los_Angeles',
      hour: 'numeric',
      minute: '2-digit',
    });
    const dayOf = (value) =>
      new Date(value).toLocaleString('en-US', {
        timeZone: 'America/Los_Angeles',
        year: 'numeric',
        month: '2-digit',
        day: '2-digit',
      });
    return dayOf(ms) === dayOf(now) ? time : formatResetAt(ms);
  }

  function usageMeterTone(slot, now, stopAt) {
    if (!slot || typeof slot !== 'object' || !Number.isFinite(slot.percent)) {
      return 'ok';
    }
    const t = now instanceof Date ? now.getTime() : now;
    const threshold = Number.isFinite(stopAt) ? stopAt : 80;
    const reset = slot.resetsAt ? Date.parse(slot.resetsAt) : NaN;
    if (slot.percent >= 100 && Number.isFinite(reset) && reset > t) {
      return 'capped';
    }
    if (slot.percent > threshold) {
      return 'warn';
    }
    return 'ok';
  }

  function claudeSessionIsPaused(slot, now) {
    return usageMeterTone(slot, now) === 'capped';
  }

  function sessionResetPassed(slot, now) {
    const t = now instanceof Date ? now.getTime() : now;
    if (!slot || !Number.isFinite(slot.percent) || slot.percent < 100) {
      return false;
    }
    const reset = Date.parse(slot.resetsAt || '');
    return Number.isFinite(reset) && reset <= t;
  }

  function usageRowClass(base, tone, resumed) {
    return (
      base +
      (tone === 'capped' ? ' is-capped' : '') +
      (tone === 'warn' ? ' is-warn' : '') +
      (resumed ? ' is-resumed' : '')
    );
  }

  function applyUsageTone(el, now) {
    const percent = Number(el.getAttribute('data-usage-percent'));
    const resetAt = el.getAttribute('data-usage-resets-at') || '';
    const stopAt = Number(el.getAttribute('data-usage-stop-at'));
    const isSession = el.hasAttribute('data-session-row');
    const slot = { percent: percent, resetsAt: resetAt };
    const resumed = isSession && sessionResetPassed(slot, now);
    const tone = resumed ? 'ok' : usageMeterTone(slot, now, stopAt);
    el.classList.toggle('is-capped', tone === 'capped');
    el.classList.toggle('is-warn', tone === 'warn');
    if (isSession) {
      el.classList.toggle('is-resumed', resumed);
    }
    const fill = el.querySelector('.usage-fill');
    if (fill) {
      fill.classList.toggle('is-capped', tone === 'capped');
      fill.classList.toggle('is-warn', tone === 'warn');
    }
  }

  function usageResetLine(slot, options) {
    const weekly = !options || options.weekly !== false;
    const now = Date.now();
    if (weekly) {
      const rolled = slot.resetsAt ? rollForwardReset(slot.resetsAt, now) : '';
      return rolled ? 'resets ' + formatResetAt(rolled) : 'reset time unknown';
    }
    const reset = Date.parse(slot.resetsAt || '');
    if (!Number.isFinite(reset)) {
      return 'reset time unknown';
    }
    const when = formatSessionResumeTime(reset, now);
    return reset > now ? 'resets ' + when : 'resumed ' + when;
  }

  function usageLabel(name, kind, resetAt, options) {
    const weekly = !options || options.weekly !== false;
    const now = Date.now();
    let left = '';
    let attr = '';
    let sessionReset = false;
    if (weekly) {
      const rolled = resetAt ? rollForwardReset(resetAt, now) : '';
      if (rolled) {
        left = formatTimeLeftCompact(rolled, now);
        attr = rolled;
      }
    } else if (resetAt) {
      const ms = Date.parse(resetAt);
      if (Number.isFinite(ms) && ms > now) {
        left = formatTimeLeftCompact(resetAt, now);
        attr = resetAt;
        sessionReset = true;
      }
    }
    const leftAttrs = { className: 'usage-left' };
    if (attr) {
      leftAttrs['data-resets-at'] = attr;
      if (sessionReset) {
        leftAttrs['data-session-reset'] = '1';
      }
    }
    return h(
      'span',
      { className: 'usage-label' },
      h('span', { className: 'usage-name' }, name),
      h('span', { className: 'usage-kind' }, kind),
      left ? h('span', leftAttrs, left) : null,
    );
  }

  function usageMeter(name, kind, slot, stopAt, options) {
    if (!slot || typeof slot !== 'object') {
      return null;
    }
    const weekly = !options || options.weekly !== false;
    const now = options && options.now != null ? options.now : Date.now();
    const resumed = !weekly && sessionResetPassed(slot, now);
    const tone = resumed ? 'ok' : usageMeterTone(slot, now, stopAt);
    const v = pct(slot.percent);
    const resetLine = usageResetLine(slot, { weekly: weekly });
    const session = !weekly;
    const meta = meterSourceLine(slot, options, now);
    return h(
      'div',
      {
        className:
          usageRowClass('usage-row' + (session ? ' usage-session' : ''), tone, resumed) +
          meta.staleClass,
        'data-usage-row': '1',
        'data-usage-percent': String(slot.percent),
        'data-usage-resets-at': slot.resetsAt || '',
        'data-usage-stop-at': Number.isFinite(stopAt) ? String(stopAt) : '80',
        'data-session-row': session ? '1' : undefined,
      },
      usageLabel(name, kind, slot.resetsAt, { weekly: weekly }),
      h(
        'div',
        {
          className: 'usage-bar',
          role: 'progressbar',
          'aria-valuemin': '0',
          'aria-valuemax': '100',
          'aria-valuenow': String(v),
          'aria-label': name + ' ' + kind + ' usage ' + v + ' percent. ' + resetLine,
        },
        h('div', {
          className:
            'fill usage-fill' +
            (tone === 'capped' ? ' is-capped' : '') +
            (tone === 'warn' ? ' is-warn' : ''),
          'aria-hidden': 'true',
          style: { width: v + '%' },
        }),
        Number.isFinite(stopAt)
          ? h('span', {
              className: 'usage-stop',
              'aria-hidden': 'true',
              style: { left: pct(stopAt) + '%' },
              title: 'Stop at ' + pct(stopAt) + '%',
            })
          : null,
      ),
      h('span', { className: 'usage-pct' }, v + '%'),
      h('span', { className: 'usage-at' }, resetLine),
      meta.line,
    );
  }

  /**
   * Source and age under a weekly or session meter. A hand meter with no source says so; a
   * generated reading also greys out when the generator has stopped.
   */
  function meterSourceLine(slot, options, nowMs) {
    const windowMs = TIDE_WINDOWS[(options && options.windowKey) || 'grokBot'];
    const forced = !!(options && options.allStale) && slot.origin === 'generated';
    const line = srcAge(slot.source || 'posted by hand', slot.at, windowMs, nowMs, forced);
    const stale = forced || freshnessLabel(slot.at, windowMs, nowMs).state === 'stale';
    return { line, staleClass: stale ? ' is-stale-field' : '' };
  }

  function sessionRow(slot, now, stopAt) {
    if (!slot || typeof slot !== 'object' || !Number.isFinite(slot.percent)) {
      return null;
    }
    const resumed = sessionResetPassed(slot, now);
    const tone = resumed ? 'ok' : usageMeterTone(slot, now, stopAt);
    const resetAttr = slot.resetsAt || '';
    const resetLine = usageResetLine(slot, { weekly: false });
    const v = pct(slot.percent);
    const threshold = Number.isFinite(stopAt) ? stopAt : 80;
    const meta = meterSourceLine(slot, { windowKey: 'claudeSession' }, now);
    return h(
      'div',
      {
        className: usageRowClass('usage-row usage-session', tone, resumed) + meta.staleClass,
        'data-usage-row': '1',
        'data-session-row': '1',
        'data-usage-percent': String(slot.percent),
        'data-usage-resets-at': resetAttr,
        'data-usage-stop-at': String(threshold),
        'data-session-resets-at': resetAttr,
        'data-session-percent': String(slot.percent),
      },
      usageLabel('Claude', 'session', resetAttr, { weekly: false }),
      h(
        'div',
        {
          className: 'usage-bar usage-live-only',
          role: 'progressbar',
          'aria-valuemin': '0',
          'aria-valuemax': '100',
          'aria-valuenow': String(v),
          'aria-label': 'Claude session usage ' + v + ' percent. ' + resetLine,
        },
        h('div', {
          className:
            'fill usage-fill' +
            (tone === 'capped' ? ' is-capped' : '') +
            (tone === 'warn' ? ' is-warn' : ''),
          'aria-hidden': 'true',
          style: { width: v + '%' },
        }),
        h('span', {
          className: 'usage-stop',
          'aria-hidden': 'true',
          style: { left: pct(threshold) + '%' },
          title: 'Stop at ' + pct(threshold) + '%',
        }),
      ),
      h('span', { className: 'usage-pct usage-live-only' }, v + '%'),
      h('span', { className: 'usage-at usage-live-only' }, resetLine),
      h(
        'span',
        { className: 'usage-at usage-resumed-only' },
        resetLine === 'reset time unknown'
          ? 'waiting for a new reading'
          : resetLine + ' · waiting for a new reading',
      ),
      meta.line,
    );
  }

  // Re-checks the meters once a minute so a reset time that passes while the page is open
  // flips the meter to Reset without a fetch.
  let meterClockTimer = 0;
  function startMeterClock(data) {
    if (meterClockTimer) {
      clearInterval(meterClockTimer);
    }
    meterClockTimer = setInterval(() => {
      const section = root.querySelector('section.usage');
      if (!section || current !== data) {
        clearInterval(meterClockTimer);
        meterClockTimer = 0;
        return;
      }
      section.replaceWith(usageBlock(data.usage));
    }, 60000);
  }

  // ---- Meter display (rules live in meters.js, shared with the command-line tools) ----------


  // ---- Board rules (waiting on you, project groups, short card text) -------------------------

  const escapeRe = (text) => String(text).replace(/[.*+?^${}()|[\]\\]/g, '\\$&');

  /**
   * True when a project's "waiting on" text names the owner as someone who must act.
   * A parenthetical past approval, e.g. "Deploy (John approved)", does not count: the owner
   * already acted. Without an owner name nothing can be attributed to the owner.
   */
  function waitsOnOwner(waitingOn, owner) {
    const who = typeof owner === 'string' ? owner.trim() : '';
    if (!who || typeof waitingOn !== 'string') {
      return false;
    }
    const name = escapeRe(who);
    const text = waitingOn.replace(
      new RegExp(
        '\\(\\s*' + name + "(?:'s)?\\s+(?:already\\s+)?(?:approved|ok(?:ed|'d)|said yes)[^)]*\\)",
        'gi',
      ),
      ' ',
    );
    return new RegExp('\\b' + name + '\\b', 'i').test(text);
  }

  /**
   * The one list behind every "waiting on you" count (header, Waiting on you card, spoken
   * answers): open decisions, plus projects in the waiting state whose "waiting on" names the
   * owner. Projects waiting on someone or something else are "blocked", never "waiting".
   */
  function waitingOnYouItems(openDecisions, projects, owner) {
    const items = (Array.isArray(openDecisions) ? openDecisions : []).map((d) => ({
      kind: 'decision',
      decision: d,
    }));
    for (const p of Array.isArray(projects) ? projects : []) {
      if (projState(p) === 'waiting' && waitsOnOwner(p.waiting_on, owner)) {
        items.push({ kind: 'project', project: p });
      }
    }
    return items;
  }

  /** Display group of a project: waiting (on the owner), blocked, processing, done, canceled. */
  function projectGroup(p, owner) {
    const state = projState(p);
    if (state === 'waiting') {
      return waitsOnOwner(p.waiting_on, owner) ? 'waiting' : 'blocked';
    }
    return state;
  }

  const GROUP_ORDER = ['waiting', 'blocked', 'processing', 'done', 'canceled'];
  const GROUP_LABELS = {
    waiting: 'Waiting on you',
    blocked: 'Blocked',
    processing: 'Processing',
    done: 'Done',
    canceled: 'Canceled',
  };

  /** Projects split by display group, each group kept in last-touched order. */
  function groupProjects(projects, owner) {
    const groups = { waiting: [], blocked: [], processing: [], done: [], canceled: [] };
    for (const p of Array.isArray(projects) ? projects : []) {
      groups[projectGroup(p, owner)].push(p);
    }
    return groups;
  }

  /** Product family of a release card: "Burl v0.6.3" -> "Burl"; otherwise the whole name. */
  function projectFamily(name) {
    const m = /^(.+?)\s+v\d+(?:\.\d+)*/.exec(String(name || ''));
    return m ? m[1] : String(name || '');
  }

  /**
   * One summary line per family of finished projects, e.g.
   * "Burl: 12 releases shipped, latest v0.6.3". The list is in last-touched order, so the
   * first card of a family is its latest.
   */
  function doneSummaryLines(doneProjects) {
    const families = new Map();
    for (const p of Array.isArray(doneProjects) ? doneProjects : []) {
      const family = projectFamily(p.name);
      if (!families.has(family)) {
        families.set(family, []);
      }
      families.get(family).push(p);
    }
    return [...families.entries()].map(([family, list]) => {
      const version = /\bv\d+(?:\.\d+)*/.exec(String(list[0].name || ''));
      const count = list.length;
      const noun = version
        ? count === 1
          ? 'release'
          : 'releases'
        : count === 1
          ? 'item'
          : 'items';
      return (
        family +
        ': ' +
        count +
        ' ' +
        noun +
        ' shipped' +
        (version ? ', latest ' + version[0] : '')
      );
    });
  }

  /** How many completed items one "page" shows. */
  const DONE_PAGE = 20;

  /**
   * Which completed items show when the Done group is expanded, and which controls go under
   * them. The list is newest first. `shown` is how many the reader has asked for; it is
   * rounded up to whole pages of DONE_PAGE and never below one page.
   * Returns { count, more, less }: items to show, whether "Show 20 more" appears, and
   * whether "Show less" appears (once more than one page is showing).
   */
  function doneWindow(total, shown) {
    const asked = Number.isFinite(shown) ? shown : DONE_PAGE;
    const pages = Math.max(1, Math.ceil(asked / DONE_PAGE));
    const count = Math.min(total, pages * DONE_PAGE);
    return { count, more: count < total, less: count > DONE_PAGE };
  }

  /** Cut text to at most `max` characters at a word boundary, adding an ellipsis. */
  function clipWords(text, max) {
    const s = typeof text === 'string' ? text.trim() : '';
    if (s.length <= max) {
      return s;
    }
    const cut = s.slice(0, max);
    const space = cut.lastIndexOf(' ');
    return (space > max * 0.5 ? cut.slice(0, space) : cut).replace(/[\s,;:.\-]+$/, '') + '\u2026';
  }

  /** Short age without "ago", e.g. "3d", "5h", "12m". */
  function shortAge(ms, nowMs) {
    if (!Number.isFinite(ms) || ms <= 0) {
      return '';
    }
    return agoText(ms, nowMs).replace(/ ago$/, '');
  }

  // ---- Refresh label: publish time and reading ages ------------------------------------------

  /**
   * A reading older than this is marked stale on the Refresh label. One hour: during active work
   * the shared weekly allowance moves several points an hour, so an older reading can already be
   * well behind the real number (Dec 27: 83.8% posted at 1:41 PM while real usage was 91% at
   * 4:00 PM). The meter cards keep their own longer grey-out windows.
   */
  const REFRESH_STALE_MS = 60 * 60 * 1000;

  /** A reading time up to this far ahead of now is clock skew, not a future reading. */
  const FUTURE_SLACK_MS = 5 * 60 * 1000;

  /** A meter percent as stored, keeping one decimal (83.8%), unlike the rounded card number. */
  function refreshPercentText(value) {
    const n = Math.max(0, Math.min(100, Number(value) || 0));
    return Math.round(n * 10) / 10 + '%';
  }

  /** "under 1m", "45m", "2h 20m" or "3d 4h" for an age in milliseconds. */
  function readingAgeText(ageMs) {
    const min = Math.max(0, Math.floor(ageMs / 60000));
    if (min < 1) {
      return 'under 1m';
    }
    if (min < 60) {
      return min + 'm';
    }
    if (min < 1440) {
      const rest = min % 60;
      return Math.floor(min / 60) + 'h' + (rest ? ' ' + rest + 'm' : '');
    }
    const hours = Math.floor((min % 1440) / 60);
    return Math.floor(min / 1440) + 'd' + (hours ? ' ' + hours + 'h' : '');
  }

  /**
   * One line per meter for the Refresh label, e.g. "Grok Bot 83.8% · reading 2h 20m old", with
   * " · stale" added once the reading is older than REFRESH_STALE_MS. A meter with no reading
   * says "no reading"; a reading with no usable time says "reading age unknown" and is stale.
   * @returns {{ key: string, text: string, stale: boolean }[]} In meter display order.
   */
  function refreshMeterLines(usage, nowMs) {
    const slots = usage && typeof usage === 'object' ? usage : {};
    return TideMeters.METERS.map((def) => {
      const name = METER_NAMES[def.key] || def.label;
      if (TideMeters.isFreeMeter(def.key)) {
        const free = TideMeters.freeUseView(def.key, slots[def.key], nowMs);
        return { key: def.key, text: name + ' · ' + freeUseLines(free, nowMs).join(' · '), stale: false };
      }
      const view = TideMeters.meterView(def.key, slots[def.key], nowMs);
      if (view.percent == null || view.state === 'nodata') {
        return { key: def.key, text: name + ' · no reading', stale: false };
      }
      const assumed = view.state === 'reset';
      const shown = refreshPercentText(view.percent) + (assumed ? ' (assumed since reset)' : '');
      if (assumed) {
        // The stored time belongs to the reading before the reset, not to the assumed 0%.
        return { key: def.key, text: name + ' ' + shown, stale: false };
      }
      if (!Number.isFinite(view.updatedMs)) {
        return {
          key: def.key,
          text: name + ' ' + shown + ' · reading age unknown · stale',
          stale: true,
        };
      }
      if (view.updatedMs > nowMs + FUTURE_SLACK_MS) {
        return {
          key: def.key,
          text: name + ' ' + shown + ' · reading time is in the future · stale',
          stale: true,
        };
      }
      const age = Math.max(0, nowMs - view.updatedMs);
      const stale = age > REFRESH_STALE_MS;
      return {
        key: def.key,
        text:
          name + ' ' + shown + ' · reading ' + readingAgeText(age) + ' old' + (stale ? ' · stale' : ''),
        stale,
      };
    });
  }

  /**
   * One free-tier meter (ChatGPT, Gemini, Copilot). It never shows a percentage, because no
   * source reports one: it shows when the model was last used and how old that is, the runs
   * counted in the current window (against 2,000 a month for Copilot), and a limit-hit message
   * with its stated reset. With no use recorded in the current window it says "no recent use".
   */
  function freeMeterRow(def, slot, nowMs) {
    const view = TideMeters.freeUseView(def.key, slot, nowMs);
    const lines = freeUseLines(view, nowMs);
    return h(
      'div',
      {
        className: 'meter meter-free' + (view.state === 'none' ? ' is-grey-meter' : ''),
        'data-meter': def.key,
        'data-meter-state': view.state === 'none' ? 'norecent' : view.state,
      },
      h(
        'div',
        { className: 'meter-top' },
        h(
          'div',
          { className: 'meter-id' },
          h('span', { className: 'meter-name' }, def.label),
          h('span', { className: 'meter-kind' }, 'Free tier'),
        ),
        view.state === 'capped' ? h('span', { className: 'meter-chip stale' }, 'Limit hit') : null,
      ),
      ...lines.map((text) => h('div', { className: 'meter-updated' }, text)),
    );
  }

  /** Text lines for one free-tier view, shared by the meter card and the Refresh label. */
  function freeUseLines(view, nowMs) {
    if (view.state === 'none') {
      return ['no recent use'];
    }
    const lines = [];
    if (Number.isFinite(view.lastUsedMs)) {
      lines.push(
        'Last used ' +
          meterStampText(view.lastUsedMs) +
          ' · ' +
          readingAgeText(Math.max(0, nowMs - view.lastUsedMs)) +
          ' ago',
      );
    } else {
      lines.push('Last used time unknown');
    }
    if (view.runs > 0) {
      lines.push(
        view.cap
          ? view.runs + ' of ' + view.cap.toLocaleString('en-US') + ' counted this month'
          : view.runs + (view.runs === 1 ? ' run' : ' runs') + ' counted in this window',
      );
    }
    if (view.state === 'capped') {
      const until = Number.isFinite(view.resetsAtMs)
        ? ' until ' + meterStampText(view.resetsAtMs)
        : ' (reset time not stated)';
      lines.push('Limit hit' + until + (view.limitMessage ? ' · ' + view.limitMessage : ''));
    }
    return lines;
  }

  /**
   * The Refresh button text after a successful refresh: the time the data was published, never
   * the time of the click, so it cannot suggest the readings are newer than the published file.
   */
  function refreshButtonLabel(data) {
    const published = Date.parse((data && data.updatedIso) || '');
    if (!Number.isFinite(published)) {
      return 'Publish time unknown';
    }
    // Add the day when the publish was not today, so the clock time is not ambiguous.
    const day = (ms) =>
      new Date(ms).toLocaleDateString('en-US', { timeZone: 'America/Los_Angeles' });
    if (day(published) !== day(Date.now())) {
      const date = new Date(published).toLocaleDateString('en-US', {
        timeZone: 'America/Los_Angeles',
        month: 'short',
        day: 'numeric',
      });
      return 'Published ' + date + ', ' + meterClock(published);
    }
    return 'Published ' + meterClock(published);
  }

  // Exposed for the board-rule tests (tools/site-board.test.mjs). The page itself does not read it.
  globalThis.TideNotesBoard = Object.freeze({
    waitsOnOwner,
    waitingOnYouItems,
    projectGroup,
    groupProjects,
    doneSummaryLines,
    clipWords,
    doneWindow,
    readingAgeText,
    refreshMeterLines,
    refreshButtonLabel,
    REFRESH_STALE_MS,
    freeUseLines,
    DONE_PAGE,
  });

  /** Pacific stamp for meter lines, e.g. "Dec 24, 7:23 PM". No zone suffix (John's layout rule). */
  function meterStampText(ms) {
    if (!Number.isFinite(ms)) {
      return '';
    }
    return new Date(ms).toLocaleString('en-US', {
      timeZone: 'America/Los_Angeles',
      weekday: 'short',
      month: 'short',
      day: 'numeric',
      hour: 'numeric',
      minute: '2-digit',
    });
  }

  /** Drop a " PT" zone suffix from stored text such as project status lines. */
  function stripZone(text) {
    return typeof text === 'string' ? text.replace(/(\d\s?[AP]M)\s+PT\b/g, '$1') : text;
  }

  /** Compact time left until `untilMs`, e.g. "3d 7h", "1h 12m", "9m". */
  function leftText(untilMs, nowMs) {
    if (!Number.isFinite(untilMs)) {
      return '';
    }
    const totalMin = Math.max(0, Math.floor((untilMs - nowMs) / 60000));
    const days = Math.floor(totalMin / 1440);
    const hours = Math.floor((totalMin % 1440) / 60);
    const minutes = totalMin % 60;
    if (days > 0) {
      return days + 'd ' + hours + 'h';
    }
    if (hours > 0) {
      return hours + 'h ' + minutes + 'm';
    }
    return minutes + 'm';
  }

  /** Age of a reading, e.g. "2d ago", "7h ago", "12m ago". */
  function agoText(updatedMs, nowMs) {
    if (!Number.isFinite(updatedMs)) {
      return '';
    }
    const min = Math.max(0, Math.floor((nowMs - updatedMs) / 60000));
    if (min >= 1440) {
      return Math.floor(min / 1440) + 'd ago';
    }
    if (min >= 60) {
      return Math.floor(min / 60) + 'h ago';
    }
    return min + 'm ago';
  }

  const METER_NAMES = {
    claudeSession: 'Claude',
    claude: 'Claude',
    muse: 'Kaida',
  };
  const KIND_LABELS = { weekly: 'Weekly', session: 'Session', daily: 'Daily', monthly: 'Monthly' };

  /**
   * One meter card. Layout: name, kind label (WEEKLY / SESSION) and a state chip on top, with
   * the percent and "used" beside them; time left; the bar; the reset time; the updated line.
   * One rule for old readings: cyan only for a fresh measured reading. A stale reading keeps a
   * readable muted number, a "Stale" chip and a hatched, outlined bar. A 0% assumed after a
   * reset is never a fresh reading: it is muted and labeled "Assumed since reset".
   * Yellow outline past the stop line (80%), red outline at 100%; the percent takes the same
   * color as its outline.
   */
  function meterRow(def, slot, stopAt, nowMs, compact) {
    const view = TideMeters.meterView(def.key, slot, nowMs);
    const shown = view.percent == null ? 0 : pct(view.percent);
    const assumed = view.state === 'reset';
    const tone =
      view.state === 'reading'
        ? usageMeterTone(
            {
              percent: view.percent,
              resetsAt: Number.isFinite(view.nextResetMs)
                ? new Date(view.nextResetMs).toISOString()
                : new Date(nowMs + 1).toISOString(),
            },
            nowMs,
            stopAt,
          )
        : 'ok';
    const grey = view.tone === 'grey';
    const name = METER_NAMES[def.key] || def.label;
    const kind = KIND_LABELS[def.kind] || def.kind;
    const left = Number.isFinite(view.nextResetMs) ? leftText(view.nextResetMs, nowMs) : '';
    let resetLine;
    if (view.state === 'nodata') {
      resetLine = 'No reading posted yet';
    } else if (Number.isFinite(view.nextResetMs)) {
      resetLine =
        (assumed ? 'Next reset ' : 'Resets ') + meterStampText(view.nextResetMs);
    } else if (def.kind === 'session' && assumed) {
      resetLine = 'No active session';
    } else {
      resetLine = 'Reset time unknown';
    }
    let updatedLine = '';
    if (view.state !== 'nodata') {
      updatedLine = Number.isFinite(view.updatedMs)
        ? (assumed ? 'Last reading ' : 'Updated ') +
          meterStampText(view.updatedMs) +
          ' \u00b7 ' +
          agoText(view.updatedMs, nowMs)
        : 'Update time unknown';
    }
    const age = shortAge(view.updatedMs, nowMs);
    const chips = [];
    if (assumed) {
      chips.push(h('span', { className: 'meter-chip assumed' }, 'Assumed since reset'));
    }
    if (view.stale) {
      chips.push(
        h('span', { className: 'meter-chip stale' }, 'Stale' + (age ? ' \u00b7 ' + age : '')),
      );
    }
    const outline = tone === 'capped' ? ' is-capped' : tone === 'warn' ? ' is-warn' : '';
    const look = assumed ? ' is-assumed' : view.stale ? ' is-stale-meter' : grey ? ' is-grey-meter' : '';
    return h(
      'div',
      {
        className:
          'meter' +
          (compact ? ' meter-compact' : '') +
          outline +
          (assumed ? ' is-reset' : '') +
          look,
        'data-meter': def.key,
        'data-meter-state': view.state,
        'data-meter-tone': view.tone,
        'data-meter-assumed': assumed ? 'true' : 'false',
        'data-meter-stale': view.stale ? 'true' : 'false',
      },
      h(
        'div',
        { className: 'meter-top' },
        h(
          'div',
          { className: 'meter-id' },
          h('span', { className: 'meter-name' }, name),
          h('span', { className: 'meter-kind' }, kind),
          left
            ? h(
                'span',
                { className: 'meter-left', 'data-resets-at': String(view.nextResetMs) },
                left + ' left',
              )
            : null,
        ),
        h(
          'span',
          { className: 'meter-pct' },
          view.percent == null ? '\u2013' : shown + '%',
          view.percent == null ? null : h('span', { className: 'meter-used' }, ' used'),
        ),
      ),
      h(
        'div',
        {
          className: 'meter-bar',
          role: 'progressbar',
          'aria-valuemin': '0',
          'aria-valuemax': '100',
          'aria-valuenow': String(shown),
          'aria-label':
            def.label +
            ' usage ' +
            (view.percent == null ? 'unknown' : shown + ' percent used') +
            (assumed ? ', assumed since reset' : view.stale ? ', stale' : ''),
        },
        h('div', {
          className: 'meter-fill' + outline,
          'aria-hidden': 'true',
          style: { width: (view.percent == null ? 0 : shown) + '%' },
        }),
      ),
      chips.length ? h('div', { className: 'meter-chips' }, ...chips) : null,
      h('div', { className: 'meter-reset' }, resetLine),
      updatedLine ? h('div', { className: 'meter-updated' }, updatedLine) : null,
    );
  }

  /**
   * Free-tier reference for the free tools the team uses. Static facts from official pages,
   * checked Dec 27, 2026. "Not published" means the vendor gives no number.
   */
  const FREE_TIER = [
    {
      tool: 'ChatGPT Free',
      models:
        'GPT-6 Luna, GPT-6.1 Terra, GPT-5 Thinking Mini (pricing page). The Help Center FAQ still says GPT-5.6 Luna.',
      limits:
        'Everyday text chats unlimited, subject to abuse safeguards. Uploads, data analysis and image creation are limited; no numbers published.',
      reset: 'ChatGPT shows the reset time when a tool limit is hit.',
      source: 'https://chatgpt.com/pricing',
    },
    {
      tool: 'Gemini app (no AI plan)',
      models: 'Auto: mostly Flash-Lite; prompts needing deeper reasoning may go to Flash or Pro.',
      limits: 'Compute-based "standard limits"; no number published.',
      reset: 'Refreshes every 5 hours until the weekly limit is reached.',
      source: 'https://support.google.com/gemini/answer/16275805',
    },
    {
      tool: 'Gemini API free tier',
      models: 'Free-of-charge models include Gemini 4 Hydrogen, used by the scripted reviews.',
      limits: 'Per-model requests per minute and per day; see the rate-limits page.',
      reset: 'Daily request limits reset at midnight Pacific.',
      source: 'https://ai.google.dev/gemini-api/docs/rate-limits',
    },
    {
      tool: 'GitHub Copilot Free',
      models: 'Auto model selection only.',
      limits:
        '2,000 completions a month, plus an AI-credit allowance for chat and agents; credit amount not published.',
      reset: 'Monthly. The reset day and time are not stated on the plans page.',
      source: 'https://docs.github.com/en/copilot/get-started/plans',
    },
    {
      tool: 'Kaida (Muse)',
      models: 'Muse.',
      limits: 'No published limit found.',
      reset: "Weekly, Sundays 4:58 AM (from Kaida's usage lines).",
      source: '',
    },
  ];

  /** Free-tier model info section, collapsed by default to keep the phone view short. */
  function freeTierSection() {
    return h(
      'details',
      { className: 'freetier', 'aria-label': 'Free-tier model info' },
      h(
        'summary',
        {},
        'FREE-TIER MODELS ',
        h('span', { className: 'count' }, 'checked Dec 27, 2026'),
      ),
      ...FREE_TIER.map((row) =>
        h(
          'article',
          { className: 'ft-row' },
          h('h3', {}, row.tool),
          h('div', { className: 'ft-line' }, h('b', {}, 'Models: '), row.models),
          h('div', { className: 'ft-line' }, h('b', {}, 'Limits: '), row.limits),
          h('div', { className: 'ft-line' }, h('b', {}, 'Resets: '), row.reset),
          row.source
            ? h('div', { className: 'ft-src' }, row.source.replace(/^https:\/\//, ''))
            : null,
        ),
      ),
    );
  }

  /**
   * All meters: Grok Bot, the Claude pair on one row, Kaida, ChatGPT, Gemini, Copilot, then
   * free-tier info. Meters with no reading are collapsed into one row,
   * "No reading yet: ChatGPT, Gemini, Copilot", instead of one empty card each.
   */
  function usageBlock(usage) {
    const slots = usage && typeof usage === 'object' ? usage : {};
    const now = Date.now();
    const stopAt = Number.isFinite(slots.stopAt) ? slots.stopAt : 80;
    const byKey = {};
    TideMeters.METERS.forEach((def) => {
      byKey[def.key] = def;
    });
    const missing = [];
    const card = (def, compact) => {
      if (TideMeters.isFreeMeter(def.key)) {
        return freeMeterRow(def, slots[def.key], now);
      }
      if (TideMeters.meterView(def.key, slots[def.key], now).state === 'nodata') {
        missing.push(def.label);
        return null;
      }
      return meterRow(def, slots[def.key], stopAt, now, compact);
    };
    const grok = card(byKey.grokBot, false);
    const session = card(byKey.claudeSession, true);
    const weekly = card(byKey.claude, true);
    const pair =
      session && weekly
        ? h(
            'div',
            { className: 'meter-pair', 'aria-label': 'Claude session and weekly' },
            session,
            weekly,
          )
        : session || weekly;
    const muse = card(byKey.muse, false);
    const extras = [
      card(byKey.chatgpt, false),
      card(byKey.gemini, false),
      card(byKey.copilot, false),
    ];
    return h(
      'section',
      { className: 'usage', 'aria-label': 'Usage', 'data-stop-at': String(stopAt) },
      h('h2', {}, 'USAGE'),
      grok,
      pair,
      muse,
      ...extras,
      missing.length
        ? h(
            'div',
            { className: 'meter-missing', 'data-missing-meters': missing.join(',') },
            'No reading yet: ' + missing.join(', '),
          )
        : null,
      h(
        'p',
        { className: 'usage-note' },
        'Cyan means a fresh reading. Muted with a hatched bar means stale. ' +
          'Muted "0%" marked "Assumed since reset" was not measured. Yellow outline past ' +
          pct(stopAt) +
          '%, red at 100%.',
      ),
      freeTierSection(),
    );
  }

  /** Accuracy table moved off the main scroll: one summary line that opens the full table. */
  function accuracyDetails(generated, nowMs, allStale) {
    const table = accuracyTable(generated, nowMs, allStale);
    if (!table) {
      return null;
    }
    const rows = generated.accuracy.filter((row) => row && typeof row === 'object').length;
    return h(
      'details',
      { className: 'accuracy-details' },
      h('summary', {}, 'Accuracy: ' + rows + (rows === 1 ? ' row' : ' rows') + ' (tap to open)'),
      table,
    );
  }

  function archiveSection(items, owner) {
    if (!items.length) {
      return null;
    }
    return h(
      'details',
      { className: 'archive' },
      h('summary', {}, 'ARCHIVE ', h('span', { className: 'count' }, String(items.length))),
      ...items.map((p) => projectCard(p, owner)),
    );
  }
  const lsGet = (k, d) => {
    try {
      return JSON.parse(localStorage.getItem(k)) ?? d;
    } catch {
      return d;
    }
  };

  function render(data, env) {
    current = data;
    const st = {
      focus: false,
      doneOpen: false,
      doneShown: 20,
      selected: (data.bots[0] || {}).name,
      local: lsGet('local-' + (data.stamp || ''), {}),
    };
    const name = data.name || '';
    // Only strings reach the cards (odd data in the file can't blank the app); at most 50, text capped
    const str = (v, max = 300) => (typeof v === 'string' ? v.slice(0, max) : '');
    // Bots are cleaned like projects: only strings and numbers of the expected kind reach the page.
    const cleanItem = (i) => ({
      since: str(i && i.since, 40),
      text: str(i && i.text, 160),
      source: str(i && i.source, 80),
    });
    const cleanBot = (b) =>
      b && typeof b === 'object'
        ? {
            ...b,
            name: str(b.name, 60),
            last: str(b.last, 300),
            lastAt: str(b.lastAt, 40),
            lastSource: str(b.lastSource, 120),
            lastOrigin: str(b.lastOrigin, 20),
            open: Array.isArray(b.open) ? b.open.slice(0, 5).map(cleanItem) : [],
            openCount: Number.isFinite(b.openCount) ? b.openCount : undefined,
          }
        : {};
    const bots = (Array.isArray(data.bots) ? data.bots : []).map(cleanBot);
    const transcript = h(
      'div',
      { className: 'speech' },
      'Standing by' + (name ? ', ' + name : '') + '.',
    );
    const hud = h('div', { className: 'hud is-booting' });

    function speak(text) {
      transcript.textContent = text;
      hud.classList.add('is-speaking');
      clearTimeout(speakTimer);
      const done = () => hud.classList.remove('is-speaking');
      try {
        if (!window.speechSynthesis) throw 0;
        speechSynthesis.cancel();
        const u = new SpeechSynthesisUtterance(text);
        u.pitch = 0.95;
        u.onend = done;
        u.onerror = done;
        speechSynthesis.speak(u);
      } catch {
        speakTimer = setTimeout(done, 3200);
      }
    }
    const decisions = () =>
      (data.decisions || []).map((d) => ({ ...d, state: st.local[d.id] || d.state || 'open' }));
    const open = () => decisions().filter((d) => d.state === 'open');
    const flagged = bots.filter((b) => b.status === 'paused' || b.status === 'blocked').length;
    const flagLine = () =>
      flagged === 0
        ? 'None are paused or blocked.'
        : `${flagged} ${flagged === 1 ? 'is' : 'are'} paused or blocked.`;
    const n = (k, one, many) => `${k} ${k === 1 ? one : many}`;
    const cleanProject = (p) => ({
      name: str(p.name, 120),
      percent: p.percent,
      state: p.state,
      status: str(p.status),
      waiting_on: str(p.waiting_on),
      owner: str(p.owner, 60),
      updated: str(p.updated, 60),
      updatedAt: str(p.updatedAt, 40),
      lastActivity:
        p.lastActivity && typeof p.lastActivity === 'object'
          ? {
              at: str(p.lastActivity.at, 40),
              text: str(stripZone(p.lastActivity.text), 180),
              source: str(p.lastActivity.source, 80),
            }
          : null,
      commitsLast7d: Number.isFinite(p.commitsLast7d) ? p.commitsLast7d : undefined,
      autoClosed: p.autoClosed === true,
      closedReason: str(p.closedReason, 200),
      zombie: p.zombie === true,
      zombieSince: str(p.zombieSince, 40),
      fromGit: p.fromGit === true,
    });
    const pickProjects = (list) =>
      Array.isArray(list)
        ? sortByTouch(
            list
              .filter(
                (p) => p && typeof p === 'object' && typeof p.name === 'string' && p.name.trim(),
              )
              .slice(0, 50)
              .map(cleanProject),
          )
        : [];
    const projects = pickProjects(data.projects);
    const archived = pickProjects(data.archive);
    const owner = name;
    // One source of truth for "waiting on you": open decisions plus projects waiting on the owner.
    const waitingOnYou = () => waitingOnYouItems(open(), projects, owner);
    const projGroups = () => groupProjects(projects, owner);
    const projWaiting = () => projGroups().waiting;
    const projLine = () => {
      if (!projects.length) return '';
      const g = projGroups();
      const parts = [];
      if (g.waiting.length) parts.push(`${g.waiting.length} waiting on you: ` + g.waiting.map((p) => `${p.name} on ${p.waiting_on || 'something'}`).join('; '));
      if (g.blocked.length) parts.push(`${g.blocked.length} blocked on someone or something else`);
      return ` ${n(projects.length, 'project', 'projects')} tracked${parts.length ? ', ' + parts.join(', ') : ''}.`;
    };
    const computerLine = () => (data.computer ? data.computer.spoken || '' : '');

    const actions = {
      brief() {
        const o = open();
        const first = o[0]
          ? ` The one to do first is ${o[0].title.replace(/\.$/, '').toLowerCase()}.`
          : ' Nothing is waiting on you.';
        speak(
          `Good morning${name ? ', ' + name : ''}. ${n(bots.length, 'bot', 'bots')} on the roster. ${flagLine()} ${computerLine()} ${n(waitingOnYou().length, 'item is', 'items are')} waiting on you.${projLine()}${first}`,
        );
      },
      status() {
        const u = data.usage || {};
        const stopAt = Number.isFinite(u.stopAt) ? u.stopAt : 80;
        const usageSpeak = (name, slot, options) => {
          if (!slot || !Number.isFinite(slot.percent)) {
            return '';
          }
          const weekly = !options || options.weekly !== false;
          const now = Date.now();
          let reset = ' Reset time unknown.';
          if (weekly) {
            const rolled = slot.resetsAt ? rollForwardReset(slot.resetsAt, now) : '';
            if (rolled) {
              reset = ` Reset ${formatResetAt(rolled)}, ${formatTimeLeft(rolled, now)}.`;
            }
          } else if (slot.resetsAt && Number.isFinite(Date.parse(slot.resetsAt))) {
            const when = formatSessionResumeTime(slot.resetsAt, now);
            reset =
              Date.parse(slot.resetsAt) > now
                ? ` Resets ${when}, ${formatTimeLeft(slot.resetsAt, now)}.`
                : ` Resumed ${when}.`;
          }
          return ` ${name} usage ${pct(slot.percent)} percent.${reset}`;
        };
        const grok = usageSpeak('Grok Bot weekly', u.grokBot);
        const claude = usageSpeak('Claude weekly', u.claude);
        const session = sessionResetPassed(u.claudeSession, Date.now())
          ? ' Claude session has resumed and is waiting for a new reading.'
          : usageSpeak('Claude session', u.claudeSession, { weekly: false });
        const muse = usageSpeak('Muse weekly', u.muse);
        const stop =
          grok || claude
            ? ` Development stops around ${pct(stopAt)} percent Grok Bot weekly usage.`
            : '';
        speak(
          `Status report. ${flagLine()} ${data.statusLine || ''}${grok}${claude}${session}${muse}` +
            `${stop} ${n(waitingOnYou().length, 'item is', 'items are')} waiting on you. ` +
            `Data as of ${data.updated}.`,
        );
      },
      waiting() {
        const items = waitingOnYou();
        const titles = items.map((it) =>
          it.kind === 'decision' ? it.decision.title : `${it.project.name} on ${it.project.waiting_on || 'you'}`,
        );
        speak(
          items.length
            ? `${n(items.length, 'item needs', 'items need')} you. ${titles.join('. Next: ')}. Approve and Later only change this screen.`
            : 'Nothing is waiting on you.',
        );
      },
      projects() {
        speak(
          projects.length
            ? projects
                .slice(0, 8)
                .map(
                  (p) =>
                    `${p.name}, about ${pct(p.percent)} percent, ${projState(p) === 'waiting' ? 'waiting on ' + (p.waiting_on || p.status || 'something') : p.status || STATES[projState(p)]}`,
                )
                .join('. ') +
                '.' +
                (projects.length > 8 ? ` And ${projects.length - 8} more.` : '')
            : 'No projects listed yet.',
        );
      },
      focus() {
        st.focus = !st.focus;
        hud.classList.toggle('is-focus', st.focus);
        speak(st.focus ? 'Focus mode on. Panels dimmed, motion calmed.' : 'Focus mode off.');
        draw();
      },
    };
    function setLocal(id, state) {
      st.local[id] = state;
      localStorage.setItem('local-' + (data.stamp || ''), JSON.stringify(st.local));
      draw();
    }

    /**
     * Waiting on you, above Usage. Empty: one quiet line. With items: the strongest card on
     * the page. The count is waitingOnYou().length, the same list the header uses.
     */
    function waitingPanel(o, later) {
      const items = waitingOnYou();
      if (!items.length && !later.length) {
        return h(
          'section',
          { className: 'waiting-line', 'aria-label': 'Waiting on you', 'data-waiting-count': '0' },
          'Nothing waiting on you',
        );
      }
      return h(
        'section',
        {
          className: 'panel waiting-card' + (items.length ? ' has-items' : ''),
          'aria-label': 'Waiting on you',
          'data-waiting-count': String(items.length),
        },
        h('h2', {}, 'WAITING ON YOU ', h('span', { className: 'count' }, String(items.length))),
        items.length ? null : h('div', { className: 'empty' }, 'Nothing waiting on you'),
        ...items.map((it) => {
          if (it.kind === 'project') {
            const p = it.project;
            return h(
              'article',
              { className: 'item waiting-project' },
              h('div', { className: 'from' }, 'Project' + (p.updated ? ' \u00b7 ' + stripZone(p.updated) : '')),
              h('h3', {}, p.name),
              h(
                'div',
                { className: 'detail' },
                h('b', {}, 'Waiting on: '),
                stripZone(p.waiting_on || 'you'),
              ),
            );
          }
          const d = it.decision;
          return h(
            'article',
            { className: 'item' },
            h('div', { className: 'from' }, `${d.from} \u00b7 ${d.since}`),
            h('h3', {}, d.title),
            h('div', { className: 'detail' }, stripZone(d.detail)),
            h(
              'div',
              { className: 'actions' },
              h(
                'button',
                {
                  type: 'button',
                  className: 'act primary',
                  onclick: () => setLocal(d.id, 'approved'),
                },
                'Approve',
              ),
              h(
                'button',
                { type: 'button', className: 'act', onclick: () => setLocal(d.id, 'later') },
                'Later',
              ),
            ),
          );
        }),
        later.length
          ? h(
              'div',
              { className: 'later-wrap' },
              h('h2', {}, 'LATER ', h('span', { className: 'count' }, later.length)),
              later.map((d) =>
                h(
                  'article',
                  { className: 'item', onclick: () => setLocal(d.id, 'open') },
                  h('div', { className: 'from' }, `${d.from} \u00b7 parked (tap to reopen)`),
                  h('h3', {}, d.title),
                ),
              ),
            )
          : null,
      );
    }

    const ageH = (Date.now() - Date.parse(data.updatedIso || 0)) / 36e5;
    const body = h('div');
    /**
     * Completed projects: collapsed by default. Expanded, it shows the 20 most recent, then
     * "Show 20 more" while older ones remain, and "Show less" once more than 20 show.
     * Both controls are real buttons, so they work by tap and by keyboard.
     */
    function doneSection(done) {
      const win = doneWindow(done.length, st.doneShown);
      const redraw = (focusClass) => {
        draw();
        const target = root.querySelector(focusClass);
        if (target) {
          target.focus();
        }
      };
      const controls = [];
      if (win.more) {
        controls.push(
          h(
            'button',
            {
              type: 'button',
              className: 'done-more',
              onclick: () => {
                st.doneShown = win.count + DONE_PAGE;
                st.doneOpen = true;
                redraw(doneWindow(done.length, st.doneShown).more ? '.done-more' : '.done-less');
              },
            },
            'Show ' + DONE_PAGE + ' more',
          ),
        );
      }
      if (win.less) {
        controls.push(
          h(
            'button',
            {
              type: 'button',
              className: 'done-less',
              onclick: () => {
                st.doneShown = DONE_PAGE;
                st.doneOpen = true;
                redraw('.done-more');
              },
            },
            'Show less',
          ),
        );
      }
      return h(
        'details',
        {
          className: 'proj-done',
          'data-group': 'done',
          open: st.doneOpen ? true : null,
          ontoggle: (event) => {
            st.doneOpen = event.currentTarget.open;
          },
        },
        h(
          'summary',
          {},
          doneSummaryLines(done).join(' \u00b7 ') || done.length + ' done',
        ),
        ...done.slice(0, win.count).map((p) => projectCard(p, owner)),
        controls.length
          ? h(
              'div',
              { className: 'done-controls' },
              ...controls,
              h(
                'span',
                { className: 'done-count', role: 'status' },
                'Showing ' + win.count + ' of ' + done.length,
              ),
            )
          : null,
      );
    }

    function draw() {
      const o = open(),
        later = decisions().filter((d) => d.state === 'later');
      const groups = projGroups();
      const sel = bots.find((b) => b.name === st.selected) || bots[0] || {};
      const c = data.computer;
      const beat = heartbeatView(data.generated, Date.now());
      body.replaceChildren(
        ...[
          h(
            'header',
            { className: 'topbar' },
            h(
              'div',
              {},
              h('div', { className: 'brand' }, data.brand || ''),
              h('div', { className: 'sub' }, 'Tide Notes'),
            ),
            h(
              'div',
              { className: 'meta' },
              h(
                'span',
                { className: ageH > 24 ? 'stale' : '' },
                'Updated ' + (data.updated || '?'),
              ),
              h('div', { 'data-waiting-count': String(waitingOnYou().length) }, `${waitingOnYou().length} waiting on you · ${flagged} flagged`),
              beat.stale
                ? h('div', { className: 'autofill-stopped', role: 'status' }, beat.text)
                : null,
              h(
                'div',
                { className: 'tools' },
                h(
                  'button',
                  { type: 'button', className: 'refresh-btn', onclick: refresh },
                  'Refresh',
                ),
                h('span', { className: 'refresh-status', role: 'status' }),
                refreshAges(data),
                h('button', { type: 'button', onclick: lock }, 'Lock'),
              ),
            ),
          ),
          waitingPanel(o, later),
          usageBlock(data.usage),
          h(
            'div',
            { className: 'boards' },
            h(
              'section',
              { className: 'panel left' },
              h('h2', {}, 'SYSTEMS ', h('span', { className: 'count' }, bots.length)),
              bots.map((b) =>
                h(
                  'button',
                  {
                    type: 'button',
                    className: 'bot' + (st.selected === b.name ? ' active' : ''),
                    onclick: () => {
                      st.selected = b.name;
                      draw();
                    },
                  },
                  h(
                    'div',
                    { className: 'bot-row' },
                    h('span', { className: 'light ' + (b.status || 'idle') }),
                    h('span', { className: 'bot-name' }, b.name),
                    h(
                      'span',
                      { className: 'bot-role', style: { marginLeft: 'auto' } },
                      label(b.status),
                    ),
                  ),
                  h('div', { className: 'bot-role' }, `${b.role} · owner ${b.owner}`),
                  h('div', { className: 'bot-last' }, stripZone(b.last)),
                ),
              ),
              sel.name
                ? h(
                    'div',
                    { className: 'limits', style: { marginTop: '8px' } },
                    `Selected: ${sel.name}. ${sel.limits || ''}`,
                  )
                : null,
              sel.name ? botAutoFill(sel, Date.now(), autoFillStopped(Date.now())) : null,
              c
                ? h(
                    'div',
                    { className: 'item', style: { marginTop: '12px' } },
                    h('div', { className: 'from' }, 'COMPUTER'),
                    h(
                      'h3',
                      {},
                      h(
                        'span',
                        { className: 'bot-row' },
                        h('span', { className: 'light ' + (c.status || 'offline') }),
                        h('span', {}, c.name || ''),
                        h(
                          'span',
                          { className: 'bot-role', style: { marginLeft: 'auto' } },
                          label(c.status || 'offline'),
                        ),
                      ),
                    ),
                    h('div', { className: 'detail' }, stripZone(c.detail || '')),
                  )
                : null,
            ),
            h(
              'section',
              { className: 'center' },
              h(
                'div',
                { className: 'core-wrap' },
                h('div', { className: 'ring r3' }),
                h('div', { className: 'ring r2' }),
                h('div', { className: 'ring r1' }),
                h('div', { className: 'wave' }),
                h('div', { className: 'core' }, h('span', {}, data.brand || '')),
              ),
              transcript,
            ),
            h(
              'section',
              { className: 'panel projects' },
              h(
                'h2',
                {},
                'PROJECTS ',
                h(
                  'span',
                  { className: 'count' },
                  projects.length
                    ? `${groups.waiting.length} waiting on you \u00b7 ${groups.blocked.length} blocked \u00b7 ${projects.length}`
                    : '0',
                ),
              ),
              projects.length ? null : h('div', { className: 'empty' }, 'No projects listed yet.'),
              ...['waiting', 'blocked', 'processing'].flatMap((group) =>
                groups[group].length
                  ? [
                      h(
                        'h3',
                        { className: 'proj-group', 'data-group': group },
                        GROUP_LABELS[group] + ' ',
                        h('span', { className: 'count' }, String(groups[group].length)),
                      ),
                      ...groups[group].map((p) => projectCard(p, owner)),
                    ]
                  : [],
              ),
              groups.done.length ? doneSection(groups.done) : null,
              groups.canceled.length
                ? h(
                    'details',
                    { className: 'proj-done', 'data-group': 'canceled' },
                    h('summary', {}, 'Canceled: ' + groups.canceled.length),
                    ...groups.canceled.map((p) => projectCard(p, owner)),
                  )
                : null,
              archiveSection(archived, owner),
              accuracyDetails(data.generated, Date.now(), autoFillStopped(Date.now())),
            ),
          ),
          h(
            'div',
            { className: 'command' },
            h(
              'div',
              { className: 'cmds' },
              h(
                'button',
                { type: 'button', className: 'cmd', onclick: actions.brief },
                'Morning brief',
              ),
              h('button', { type: 'button', className: 'cmd', onclick: actions.status }, 'Status'),
              h(
                'button',
                { type: 'button', className: 'cmd', onclick: actions.waiting },
                "What's waiting",
              ),
              h(
                'button',
                { type: 'button', className: 'cmd', onclick: actions.projects },
                'Projects',
              ),
              h(
                'button',
                { type: 'button', className: 'cmd', onclick: actions.focus },
                st.focus ? 'Exit focus' : 'Focus mode',
              ),
            ),
          ),
          h(
            'footer',
            { className: 'footer' },
            'Approve and Later only change this screen. Nothing is sent. Real decisions still happen in chat.',
          ),
        ].filter(Boolean),
      );
      startUsageCountdown();
      startMeterClock(data);
    }
    draw();
    hud.replaceChildren(
      h('div', { className: 'scan' }),
      h(
        'div',
        { className: 'particles' },
        PARTICLES.map(([t, l, d, s]) =>
          h('span', {
            className: 'particle',
            style: {
              top: t + '%',
              left: l + '%',
              width: s + 'px',
              height: s + 'px',
              animationDelay: d + 's',
            },
          }),
        ),
      ),
      body,
    );
    root.replaceChildren(hud);
    setTimeout(() => {
      hud.classList.replace('is-booting', 'is-booted');
    }, 1600);
  }

  async function lock() {
    stopUsageCountdown();
    sessionKey = null;
    current = null;
    await dropKey();
    try {
      speechSynthesis.cancel();
    } catch {}
    showLock(null);
  }

  async function load(quiet) {
    let env;
    try {
      env = await fetchEnv();
    } catch {
      if (!quiet)
        root.replaceChildren(
          h(
            'div',
            { className: 'lock' },
            h('div', {}, 'Could not load. Check the connection and reopen.'),
          ),
        );
      return;
    }
    const key = sessionKey || (keyBlocked ? null : await getKey());
    if (!key) return showLock(env);
    try {
      const data = await decrypt(key, env);
      sessionKey = key;
      if (!current || data.stamp !== current.stamp) render(data, env);
    } catch {
      await dropKey();
      await dropDataCache();
      sessionKey = null;
      current = null;
      showLock(env, 'The data was re-keyed. Enter the passphrase again.');
    }
  }
  /**
   * Refresh button: force a network fetch of the encrypted data (cache-busting query plus
   * no-store), decrypt and redraw every meter and card, and show progress or the error on the
   * button itself. The button then names the publish time of the data ("Published <time>"),
   * and the list under it gives each meter's reading age.
   */
  async function refresh(event) {
    let button = event && event.currentTarget;
    // render() rebuilds the button, so always address the one currently on the page.
    const liveButton = () => {
      const found = root.querySelector('.refresh-btn');
      return found || button;
    };
    const say = (text) => {
      const target = liveButton();
      if (target) {
        target.textContent = text;
      }
    };
    if (button && button.disabled) {
      return;
    }
    if (button) {
      button.disabled = true;
    }
    say('Refreshing…');
    try {
      const env = await fetchFreshEnv();
      const key = sessionKey || (keyBlocked ? null : await getKey());
      if (!key) {
        showLock(env);
        return;
      }
      const data = await decrypt(key, env);
      sessionKey = key;
      current = null;
      render(data, env);
      showRefreshAges(data);
      say(refreshButtonLabel(data));
    } catch (err) {
      say('Refresh failed');
      const status = root.querySelector('.refresh-status');
      if (status) {
        status.textContent =
          'Could not refresh: ' + (err && err.message ? err.message : 'network error');
      }
    } finally {
      button = liveButton();
      if (button) {
        button.disabled = false;
        setTimeout(() => {
          if (button.isConnected && !button.disabled) {
            button.textContent = 'Refresh';
          }
        }, 4000);
      }
    }
  }

  /**
   * The reading-age list under Refresh: when the data was published, then one line per meter
   * with how old its reading is. Shown after a Refresh and kept across redraws until the next
   * Refresh, so the ages stay readable after the button text returns to "Refresh".
   */
  let refreshAgesShown = false;

  function refreshAges(data) {
    if (!refreshAgesShown) {
      return null;
    }
    const now = Date.now();
    const published = Date.parse(data.updatedIso || '');
    return h(
      'div',
      { className: 'refresh-ages', role: 'status', 'data-refresh-ages': 'true' },
      h(
        'div',
        { className: 'refresh-ages-head' },
        Number.isFinite(published)
          ? 'Data published ' + meterStampText(published)
          : 'Data publish time unknown',
      ),
      ...refreshMeterLines(data.usage, now).map((line) =>
        h(
          'div',
          {
            className: 'refresh-age' + (line.stale ? ' is-stale-field' : ''),
            'data-refresh-meter': line.key,
            'data-refresh-stale': line.stale ? 'true' : 'false',
          },
          line.text,
        ),
      ),
    );
  }

  function showRefreshAges(data) {
    refreshAgesShown = true;
    const tools = root.querySelector('.tools');
    if (tools && !root.querySelector('.refresh-ages')) {
      tools.appendChild(refreshAges(data));
    }
  }

  /** Clock time in Pacific, e.g. "7:52 PM". */
  function meterClock(ms) {
    return new Date(ms).toLocaleString('en-US', {
      timeZone: 'America/Los_Angeles',
      hour: 'numeric',
      minute: '2-digit',
    });
  }

  /** Fetch data.enc.json from the network, bypassing every cache. */
  async function fetchFreshEnv() {
    const r = await fetch(
      DATA_URL + '?refresh=' + Date.now() + '-' + Math.random().toString(36).slice(2),
      {
        cache: 'no-store',
      },
    );
    if (!r.ok) throw new Error('fetch ' + r.status);
    const env = await r.json();
    if (
      env.v !== 1 ||
      env.kdf !== 'PBKDF2-SHA256' ||
      !(Number.isInteger(env.iter) && env.iter >= 310000 && env.iter <= 5000000)
    )
      throw new Error('bad format');
    return env;
  }

  document.addEventListener('visibilitychange', () => {
    if (document.visibilityState === 'visible' && sessionKey) load(true);
  });
  if ('serviceWorker' in navigator) navigator.serviceWorker.register('sw.js').catch(() => {});
  load();
})();
