// @ts-check
/**
 * Submissions and uploads run as named steps, each with a time limit, and
 * every step is logged with timestamps.
 *
 * `createRun()` starts a run; `run.step(name, label, fn, { ms })` runs one
 * step of it:
 *   - `fn` gets its own AbortSignal. It is aborted when the step's time limit
 *     passes or the run is cancelled, so the request behind the step stops too.
 *   - The step ends when its time runs out even if `fn` never settles: the
 *     promise is raced against the limit. A run therefore always ends, in
 *     success or in a StepError that names the step.
 *   - Start, finish and failure go to the console (`[Gesso] Submit #3 …`) and
 *     to the log #/debug shows. Secrets are redacted first (data/redact.js).
 *
 * The last few runs are kept in memory and in storage.local
 * (`debug.submitLog`), so #/debug still shows them after a reload.
 *
 * `TIMING` holds every limit in one place (tests shorten them).
 */
(() => {
  const STORAGE_KEY = 'debug.submitLog';
  /** Runs kept (newest first), and entries per run. */
  const KEEP = 6;
  const MAX_ENTRIES = 300;
  /** Longest raw JSON kept per log entry (characters). */
  const MAX_RAW = 4000;

  /** Time limits, in milliseconds. Mutable so tests (and #/debug simulations) can shorten them. */
  const TIMING = {
    /** Reading your submission (before submitting, and each re-read after). */
    readMs: 45_000,
    /** The Files quota check before uploading (skipped if it runs out). */
    spaceMs: 20_000,
    /** Step 1: asking Canvas for an upload slot. */
    slotMs: 45_000,
    /** Step 2: no upload progress for this long while bytes remain = stalled. */
    stallMs: 45_000,
    /**
     * Step 2 when the browser reports no progress at all: the limit grows with
     * the file (stallMs + size ÷ this rate), so a slow but working upload isn't
     * cut short. 32 KB/s is a very slow connection.
     */
    minBytesPerSec: 32_000,
    /** Step 2: after the last byte, how long the storage server may take to answer. */
    serverMs: 120_000,
    /** Step 3: confirming the file with Canvas, including waiting out a "pending" file. */
    confirmMs: 60_000,
    /** How often a "pending" file is checked again. */
    pendingPollMs: 1500,
    /** The submission POST. */
    submitMs: 60_000,
    /** Re-reads after submitting, and the pause between them (Canvas can lag). */
    verifyTries: 3,
    verifyGapMs: 1500,
    /** Pause before the automatic retry of a file whose upload failed in passing. */
    retryDelayMs: 1500,
  };

  class StepError extends Error {
    /**
     * @param {string} message
     * @param {{ step: string, label: string, kind?: 'timeout'|'stall'|'server'|'failed'|'cancelled', file?: string|null, transient?: boolean, status?: number, raw?: any }} info
     */
    constructor(message, { step, label, kind = 'failed', file = null, transient = false, status = 0, raw }) {
      super(message);
      this.name = kind === 'cancelled' ? 'AbortError' : 'StepError';
      this.step = step;
      this.label = label;
      this.kind = kind;
      this.file = file;
      this.transient = transient;
      this.status = status;
      this.raw = raw;
    }
  }

  const isAbort = (/** @type {any} */ err) => err?.name === 'AbortError';
  const cancelled = (/** @type {string} */ step, /** @type {string} */ label) => new StepError('Cancelled.', { step, label, kind: 'cancelled' });

  /** "45 seconds", "2 minutes". */
  function fmtDuration(/** @type {number} */ ms) {
    if (ms < 1000) return `${(ms / 1000).toFixed(1)} seconds`;
    const s = Math.round(ms / 1000);
    if (s < 90) return `${s} second${s === 1 ? '' : 's'}`;
    const m = Math.round(s / 60);
    return `${m} minute${m === 1 ? '' : 's'}`;
  }

  /** A pause that ends early (rejecting) when `signal` aborts. */
  function sleep(/** @type {number} */ ms, /** @type {AbortSignal|undefined} */ signal) {
    return new Promise((resolve, reject) => {
      if (signal?.aborted) { reject(Object.assign(new Error('Cancelled'), { name: 'AbortError' })); return; }
      const t = setTimeout(() => { signal?.removeEventListener('abort', onAbort); resolve(undefined); }, ms);
      const onAbort = () => { clearTimeout(t); reject(Object.assign(new Error('Cancelled'), { name: 'AbortError' })); };
      signal?.addEventListener('abort', onAbort, { once: true });
    });
  }

  // ---------------------------------------------------------------------------
  // The log (memory + storage.local)
  // ---------------------------------------------------------------------------

  /** @typedef {{ t: number, step: string, status: 'start'|'ok'|'fail'|'info'|'cancel', detail: string, raw?: any }} LogEntry */
  /** @typedef {{ id: string, kind: string, title: string, meta: any, startedAt: number, endedAt: number|null, outcome: string|null, entries: LogEntry[] }} RunRecord */

  /** @type {RunRecord[]} */
  let runs = [];
  /** @type {Set<() => void>} */
  const listeners = new Set();
  let loaded = false;
  let seq = 0;
  let saveTimer = 0;

  function notify() {
    for (const fn of [...listeners]) { try { fn(); } catch { /* a listener's problem */ } }
  }

  function save() {
    clearTimeout(saveTimer);
    saveTimer = setTimeout(() => {
      try { Promise.resolve(Gesso.browser.storage.local.set({ [STORAGE_KEY]: runs.slice(0, KEEP) })).catch(() => {}); } catch { /* no storage */ }
    }, 400);
  }

  /** Read the saved runs once (runs from this page load stay first). */
  async function load() {
    if (loaded) return;
    loaded = true;
    try {
      const got = await Gesso.browser.storage.local.get(STORAGE_KEY);
      const saved = got?.[STORAGE_KEY];
      if (Array.isArray(saved)) {
        const ids = new Set(runs.map((r) => r.id));
        runs = [...runs, ...saved.filter((r) => r && !ids.has(r.id))].slice(0, KEEP);
        notify();
      }
    } catch { /* nothing saved */ }
  }

  async function clear() {
    runs = [];
    try { await Gesso.browser.storage.local.remove(STORAGE_KEY); } catch { /* fine */ }
    notify();
  }

  /** Redacted, size-capped copy of `raw` for the log. */
  function clip(/** @type {any} */ raw) {
    if (raw === undefined) return undefined;
    const safe = Gesso.redact.redact(raw);
    let text = '';
    try { text = JSON.stringify(safe); } catch { return '[unserializable]'; }
    return text.length > MAX_RAW ? { truncated: `${text.slice(0, MAX_RAW)}…` } : safe;
  }

  /** "14:03:22.517" in local time. */
  function clock(/** @type {number} */ t) {
    const d = new Date(t);
    return `${d.toTimeString().slice(0, 8)}.${String(d.getMilliseconds()).padStart(3, '0')}`;
  }

  // ---------------------------------------------------------------------------
  // Runs and steps
  // ---------------------------------------------------------------------------

  /**
   * Start a logged run.
   * @param {string} kind  'submission' | 'upload-test'
   * @param {{ title: string, [key: string]: any }} meta  shown in #/debug (redacted)
   * @param {{ signal?: AbortSignal }} [opts]  a caller's cancel signal (cancels the run)
   */
  function createRun(kind, meta, opts = {}) {
    load();
    const id = `${Date.now().toString(36)}${(++seq).toString(36)}`;
    const startedAt = Date.now();
    /** @type {RunRecord} */
    const rec = { id, kind, title: Gesso.redact.redactString(String(meta.title || kind)), meta: clip(meta), startedAt, endedAt: null, outcome: null, entries: [] };
    runs = [rec, ...runs].slice(0, KEEP);
    const ctrl = new AbortController();
    if (opts.signal) {
      if (opts.signal.aborted) ctrl.abort();
      else opts.signal.addEventListener('abort', () => ctrl.abort(), { once: true });
    }

    /**
     * @param {string} step @param {LogEntry['status']} status @param {string} detail @param {any} [raw]
     */
    function log(step, status, detail, raw) {
      const t = Date.now();
      /** @type {LogEntry} */
      const entry = { t, step, status, detail: Gesso.redact.redactString(String(detail)) };
      const r = clip(raw);
      if (r !== undefined) entry.raw = r;
      if (rec.entries.length < MAX_ENTRIES) rec.entries.push(entry);
      const line = `Submit #${id.slice(-4)} ${clock(t)} +${((t - startedAt) / 1000).toFixed(3)}s ${step} ${status}: ${entry.detail}`;
      if (status === 'fail') Gesso.log.warn(line, ...(r !== undefined ? [r] : []));
      else Gesso.log.info(line, ...(r !== undefined ? [r] : []));
      notify();
      save();
    }

    /**
     * Run one step with a time limit.
     * @template T
     * @param {string} step  short id: read, space, slot, upload, confirm, submit, verify
     * @param {string} label  what it does, for people ("Ask Canvas for an upload slot")
     * @param {(signal: AbortSignal, ctx: { log: (detail: string, raw?: any) => void }) => Promise<T>} fn
     * @param {{ ms?: number, file?: string|null, timeoutMessage?: (ms: number) => string, transientTimeout?: boolean }} [o]
     * @returns {Promise<T>}
     */
    async function runStep(step, label, fn, o = {}) {
      if (ctrl.signal.aborted) { log(step, 'cancel', `${label}: not started (cancelled)`); throw cancelled(step, label); }
      const child = new AbortController();
      const onRunAbort = () => child.abort();
      ctrl.signal.addEventListener('abort', onRunAbort, { once: true });
      let timedOut = false;
      let timer = 0;
      const t0 = Date.now();
      log(step, 'start', label);
      try {
        const value = await new Promise((resolve, reject) => {
          // A timeout or a cancel ends the step now, whatever fn is doing.
          child.signal.addEventListener('abort', () => reject(timedOut
            ? new StepError(o.timeoutMessage ? o.timeoutMessage(o.ms || 0) : `${label}: no answer within ${fmtDuration(o.ms || 0)}.`,
              { step, label, kind: 'timeout', file: o.file ?? null, transient: o.transientTimeout !== false })
            : cancelled(step, label)), { once: true });
          if (o.ms) timer = setTimeout(() => { timedOut = true; child.abort(); }, o.ms);
          Promise.resolve().then(() => fn(child.signal, { log: (detail, raw) => log(step, 'info', detail, raw) })).then(resolve, reject);
        });
        log(step, 'ok', `${label}: done in ${((Date.now() - t0) / 1000).toFixed(1)} s`);
        return /** @type {T} */ (value);
      } catch (err) {
        const x = /** @type {any} */ (err);
        if (ctrl.signal.aborted && !timedOut) { log(step, 'cancel', `${label}: cancelled`); throw cancelled(step, label); }
        const e = x instanceof StepError ? x : new StepError(x?.message || String(err), {
          step, label, kind: x?.kind === 'stall' || x?.kind === 'server' ? x.kind : 'failed', file: o.file ?? null,
          transient: !!(x?.transient || x?.raw?.transient || x?.kind === 'network' || x?.kind === 'timeout' || x?.kind === 'stall' || x?.kind === 'server' || x?.status >= 500),
          status: x?.status || 0, raw: x?.raw,
        });
        log(step, 'fail', `${label}: ${e.message}`, e.raw);
        throw e;
      } finally {
        clearTimeout(timer);
        ctrl.signal.removeEventListener('abort', onRunAbort);
      }
    }

    return {
      id,
      record: rec,
      signal: ctrl.signal,
      log,
      step: runStep,
      /** Cancel the run: the current step stops at once. */
      cancel: () => ctrl.abort(),
      /** @param {'ok'|'failed'|'cancelled'|'unconfirmed'} outcome @param {string} [detail] */
      end(outcome, detail = '') {
        if (rec.endedAt) return;
        rec.outcome = outcome;
        rec.endedAt = Date.now();
        log('run', outcome === 'ok' ? 'ok' : outcome === 'cancelled' ? 'cancel' : 'fail', `${outcome}${detail ? `: ${detail}` : ''} (${((rec.endedAt - startedAt) / 1000).toFixed(1)} s in all)`);
      },
    };
  }

  /** @typedef {ReturnType<typeof createRun>} Run */

  Gesso.steps = {
    TIMING, StepError, createRun, sleep, isAbort, fmtDuration, clock,
    /** Logged runs, newest first (read-only use). */
    runs: () => runs,
    load,
    clear,
    /** Called whenever the log changes. Returns an unsubscribe function. */
    onChange(/** @type {() => void} */ fn) { listeners.add(fn); return () => listeners.delete(fn); },
  };
})();
