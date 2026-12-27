/**
 * Tide Notes meter rules, the source copy; site/meters.js is a byte-identical copy for the page (a test keeps them equal) and the
 * command-line tools (tools/push-meter.mjs, tools/note.mjs). Pure: no DOM, no network, no files.
 *
 * Holds the seven meter slots, their default reset schedules (Pacific time), the reset-time
 * math (next reset, rolling a passed reset forward), the auto-reset display rule, and the one
 * color-vs-grey rule used for every meter.
 *
 * Written as a classic script that sets globalThis.TideMeters, so the browser needs no module
 * loader; Node loads it for its side effect and reads globalThis.TideMeters.
 */
(() => {
  const MINUTE_MS = 60 * 1000;
  const HOUR_MS = 60 * MINUTE_MS;
  const TZ = 'America/Los_Angeles';

  /**
   * The seven meter slots in display order. `schedule` says how the next reset is found:
   * - weekly:  fixed weekday and Pacific clock time
   * - daily:   fixed Pacific clock time every day
   * - monthly: fixed day of month and Pacific clock time
   * - session: rolling window of `hours`, started by the first use
   * `fallbackMs` is how long a reading stays trusted when no reset time is known at all.
   */
  const METERS = Object.freeze([
    {
      key: 'grokBot',
      label: 'Grok Bot',
      kind: 'weekly',
      schedule: { type: 'weekly', weekday: 0, hour: 21, minute: 5 },
      fallbackMs: 7 * 24 * HOUR_MS,
    },
    {
      key: 'claudeSession',
      label: 'Claude Session',
      kind: 'session',
      schedule: { type: 'session', hours: 5 },
      fallbackMs: 5 * HOUR_MS,
    },
    {
      key: 'claude',
      label: 'Claude Weekly',
      kind: 'weekly',
      schedule: { type: 'weekly', weekday: 1, hour: 8, minute: 0 },
      fallbackMs: 7 * 24 * HOUR_MS,
    },
    {
      key: 'muse',
      label: 'Muse',
      kind: 'weekly',
      schedule: { type: 'weekly', weekday: 0, hour: 4, minute: 58 },
      fallbackMs: 7 * 24 * HOUR_MS,
    },
    {
      key: 'chatgpt',
      label: 'ChatGPT',
      kind: 'daily',
      schedule: { type: 'daily', hour: 0, minute: 0 },
      fallbackMs: 24 * HOUR_MS,
      ai: true,
    },
    {
      key: 'gemini',
      label: 'Gemini',
      kind: 'daily',
      schedule: { type: 'daily', hour: 0, minute: 0 },
      fallbackMs: 24 * HOUR_MS,
      ai: true,
    },
    {
      key: 'copilot',
      label: 'Copilot',
      kind: 'monthly',
      schedule: { type: 'monthly', day: 1, hour: 0, minute: 0 },
      fallbackMs: 31 * 24 * HOUR_MS,
      ai: true,
    },
  ]);

  const BY_KEY = new Map(METERS.map((meter) => [meter.key, meter]));

  /** Command-line names (lower case, no spaces, dashes or underscores) to slot keys. */
  const ALIASES = Object.freeze({
    grokbot: 'grokBot',
    grok: 'grokBot',
    claudesession: 'claudeSession',
    claude5h: 'claudeSession',
    claude: 'claude',
    claudeweekly: 'claude',
    muse: 'muse',
    kaida: 'muse',
    chatgpt: 'chatgpt',
    gpt: 'chatgpt',
    gemini: 'gemini',
    copilot: 'copilot',
  });

  /** Resolve a command-line meter name to its slot key, or null when unknown. */
  function meterKey(name) {
    const clean = String(name ?? '')
      .trim()
      .toLowerCase()
      .replace(/[\s_-]/g, '');
    return ALIASES[clean] || null;
  }

  /** Slot definition for a key. Throws on an unknown key so callers fail loudly. */
  function meterDef(key) {
    const def = BY_KEY.get(key);
    if (!def) {
      throw new Error(`unknown meter: ${key}`);
    }
    return def;
  }

  // ---- Pacific calendar helpers -------------------------------------------------------------

  /** Pacific calendar parts of an instant, as numbers plus the weekday index (0 = Sunday). */
  function pacificParts(ms) {
    const parts = {};
    new Intl.DateTimeFormat('en-US', {
      timeZone: TZ,
      weekday: 'short',
      year: 'numeric',
      month: '2-digit',
      day: '2-digit',
      hour: '2-digit',
      minute: '2-digit',
      second: '2-digit',
      hourCycle: 'h23',
    })
      .formatToParts(new Date(ms))
      .forEach((part) => {
        parts[part.type] = part.value;
      });
    const weekdays = ['Sun', 'Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat'];
    return {
      year: Number(parts.year),
      month: Number(parts.month),
      day: Number(parts.day),
      hour: Number(parts.hour),
      minute: Number(parts.minute),
      second: Number(parts.second),
      weekday: weekdays.indexOf(parts.weekday),
    };
  }

  /**
   * Instant of a Pacific civil time. Tries both the standard and daylight offsets so a clock
   * time such as 9:05 PM stays 9:05 PM PT across daylight-saving changes.
   */
  function pacificCivil(year, month, day, hour, minute) {
    const pad = (n, width = 2) => String(n).padStart(width, '0');
    const want = `${pad(year, 4)}-${pad(month)}-${pad(day)}T${pad(hour)}:${pad(minute)}:00`;
    for (const offset of ['-08:00', '-07:00']) {
      const ms = Date.parse(want + offset);
      const p = pacificParts(ms);
      const back =
        `${pad(p.year, 4)}-${pad(p.month)}-${pad(p.day)}T` +
        `${pad(p.hour)}:${pad(p.minute)}:${pad(p.second)}`;
      if (back === want) {
        return ms;
      }
    }
    // A skipped clock hour (spring forward) falls back to the standard offset reading.
    return Date.parse(want + '-08:00');
  }

  /** Pacific civil date `days` after the given one (calendar arithmetic, no clock). */
  function shiftDays(parts, days) {
    const noon = new Date(Date.UTC(parts.year, parts.month - 1, parts.day + days, 12));
    return { year: noon.getUTCFullYear(), month: noon.getUTCMonth() + 1, day: noon.getUTCDate() };
  }

  /** Parse an ISO stamp to ms, or NaN. */
  function stampMs(value) {
    return typeof value === 'string' && value.trim() ? Date.parse(value) : NaN;
  }

  /** ISO 8601 in Pacific time with the real offset, e.g. "2026-12-27T21:05:00-08:00". */
  function pacificIso(ms) {
    const p = pacificParts(ms);
    const pad = (n, width = 2) => String(n).padStart(width, '0');
    const asUtc = Date.UTC(p.year, p.month - 1, p.day, p.hour, p.minute, p.second);
    const offsetMin = Math.round((asUtc - Math.floor(ms / 1000) * 1000) / MINUTE_MS);
    const sign = offsetMin < 0 ? '-' : '+';
    const abs = Math.abs(offsetMin);
    return (
      `${pad(p.year, 4)}-${pad(p.month)}-${pad(p.day)}T${pad(p.hour)}:${pad(p.minute)}:` +
      `${pad(p.second)}${sign}${pad(Math.floor(abs / 60))}:${pad(abs % 60)}`
    );
  }

  // ---- Reset schedules ----------------------------------------------------------------------

  /**
   * First scheduled reset strictly after `afterMs` for a fixed (weekly, daily, monthly) schedule.
   * @returns {number} Instant in ms.
   */
  function nextFixedReset(schedule, afterMs) {
    const here = pacificParts(afterMs);
    if (schedule.type === 'monthly') {
      for (let add = 0; add <= 2; add += 1) {
        const monthIndex = here.month - 1 + add;
        const year = here.year + Math.floor(monthIndex / 12);
        const month = (monthIndex % 12) + 1;
        const ms = pacificCivil(year, month, schedule.day, schedule.hour, schedule.minute);
        if (ms > afterMs) {
          return ms;
        }
      }
    }
    for (let add = 0; add <= 8; add += 1) {
      const date = shiftDays(here, add);
      const weekday = (here.weekday + add) % 7;
      if (schedule.type === 'weekly' && weekday !== schedule.weekday) {
        continue;
      }
      const ms = pacificCivil(date.year, date.month, date.day, schedule.hour, schedule.minute);
      if (ms > afterMs) {
        return ms;
      }
    }
    throw new Error('could not find the next reset');
  }

  /**
   * Move a stored reset that has passed forward by whole windows of its own schedule until it is
   * after `afterMs`. Weekly, daily and monthly resets keep their Pacific clock time; a session
   * reset moves in 5-hour steps from the stored instant.
   * @param {string} key Slot key.
   * @param {number} resetMs Stored reset instant.
   * @param {number} afterMs The instant the result must be after.
   * @returns {number} The reset instant, unchanged when already after `afterMs`.
   */
  function rollResetForward(key, resetMs, afterMs) {
    const { schedule } = meterDef(key);
    if (resetMs > afterMs) {
      return resetMs;
    }
    if (schedule.type === 'session') {
      const step = schedule.hours * HOUR_MS;
      const steps = Math.floor((afterMs - resetMs) / step) + 1;
      return resetMs + steps * step;
    }
    // Step from the stored reset so an explicit override keeps its own weekday and clock time.
    const stored = pacificParts(resetMs);
    const own = {
      ...schedule,
      weekday: stored.weekday,
      day: schedule.type === 'monthly' ? stored.day : schedule.day,
      hour: stored.hour,
      minute: stored.minute,
    };
    return nextFixedReset(own, afterMs);
  }

  /**
   * The reset time to store when a meter is posted.
   * - An explicit `--resets-at` always wins.
   * - Claude Session: keep a stored window end that is still ahead; otherwise a new 5-hour
   *   window ends 5 hours after this reading.
   * - Others: keep a stored reset still ahead (it may be an explicit override); otherwise use
   *   the stored reset rolled forward, or the default schedule when none is stored.
   * @returns {string} Pacific ISO reset time.
   */
  function resetsAtForPost(key, { explicit, stored, nowMs }) {
    const { schedule } = meterDef(key);
    if (explicit) {
      return pacificIso(explicit);
    }
    const storedMs = stampMs(stored);
    if (Number.isFinite(storedMs) && storedMs > nowMs) {
      return pacificIso(storedMs);
    }
    if (schedule.type === 'session') {
      return pacificIso(nowMs + schedule.hours * HOUR_MS);
    }
    if (Number.isFinite(storedMs)) {
      return pacificIso(rollResetForward(key, storedMs, nowMs));
    }
    return pacificIso(nextFixedReset(schedule, nowMs));
  }

  // ---- Display rule -------------------------------------------------------------------------

  /** Last-updated stamp of a slot: `updatedAt` when present, else the older `at` field. */
  function updatedStamp(slot) {
    if (!slot || typeof slot !== 'object') {
      return NaN;
    }
    const updated = stampMs(slot.updatedAt);
    return Number.isFinite(updated) ? updated : stampMs(slot.at);
  }

  /**
   * What one meter shows now, with the one color rule for all seven meters:
   * - colored: a reading posted inside its active window and no older than the meter's stale
   *   window;
   * - grey: never reported, no readable percent, no update time, a reading older than the
   *   meter's stale window, no known reset and older than the meter's fallback window, or a
   *   window that has reset since the last reading (shown as 0%, assumed, not measured).
   * A Claude Session window never rolls forward on its own: once its end has passed the meter
   * shows 0% "Reset" with no next reset until the next reading starts a new window.
   * A stored reset that the publish step rolled forward is handled by comparing the update time
   * with the start of the current window, so an old reading is never shown as current.
   * @param {string} key Slot key.
   * @param {object|undefined} slot Stored meter.
   * @param {number} nowMs Current time.
   * @returns {{ key, label, kind, tone: 'colored'|'grey', state: 'reading'|'reset'|'nodata'|'unknown',
   *   percent: number|null, capped: boolean, updatedMs: number, nextResetMs: number,
   *   resetKnown: boolean, stale: boolean, assumed: boolean }}
   */
  function meterView(key, slot, nowMs) {
    const def = meterDef(key);
    const view = {
      key,
      label: def.label,
      kind: def.kind,
      tone: 'grey',
      state: 'nodata',
      percent: null,
      capped: false,
      updatedMs: NaN,
      nextResetMs: NaN,
      resetKnown: false,
      stale: false,
      assumed: false,
    };
    if (!slot || typeof slot !== 'object' || slot.state === 'nodata') {
      return view;
    }
    let percent = Number.isFinite(slot.percent) ? slot.percent : NaN;
    const capped = slot.state === 'capped';
    if (!Number.isFinite(percent) && capped) {
      percent = 100;
    }
    if (!Number.isFinite(percent)) {
      return view;
    }
    const updatedMs = updatedStamp(slot);
    view.updatedMs = updatedMs;
    if (!Number.isFinite(updatedMs)) {
      view.state = 'unknown';
      return view;
    }

    const storedReset = stampMs(slot.resetsAt);
    if (!Number.isFinite(storedReset)) {
      // No reset known: trust the reading only inside the fallback window, and show the
      // default schedule's next reset when the schedule is fixed.
      if (def.schedule.type !== 'session') {
        view.nextResetMs = nextFixedReset(def.schedule, nowMs);
        view.resetKnown = true;
      }
      const fresh = nowMs - updatedMs <= def.fallbackMs;
      view.tone = fresh ? 'colored' : 'grey';
      if (fresh && nowMs - updatedMs > staleAfterMs(def)) {
        view.tone = 'grey';
        view.stale = true;
      }
      view.state = fresh ? 'reading' : 'unknown';
      view.percent = percent;
      view.capped = capped;
      return view;
    }

    view.resetKnown = true;
    if (storedReset > nowMs) {
      // The stored reset is ahead. A fixed-schedule reset may have been rolled forward past one
      // or more resets, so check whether a reset happened after this reading was posted.
      const windowStart = previousReset(key, storedReset);
      const missedReset =
        def.schedule.type !== 'session' && windowStart <= nowMs && updatedMs < windowStart;
      view.nextResetMs = storedReset;
      if (missedReset) {
        return assumedReset(def, { ...view, tone: 'grey', state: 'reset', percent: 0 }, nowMs);
      }
      return markStale(def, { ...view, tone: 'colored', state: 'reading', percent, capped }, nowMs);
    }

    // A session window ends at its stored end and does not start a new one by itself.
    if (def.schedule.type === 'session') {
      if (updatedMs >= storedReset) {
        // Posted after the stored end without a new end: a new window began at that reading.
        const end = updatedMs + def.schedule.hours * HOUR_MS;
        if (end > nowMs) {
          return markStale(
            def,
            { ...view, tone: 'colored', state: 'reading', percent, capped, nextResetMs: end },
            nowMs,
          );
        }
        return assumedReset(def, { ...view, tone: 'grey', state: 'reset', percent: 0, nextResetMs: NaN }, nowMs);
      }
      if (storedReset > nowMs) {
        return markStale(
          def,
          { ...view, tone: 'colored', state: 'reading', percent, capped },
          nowMs,
        );
      }
      return assumedReset(def, { ...view, tone: 'grey', state: 'reset', percent: 0, nextResetMs: NaN }, nowMs);
    }

    // The stored reset has passed.
    if (updatedMs >= storedReset) {
      // Posted after the stored reset without a new reset time: find the end of the window
      // that holds the reading.
      const end = rollResetForward(key, storedReset, updatedMs);
      if (end > nowMs) {
        return markStale(
          def,
          { ...view, tone: 'colored', state: 'reading', percent, capped, nextResetMs: end },
          nowMs,
        );
      }
      return assumedReset(
        def,
        {
          ...view,
          tone: 'grey',
          state: 'reset',
          percent: 0,
          nextResetMs: rollResetForward(key, end, nowMs),
        },
        nowMs,
      );
    }
    return assumedReset(
      def,
      {
        ...view,
        tone: 'grey',
        state: 'reset',
        percent: 0,
        nextResetMs: rollResetForward(key, storedReset, nowMs),
      },
      nowMs,
    );
  }


  /**
   * A 0% shown after a reset is assumed, not measured, so it is never colored. If the last
   * measured reading is itself older than the meter's stale window, mark it stale too, so every
   * old reading carries the same stale mark.
   */
  function assumedReset(def, view, nowMs) {
    const out = { ...view, tone: 'grey', assumed: true };
    if (Number.isFinite(out.updatedMs) && nowMs - out.updatedMs > staleAfterMs(def)) {
      out.stale = true;
    }
    return out;
  }

  /**
   * How old a reading inside its window may be before it is shown grey as stale. Weekly meters
   * (and Muse) allow 24 hours; the Claude session and the free daily/monthly tools allow 6 hours.
   */
  function staleAfterMs(def) {
    return def.kind === 'weekly' ? 24 * HOUR_MS : 6 * HOUR_MS;
  }

  /** Grey out an in-window reading that is older than its meter's stale window. */
  function markStale(def, view, nowMs) {
    if (Number.isFinite(view.updatedMs) && nowMs - view.updatedMs > staleAfterMs(def)) {
      return { ...view, tone: 'grey', stale: true };
    }
    return view;
  }

  /** The reset one window before `resetMs`, following the meter's own schedule. */
  function previousReset(key, resetMs) {
    const { schedule } = meterDef(key);
    if (schedule.type === 'session') {
      return resetMs - schedule.hours * HOUR_MS;
    }
    const stored = pacificParts(resetMs);
    if (schedule.type === 'weekly' || schedule.type === 'daily') {
      const days = schedule.type === 'weekly' ? 7 : 1;
      const date = shiftDays(stored, -days);
      return pacificCivil(date.year, date.month, date.day, stored.hour, stored.minute);
    }
    const monthIndex = stored.month - 2;
    const year = stored.year + Math.floor(monthIndex / 12);
    const month = (((monthIndex % 12) + 12) % 12) + 1;
    return pacificCivil(year, month, stored.day, stored.hour, stored.minute);
  }

  globalThis.TideMeters = Object.freeze({
    METERS,
    meterKey,
    meterDef,
    pacificIso,
    nextFixedReset,
    rollResetForward,
    previousReset,
    resetsAtForPost,
    updatedStamp,
    meterView,
    staleAfterMs,
  });
})();
