// @ts-check
/**
 * Keeps Gesso alive and never blank.
 *
 * Live bugs (user):
 *  - 2026-11-21: after idling, the page went blank (our dark <html>
 *    background, no UI, no error). Something replaced <body> under us.
 *  - 2026-11-21: the first fix "remounted" and logged success, but the
 *    page stayed blank. The log line was "now in <body>: <div#gesso-root>",
 *    and that list is taken *before* our root is put back and excludes it.
 *    So the new <body> already held a SECOND Gesso root. Only
 *    takeover.mount() makes that id: a second copy of the content script ran
 *    (Safari injects the rebuilt extension into open tabs after ⌘B). The new
 *    copy wiped the page; the old copy, whose extension context was dead,
 *    appended its stale root next to the new one and called it a success.
 *
 * Rules now:
 *  1. **A newer copy wins.** If another Gesso root is in the page, this copy
 *     stands down: observers, timers, sync and rendering stop. It checks the
 *     newer copy actually shows something a few seconds later, and reloads
 *     once if it doesn't.
 *  2. **A dead extension context never remounts.** If the page was replaced
 *     and the runtime is gone, it reloads once (fresh scripts), otherwise
 *     shows the "updated or restarted" card.
 *  3. **Success means visible.** After a remount (and at startup) the result
 *     is verified after layout. The root, <body> and <html> must not be
 *     display:none, visibility:hidden or opacity 0. The root must have a
 *     nonzero size, the shadow root must have styles, and the app frame must
 *     be styled (display: grid). The current view must have content with
 *     height, and the middle of the window must hit the root (the root itself
 *     or anything in its shadow root). "Verified visible" is logged only when
 *     every check passed.
 *  4. **Only real failures, only in a visible tab.** A hidden
 *     tab isn't laid out or painted reliably, so nothing is verified and
 *     nothing reloads while hidden: the check waits until the tab is shown,
 *     then runs once. Another copy of Gesso on top (also one that shares this
 *     script context, and so this copy's token) isn't a failure: the older
 *     copy stands down. A lookalike element is hidden. A root hidden by a
 *     style is forced visible before anything else is tried.
 *  5. **Never lose input.** Every automatic reload goes through `recover()`:
 *     if a Submit section has unsaved input or an upload running (in any
 *     copy), it doesn't reload but shows a banner with a Reload button.
 *     Otherwise one reload (2-minute cooldown), then the error card.
 *
 * Also: health checks on return (visibilitychange, pageshow incl.
 * back/forward cache, focus, online, resume), a dead-extension card, an
 * inline-styled error card (works without our stylesheet), and a persistent
 * log shown in #/debug → Recovery log.
 */
(() => {
  const LOG_KEY = 'gesso.health';
  const RELOAD_KEY = 'gesso.healthReloadAt';
  const DEAD_RELOAD_KEY = 'gesso.healthDeadReloadAt';
  const MAX_REMOUNTS_PER_MIN = 5;
  const RELOAD_COOLDOWN_MS = 2 * 60_000;
  const NEWER_COPY_GRACE_MS = 4000;

  /**
   * @typedef {{ host: HTMLElement, shadow: ShadowRoot, isHealthy: () => boolean, rerender: () => void, onStale: () => void, isStale: () => boolean, onRetire?: () => void }} HealthCtx
   */
  /** @type {HealthCtx|null} */
  let ctx = null;
  let retired = false;
  /** @type {MutationObserver[]} */
  let observers = [];
  /** @type {number[]} */
  let remounts = [];
  let cardShown = '';
  let interval = 0;
  /** Set when a check had to wait for the tab to be shown: what to verify then. */
  let pending = '';
  /** This copy found another copy showing Gesso at startup and left the page to it. */
  let stoodAside = false;
  /** This copy's own takeover module (a newer copy in the same script context replaces Gesso.takeover). */
  /** @type {any} */
  let takeoverRef = null;
  const hiddenTab = () => document.visibilityState === 'hidden';
  /** @type {Array<() => void>} */
  const unlisten = [];

  // ---------------------------------------------------------------------------
  // Log
  // ---------------------------------------------------------------------------

  function record(/** @type {string} */ cause, /** @type {string} */ action, /** @type {any} */ extra = undefined) {
    const ev = { at: new Date().toISOString(), cause, action, title: document.title, visibility: document.visibilityState };
    Gesso.log.warn(`Health: ${cause} → ${action}`, extra ?? '');
    try {
      const list = JSON.parse(localStorage.getItem(LOG_KEY) || '[]');
      list.push(ev);
      localStorage.setItem(LOG_KEY, JSON.stringify(list.slice(-20)));
    } catch { /* storage blocked: console only */ }
    return ev;
  }
  function events() { try { return JSON.parse(localStorage.getItem(LOG_KEY) || '[]'); } catch { return []; } }
  function clearEvents() { try { localStorage.removeItem(LOG_KEY); } catch { /* ignore */ } }

  const describe = (/** @type {Element|null} */ n) => (!n ? 'nothing'
    : `<${n.tagName.toLowerCase()}${n.id ? `#${n.id}` : ''}${n.className && typeof n.className === 'string' ? `.${n.className.trim().split(/\s+/).slice(0, 2).join('.')}` : ''}>`);

  // ---------------------------------------------------------------------------
  // Extension context
  // ---------------------------------------------------------------------------

  const STALE_CONTEXT = /extension context invalidated|invalid call to runtime|extension (?:was )?(?:reloaded|unloaded|disabled)|cannot access a chrome|runtime\.id|no such extension|context invalidated/i;

  function extensionAlive() {
    try {
      const rt = Gesso.browser?.runtime;
      if (!rt || !rt.id) return false;
      return !!rt.getManifest?.();
    } catch {
      return false;
    }
  }

  const EXTENSION_CARD = { kind: 'extension', title: 'The extension was updated or restarted', body: 'Reload to continue. Nothing you did was lost: everything is saved in Canvas.' };

  /** From catch blocks and global error handlers: show the card when the context is dead. */
  function noteError(/** @type {any} */ err, /** @type {string} */ where) {
    if (retired) return true;
    const msg = String(err?.message || err || '');
    if (STALE_CONTEXT.test(msg) || !extensionAlive()) {
      const unsaved = unsavedWork();
      if (unsaved) {
        // The card would cover the input; a banner leaves it usable.
        if (!document.querySelector('[data-health-banner]')) record(`extension context unavailable (${where}: ${msg.slice(0, 120) || 'runtime gone'})`, `banner instead of the card: ${unsaved}`);
        showBanner({ title: 'The extension was updated or restarted', body: `Reload to continue, after you’ve copied what you need: there’s ${unsaved}.` });
        return true;
      }
      record(`extension context unavailable (${where}: ${msg.slice(0, 120) || 'runtime gone'})`, 'asked to reload');
      showCard(EXTENSION_CARD);
      return true;
    }
    return false;
  }

  // ---------------------------------------------------------------------------
  // Card (never blank)
  // ---------------------------------------------------------------------------

  /**
   * A fixed card over the app. Inline styles only, so it renders even if the
   * app's stylesheet or shell is gone.
   * @param {{ kind: string, title: string, body: string, detail?: string }} o
   */
  function showCard({ kind, title, body, detail }) {
    if (!ctx || retired) return;
    const root = ctx.shadow;
    if (cardShown === kind && root.querySelector('[data-health-card]')) return;
    root.querySelector('[data-health-card]')?.remove();
    // An open modal <dialog> sits in the top layer above any fixed element and makes the rest inert: close it first.
    root.querySelectorAll('dialog[open]').forEach((d) => /** @type {HTMLDialogElement} */ (d).close());
    cardShown = kind;
    const dark = (ctx.host.getAttribute('data-theme') || 'dark') !== 'light';
    const css = (/** @type {HTMLElement} */ el, /** @type {Record<string,string>} */ styles) => { for (const [k, v] of Object.entries(styles)) el.style.setProperty(k, v); return el; };
    const el = (/** @type {string} */ tag, /** @type {Record<string,string>} */ styles = {}, /** @type {string} */ text = '') => { const n = document.createElement(tag); if (text) n.textContent = text; return css(n, styles); };

    const wrap = el('div', { position: 'fixed', inset: '0', 'z-index': '2147483000', display: 'grid', 'place-items': 'center', padding: '16px',
      background: dark ? 'rgba(4,6,10,.72)' : 'rgba(15,18,25,.35)', 'font-family': '-apple-system, BlinkMacSystemFont, system-ui, sans-serif' });
    wrap.setAttribute('data-health-card', kind);
    Gesso.own.add(wrap);
    const card = el('div', { 'max-width': '480px', width: '100%', padding: '24px', 'border-radius': '16px', background: dark ? '#14171e' : '#ffffff',
      color: dark ? '#e9ecf2' : '#12151b', border: `1px solid ${dark ? '#303746' : '#d3d8e0'}`, 'box-shadow': '0 24px 80px rgba(0,0,0,.45)' });
    card.setAttribute('role', 'alertdialog');
    card.setAttribute('aria-modal', 'true');
    card.setAttribute('aria-labelledby', 'health-title');
    card.setAttribute('aria-describedby', 'health-body');
    const h = el('h2', { margin: '0 0 8px', 'font-size': '18px', 'font-weight': '700' }, title);
    h.id = 'health-title';
    const p = el('p', { margin: '0 0 6px', 'line-height': '1.45', color: dark ? '#a9b1bf' : '#4a5262' }, body);
    p.id = 'health-body';
    card.append(h, p);
    if (detail) card.append(el('p', { margin: '0 0 6px', 'font-size': '12px', color: dark ? '#808a9b' : '#646d7e', 'overflow-wrap': 'anywhere' }, detail));
    const row = el('div', { display: 'flex', gap: '8px', 'margin-top': '16px', 'flex-wrap': 'wrap', 'align-items': 'center' });
    const reload = /** @type {HTMLButtonElement} */ (el('button', { height: '36px', padding: '0 16px', 'border-radius': '8px', border: '0', background: '#8b9cff', color: '#0b0d12', font: 'inherit', 'font-weight': '650', cursor: 'pointer' }, 'Reload'));
    reload.type = 'button';
    reload.setAttribute('data-health-reload', '');
    reload.addEventListener('click', () => api.reload('card: Reload'));
    const classic = /** @type {HTMLAnchorElement} */ (el('a', { padding: '0 8px', color: dark ? '#8b9cff' : '#4a57c8', 'font-weight': '600' }, 'Open Classic Canvas'));
    classic.href = `${Gesso.config.canvasOrigin}/?gesso=classic`;
    row.append(reload, classic);
    card.append(row);
    wrap.append(card);
    root.append(wrap);
    reload.focus();
  }

  function hideCard() {
    ctx?.shadow.querySelector('[data-health-card]')?.remove();
    cardShown = '';
  }

  const RENDER_CARD = { kind: 'render', title: 'Gesso couldn’t redraw this page', body: 'Reload to start it again, or use classic Canvas for now.' };

  // ---------------------------------------------------------------------------
  // Unsaved work: never reload over it
  // ---------------------------------------------------------------------------

  /**
   * What would be lost by a reload: unsaved input in a Submit section or an
   * upload in progress ('' if nothing). Asks every copy in this script context
   * (`Gesso.unsavedWork`, a shared set of checks), then the page itself, where
   * a Submit section in another copy marks itself with `data-unsaved`.
   */
  function unsavedWork() {
    for (const fn of /** @type {Set<() => string>} */ (Gesso.unsavedWork || new Set())) {
      try { const d = fn(); if (d) return d; } catch { /* a check's problem */ }
    }
    for (const n of document.querySelectorAll(`[${Gesso.own.attr}]`)) {
      const marked = /** @type {HTMLElement} */ (n).shadowRoot?.querySelector('[data-unsaved]');
      if (marked) return marked.getAttribute('data-unsaved') || 'unsaved input in a Submit section';
    }
    return '';
  }

  /**
   * A non-blocking banner at the bottom of the window (inline styles, in
   * <body>, so it shows even when the app's root or styles are the problem).
   * @param {{ title: string, body: string, detail?: string }} o
   */
  function showBanner({ title, body, detail }) {
    if (retired) return;
    document.querySelectorAll('[data-health-banner]').forEach((b) => b.remove());
    const parent = document.body || document.documentElement;
    if (!parent) return;
    const dark = (ctx?.host.getAttribute('data-theme') || 'dark') !== 'light';
    const el = (/** @type {string} */ tag, /** @type {Record<string,string>} */ styles = {}, /** @type {string} */ text = '') => {
      const n = document.createElement(tag);
      if (text) n.textContent = text;
      for (const [k, v] of Object.entries(styles)) n.style.setProperty(k, v);
      return n;
    };
    const wrap = el('div', { position: 'fixed', left: '50%', bottom: '16px', transform: 'translateX(-50%)', 'z-index': '2147483000', width: 'min(620px, calc(100vw - 32px))',
      padding: '14px 16px', 'border-radius': '12px', 'box-sizing': 'border-box', 'font-family': '-apple-system, BlinkMacSystemFont, system-ui, sans-serif', 'font-size': '14px',
      background: dark ? '#1b1f27' : '#ffffff', color: dark ? '#e9ecf2' : '#12151b', border: `1px solid ${dark ? '#8a6d2f' : '#c9a24a'}`, 'box-shadow': '0 12px 40px rgba(0,0,0,.35)',
      display: 'flex', gap: '12px', 'align-items': 'flex-start', 'flex-wrap': 'wrap' });
    wrap.setAttribute('data-health-banner', '');
    wrap.setAttribute('role', 'alert');
    Gesso.own.add(wrap);
    const text = el('div', { flex: '1 1 300px', 'min-width': '0' });
    text.append(el('p', { margin: '0 0 4px', 'font-weight': '650' }, title), el('p', { margin: '0', 'line-height': '1.45', color: dark ? '#b8c0cc' : '#4a5262' }, body));
    if (detail) text.append(el('p', { margin: '6px 0 0', 'font-size': '12px', color: dark ? '#8f98a8' : '#646d7e', 'overflow-wrap': 'anywhere' }, detail));
    const btn = (/** @type {string} */ label, /** @type {boolean} */ primary) => {
      const b = /** @type {HTMLButtonElement} */ (el('button', { height: '32px', padding: '0 14px', 'border-radius': '8px', font: 'inherit', 'font-weight': '600', cursor: 'pointer',
        border: primary ? '0' : `1px solid ${dark ? '#3a4252' : '#cfd5de'}`, background: primary ? '#8b9cff' : 'transparent', color: primary ? '#0b0d12' : 'inherit' }, label));
      b.type = 'button';
      return b;
    };
    const reload = btn('Reload', true);
    reload.setAttribute('data-health-banner-reload', '');
    reload.addEventListener('click', () => api.reload('banner: Reload'));
    const dismiss = btn('Dismiss', false);
    dismiss.addEventListener('click', () => wrap.remove());
    const row = el('div', { display: 'flex', gap: '8px', 'align-items': 'center' });
    row.append(reload, dismiss);
    wrap.append(text, row);
    parent.append(wrap);
  }

  /**
   * The one way to an automatic reload. Never in a hidden tab (it checks
   * again when the tab is shown), never over unsaved work (a banner
   * instead), at most once per 2 minutes (then the card).
   * @param {string} why  @param {{ kind: string, title: string, body: string, detail?: string }} card
   * @returns {'deferred'|'banner'|'reload'|'card'}
   */
  function recover(why, card) {
    if (hiddenTab()) {
      if (!pending) record(why, 'no reload in a hidden tab; checking again when it’s shown');
      pending = pending || why;
      return 'deferred';
    }
    const unsaved = unsavedWork();
    if (unsaved) {
      record(why, `not reloading: ${unsaved}`);
      showBanner({ title: 'Gesso hit a display problem', body: `It didn’t reload the page because there’s ${unsaved}. Finish or copy it, then reload.`, detail: why });
      return 'banner';
    }
    let last = 0;
    try { last = Number(sessionStorage.getItem(RELOAD_KEY) || 0); } catch { /* ignore */ }
    if (Date.now() - last > RELOAD_COOLDOWN_MS) {
      try { sessionStorage.setItem(RELOAD_KEY, String(Date.now())); } catch { /* ignore */ }
      record(why, 'reloading the page (once)');
      api.reload(why);
      return 'reload';
    }
    record(why, 'card shown (already reloaded in the last 2 minutes)');
    showCard({ ...card, detail: card.detail || why });
    return 'card';
  }

  // ---------------------------------------------------------------------------
  // Verification: is Gesso actually visible?
  // ---------------------------------------------------------------------------

  /**
   * Everything that would make `host` not show the app, by name. An empty
   * list means visible.
   * @param {HTMLElement} host
   * @returns {string[]}
   */
  function visibilityProblems(host) {
    const problems = [];
    if (!host.isConnected) return ['the root isn’t in the page'];
    if (host.parentElement !== document.body) problems.push(`the root is under ${describe(host.parentElement)}, not <body>`);
    for (const [node, label] of /** @type {[Element|null, string][]} */ ([[document.documentElement, '<html>'], [document.body, '<body>'], [host, 'the root']])) {
      if (!node) { problems.push(`${label} is missing`); continue; }
      const cs = getComputedStyle(node);
      if (cs.display === 'none') problems.push(`${label} is display:none`);
      if (cs.visibility === 'hidden') problems.push(`${label} is visibility:hidden`);
      if (Number(cs.opacity) === 0) problems.push(`${label} has opacity 0`);
    }
    const r = host.getBoundingClientRect();
    if (r.width < 1 || r.height < 1) problems.push(`the root is ${Math.round(r.width)}×${Math.round(r.height)} px`);
    const sh = host.shadowRoot;
    if (!sh) return [...problems, 'the root has no shadow root'];
    const sheets = /** @type {any} */ (sh).adoptedStyleSheets?.length || 0;
    if (!sheets && !sh.querySelector('style')) problems.push('the shadow root has no styles');
    const app = sh.querySelector('.app');
    if (!app) problems.push('the app frame is missing');
    else {
      if (getComputedStyle(app).display !== 'grid') problems.push('the app’s styles aren’t applied');
      const main = sh.querySelector('main');
      if (!main || !main.childElementCount) problems.push('the current view has no content');
      else if (main.getBoundingClientRect().height < 1) problems.push('the current view has no height');
    }
    if (!problems.length && innerWidth > 0 && innerHeight > 0) {
      const hit = centerHit(host);
      if (hit !== true) problems.push(`the middle of the window shows ${describe(hit)}`);
    }
    return problems;
  }

  /**
   * What's in the middle of the window: `true` when it's Gesso's. The page's
   * hit test stops at a shadow host, so our root itself counts, and so does
   * anything the shadow root's own hit test finds inside it.
   * @param {HTMLElement} host @returns {true|Element|null}
   */
  function centerHit(host) {
    const x = innerWidth / 2;
    const y = innerHeight / 2;
    const hit = document.elementFromPoint(x, y);
    if (hit === host || (hit && host.contains(hit))) return true;
    const sh = host.shadowRoot;
    try { const inner = sh?.elementFromPoint?.(x, y); if (inner && sh?.contains(inner)) return true; } catch { /* no shadow hit test */ }
    return hit;
  }

  /** Another element with our root's id (another copy's root, or a lookalike). */
  const sameId = (/** @type {HTMLElement} */ host, /** @type {Element|null} */ n) => !!n && n !== host && n.id === host.id;
  /** When a copy mounted (takeover.mount stamps it); 0 = unknown (an older Gesso). */
  const born = (/** @type {Element} */ n) => Number(n.getAttribute('data-gesso-born')) || 0;

  /**
   * Let the remount settle. Not requestAnimationFrame: it never fires in a
   * hidden tab (where the page is most likely replaced), and the checks
   * below force layout themselves (getComputedStyle / getBoundingClientRect).
   */
  const afterLayout = () => new Promise((r) => setTimeout(r, 80));

  /**
   * Verify `host` shows the app. In a hidden tab nothing is checked: the
   * check runs once when the tab is shown. On a real failure: another copy
   * on top → this copy stands down; a lookalike on top → hidden; the root
   * hidden by a style → forced visible; then `recover()`.
   * @param {HTMLElement} host @param {string} what
   * @returns {Promise<boolean>} false only for a real failure that went to recover()
   */
  async function verify(host, what) {
    if (hiddenTab()) return defer(what);
    await afterLayout();
    if (retired) return true; // stood down meanwhile: the newer copy is checked separately
    if (hiddenTab()) return defer(what);
    let problems = visibilityProblems(host);
    if (!problems.length) {
      record(what, 'verified visible');
      return true;
    }
    // Another copy of Gesso is in the page (its guard may be what hides this root): the newer one wins.
    const other = otherRoot();
    if (other) { retire(other, `${what}; another copy of Gesso is in the page`); return true; }
    // Something else wearing our root's id is on top (an older copy's leftover, a lookalike): hide it.
    const hit = centerHit(host);
    if (hit !== true && sameId(host, hit)) {
      /** @type {HTMLElement} */ (hit).style.setProperty('display', 'none', 'important');
      record(`${what}: ${describe(hit)} (not this copy’s root) covered the window`, 'hid it');
      problems = visibilityProblems(host);
    }
    // The root hidden by a style (a page rule, a stray inline style): force it visible.
    if (problems.some((p) => /^the root (is display:none|is visibility:hidden|has opacity 0|is \d+×\d+ px)/.test(p))) {
      host.style.setProperty('display', 'block', 'important');
      host.style.setProperty('visibility', 'visible', 'important');
      host.style.setProperty('opacity', '1', 'important');
      const before = problems.join('; ');
      problems = visibilityProblems(host);
      if (!problems.length) { record(`${what}: ${before}`, 'repaired (forced the root visible); verified visible'); return true; }
    }
    if (!problems.length) { record(what, 'verified visible'); return true; }
    return recover(`${what}: verification failed (${problems.join('; ')})`, RENDER_CARD) === 'deferred';
  }

  /** Remember a check for when the tab is shown (logged once). */
  function defer(/** @type {string} */ what) {
    if (!pending) record(what, 'check deferred until the tab is visible');
    pending = pending || what;
    return true;
  }

  /** Run the check that waited for the tab to be shown (once). */
  function runPending(/** @type {string} */ reason) {
    if (!pending || !ctx || retired || hiddenTab()) return;
    const what = pending;
    pending = '';
    verify(ctx.host, `${what} (checked when the tab was shown: ${reason})`);
  }

  // ---------------------------------------------------------------------------
  // Watchdog: keep the root in the page
  // ---------------------------------------------------------------------------

  /**
   * Another Gesso root in the page from a NEWER copy of the content script?
   * A genuine copy's root has its own shadow root and is either one of ours
   * (`Gesso.own`: a newer copy that runs in this same script context shares
   * the namespace, so its token and its node set are this copy's) or
   * carries another copy's token. Newer = mounted later (`data-gesso-born`,
   * stamped since 1.4a): a root without the stamp comes from an older Gesso,
   * so it's older than this copy. (A root of ours without a stamp only
   * happens in the dev preview; then any copy counts as newer.) An element
   * that merely copies our id or token isn't a copy (the hider deals with
   * it).
   */
  function otherRoot() {
    if (!ctx) return null;
    const host = ctx.host;
    const mine = born(host);
    return [...document.querySelectorAll(`#${CSS.escape(host.id)}`)].find((n) => {
      if (n === host || !/** @type {HTMLElement} */ (n).shadowRoot) return false;
      const token = n.getAttribute(Gesso.own.attr);
      const copy = Gesso.own.has(n) || (!!token && token !== Gesso.own.token);
      if (!copy) return false;
      const theirs = born(n);
      if (!mine) return true;
      return theirs > mine; // 0 (no stamp) is never newer
    }) || null;
  }

  /** This copy stops everything and leaves the page to the newer copy. */
  function retire(/** @type {Element} */ other, /** @type {string} */ trigger) {
    if (retired || !ctx) return;
    retired = true;
    observers.forEach((o) => o.disconnect());
    observers = [];
    clearInterval(interval);
    unlisten.splice(0).forEach((f) => f());
    if (ctx.host.isConnected) ctx.host.remove();
    document.querySelectorAll('[data-health-banner]').forEach((b) => { if (Gesso.own.has(b)) b.remove(); });
    (takeoverRef || Gesso.takeover)?.removeGuard?.(); // this copy's guard would hide the newer copy's root
    try { ctx.onRetire?.(); } catch { /* best effort */ }
    record(`a newer copy of Gesso took over the page (${trigger}; extension likely rebuilt or updated)`, 'this copy stood down');
    // The newer copy should be showing something shortly (checked in a visible tab). If not, reload once.
    const check = () => {
      if (!other.isConnected) return; // replaced again: whoever is there now is in charge
      if (hiddenTab()) { // not now: once the tab is shown, after the same grace
        const onShow = () => { if (hiddenTab()) return; document.removeEventListener('visibilitychange', onShow); setTimeout(check, NEWER_COPY_GRACE_MS); };
        document.addEventListener('visibilitychange', onShow);
        return;
      }
      const problems = visibilityProblems(/** @type {HTMLElement} */ (other));
      if (problems.length) reloadOrCardRetired(`the newer copy isn’t showing anything after ${NEWER_COPY_GRACE_MS / 1000} s (${problems.join('; ')})`);
      else record('the newer copy is showing Gesso', 'verified visible');
    };
    setTimeout(check, NEWER_COPY_GRACE_MS);
  }

  /** A retired copy can't show cards in its own (detached) root; it can still reload once (never over unsaved work). */
  function reloadOrCardRetired(/** @type {string} */ why) {
    const unsaved = unsavedWork();
    if (unsaved) { record(why, `not reloading: ${unsaved}`); return; }
    let last = 0;
    try { last = Number(sessionStorage.getItem(RELOAD_KEY) || 0); } catch { /* ignore */ }
    if (Date.now() - last > RELOAD_COOLDOWN_MS) {
      try { sessionStorage.setItem(RELOAD_KEY, String(Date.now())); } catch { /* ignore */ }
      record(why, 'reloading the page (once)');
      api.reload(why);
    } else {
      record(why, 'left to the newer copy (already reloaded in the last 2 minutes)');
    }
  }

  /**
   * Put the root back if it left the page, then verify it's visible.
   * @returns {boolean} false if it didn't (or shouldn't) remount
   */
  function ensureMounted(/** @type {string} */ trigger) {
    if (!ctx || retired) return true;
    const { host } = ctx;
    if (host.isConnected && host.parentElement === document.body) return true;

    // 1. A newer copy wins.
    const other = otherRoot();
    if (other) { retire(other, trigger); return false; }

    const what = !document.documentElement ? 'the whole document was cleared'
      : !document.body ? '<body> was removed'
        : host.isConnected ? `the root was moved under <${host.parentElement?.tagName.toLowerCase()}>`
          : document.body.dataset.gessoBody !== '1' ? '<body> was replaced' : 'the root was removed from <body>';
    const foreign = document.body ? [...document.body.children].filter((c) => c !== host).map(describe).slice(0, 3).join(', ') : '';
    const cause = `${what} (${trigger})${foreign ? `; now in <body>: ${foreign}` : ''}`;

    // 2. A dead extension context never remounts: reload, which brings fresh,
    //    live scripts (so it can't loop like a broken render could). Only a
    //    10 s guard against rapid repeats; inside it, attach the root just to
    //    show the card (a card in a detached root would never be seen).
    if (!extensionAlive()) {
      // Not in a hidden tab (it's looked at again when shown), and never over unsaved work:
      // then the root goes back only so the user can see and copy it, with a banner.
      if (hiddenTab()) {
        if (!pending) record(`${cause}, and the extension context is gone`, 'no reload in a hidden tab; checking again when it’s shown');
        pending = pending || cause;
        watch();
        return false;
      }
      const unsaved = unsavedWork();
      if (unsaved) {
        record(`${cause}, and the extension context is gone`, `not reloading: ${unsaved}`);
        (document.body || document.documentElement)?.append(host);
        showBanner({ title: 'The extension was updated or restarted', body: `Gesso didn’t reload the page because there’s ${unsaved}. Copy what you need, then reload.` });
        watch();
        return false;
      }
      let last = 0;
      try { last = Number(sessionStorage.getItem(DEAD_RELOAD_KEY) || 0); } catch { /* ignore */ }
      if (Date.now() - last > 10_000) {
        try { sessionStorage.setItem(DEAD_RELOAD_KEY, String(Date.now())); } catch { /* ignore */ }
        record(`${cause}, and the extension context is gone`, 'not remounting; reloading the page');
        api.reload('dead extension context after the page was replaced');
      } else {
        record(`${cause}, and the extension context is gone (reloaded seconds ago)`, 'showing the “updated or restarted” card');
        (document.body || document.documentElement)?.append(host);
        showCard(EXTENSION_CARD);
      }
      watch(); // keep observing whatever <body> is current
      return false;
    }

    const now = Date.now();
    remounts = remounts.filter((t) => now - t < 60_000);
    if (remounts.length >= MAX_REMOUNTS_PER_MIN) {
      record(`${cause}; ${remounts.length} remounts in a minute`, 'stopped remounting');
      recover('the page keeps being replaced', { kind: 'loop', title: 'Canvas keeps replacing this page', body: 'Something on the page keeps removing Gesso. Reload, or use classic Canvas for now.', detail: `Last: ${cause}` });
      return false;
    }
    remounts.push(now);

    let html = document.documentElement;
    if (!html) { html = document.createElement('html'); document.appendChild(html); }
    if (!document.head) html.prepend(document.createElement('head'));
    if (!document.querySelector('head > title')) { const t = document.createElement('title'); t.textContent = 'Gesso'; document.head.append(t); }
    let body = document.body;
    if (!body) { body = document.createElement('body'); html.append(body); }
    body.style.setProperty('margin', '0');
    body.dataset.gessoBody = '1';
    const light = host.getAttribute('data-theme') === 'light';
    html.style.setProperty('background', light ? '#f3f4f7' : '#0b0d12');
    html.style.setProperty('color-scheme', light ? 'light' : 'dark');
    Gesso.own.add(host); // ours before the observers see it in the new <body>
    body.append(host);
    Gesso.takeover?.ensureGuard?.(host);
    watch(); // the <html>/<body> we observed may be new elements now
    // The same root came back with its shadow DOM and state; only redraw if the view is actually broken.
    if (!ctx.isHealthy()) { try { ctx.rerender(); } catch (err) { Gesso.log.error('Re-render after remount failed', err); } }
    record(cause, 'root reattached; verifying it’s visible');
    // 3. Success means visible.
    verify(host, `remount after: ${what}`);
    return true;
  }

  function watch() {
    observers.forEach((o) => o.disconnect());
    observers = [];
    const detached = () => !!ctx && !retired && (!ctx.host.isConnected || ctx.host.parentElement !== document.body);
    const check = (/** @type {string} */ t) => () => { if (detached()) queueMicrotask(() => ensureMounted(t)); };
    const add = (/** @type {Node|null} */ node, /** @type {string} */ label) => {
      if (!node) return;
      const o = new MutationObserver(check(label));
      o.observe(node, { childList: true });
      observers.push(o);
    };
    add(document, 'document changed');
    add(document.documentElement, '<html> children changed');
    add(document.body, '<body> children changed');
  }

  // ---------------------------------------------------------------------------
  // Returning to the tab
  // ---------------------------------------------------------------------------

  function onReturn(/** @type {string} */ reason) {
    if (!ctx || retired) return;
    const other = otherRoot();
    if (other) { retire(other, reason); return; }
    if (!extensionAlive()) {
      // A replacement noticed while hidden left the root out: decide now, in a visible tab.
      if (!hiddenTab() && (!ctx.host.isConnected || ctx.host.parentElement !== document.body)) { pending = ''; ensureMounted(reason); }
      else noteError(new Error('runtime unavailable'), reason);
      return;
    }
    if (cardShown === 'extension') hideCard();
    if (!ensureMounted(reason)) return;
    if (hiddenTab()) return; // (focus/online can fire in a background tab) nothing is checked until it's shown
    if (!ctx.isHealthy()) {
      record(`app frame or view missing on ${reason}`, 're-rendering');
      try { ctx.rerender(); } catch (err) { Gesso.log.error('Re-render failed', err); }
      if (!ctx.isHealthy()) {
        recover(`app still missing after re-render (${reason})`, RENDER_CARD);
        return;
      }
    }
    if (ctx.isStale()) ctx.onStale();
    if (pending === STARTUP) { pending = ''; verifyStartup(); }
    else runPending(reason);
  }

  // ---------------------------------------------------------------------------
  // Install
  // ---------------------------------------------------------------------------

  /** @param {HealthCtx} c */
  function install(c) {
    if (stoodAside) { try { c.onRetire?.(); } catch { /* best effort */ } return; } // another copy has the page
    ctx = c;
    retired = false;
    takeoverRef = Gesso.takeover;
    if (document.body) document.body.dataset.gessoBody = '1';
    watch();
    unlisten.splice(0).forEach((f) => f());
    const on = (/** @type {EventTarget} */ t, /** @type {string} */ type, /** @type {(e: any) => void} */ fn) => { t.addEventListener(type, fn); unlisten.push(() => t.removeEventListener(type, fn)); };
    const visible = () => document.visibilityState !== 'hidden';
    on(document, 'visibilitychange', () => { if (visible()) onReturn('visibilitychange'); });
    on(window, 'pageshow', (e) => onReturn(e.persisted ? 'pageshow (back/forward cache)' : 'pageshow'));
    on(window, 'pagehide', (e) => Gesso.log.info(`pagehide${e.persisted ? ' (may be cached)' : ''}`));
    on(window, 'focus', () => onReturn('focus'));
    on(window, 'online', () => onReturn('online'));
    on(document, 'resume', () => onReturn('resume'));
    on(document, 'freeze', () => Gesso.log.info('Page frozen by the browser'));
    on(window, 'unhandledrejection', (e) => { if (STALE_CONTEXT.test(String(e.reason?.message || e.reason || ''))) noteError(e.reason, 'unhandled rejection'); });
    on(window, 'error', (e) => { if (STALE_CONTEXT.test(String(e.message || ''))) noteError(e.error || e.message, 'error event'); });
    clearInterval(interval);
    interval = window.setInterval(() => {
      if (!ctx || retired) return;
      const other = otherRoot();
      if (other) { retire(other, 'periodic check'); return; }
      if (!ctx.host.isConnected || ctx.host.parentElement !== document.body) ensureMounted('periodic check');
    }, 3000);
  }

  const STARTUP = 'startup';

  /**
   * Startup counts too (called by app.js after the first paint): if it isn't
   * visible, the same steps as a remount (`verify`). In a background tab it
   * waits until the tab is shown. A healthy start resets the cooldown and
   * isn't logged.
   */
  async function verifyStartup() {
    if (!ctx || retired) return;
    if (hiddenTab()) { pending = pending || STARTUP; return; }
    await afterLayout();
    if (!ctx || retired) return;
    if (hiddenTab()) { pending = pending || STARTUP; return; }
    if (!visibilityProblems(ctx.host).length) { try { sessionStorage.removeItem(RELOAD_KEY); } catch { /* ignore */ } return; }
    verify(ctx.host, 'not visible after startup');
  }

  /**
   * Startup watchdog (main.js, right after mounting): if this copy
   * hasn't painted 10 s later, reload once, then the startup error screen.
   * But not in a hidden tab (it looks again 3 s after the tab is shown), not
   * when another copy is showing Gesso (this copy steps aside), and never over
   * unsaved work (a banner).
   * @param {{ host: HTMLElement, shadow: ShadowRoot }} mounted
   * @param {{ onFatal: (err: Error) => void, delayMs?: number }} o
   */
  function startupWatchdog(mounted, { onFatal, delayMs = 10_000 }) {
    const KEY = 'gesso.startupReloadAt';
    const painted = () => !!(mounted.shadow.querySelector('.app') || mounted.shadow.querySelector('.fatal'));
    const why = 'nothing painted 10 s after Gesso mounted';
    let deferredLogged = false;
    const check = () => {
      if (painted() || retired || stoodAside) return;
      if (hiddenTab()) {
        if (!deferredLogged) { deferredLogged = true; record(why, 'check deferred until the tab is visible'); }
        const onShow = () => { if (hiddenTab()) return; document.removeEventListener('visibilitychange', onShow); setTimeout(check, 3000); };
        document.addEventListener('visibilitychange', onShow);
        return;
      }
      // Another copy (e.g. the one this rebuild was meant to replace) is showing Gesso: leave the page to it.
      const showing = [...document.querySelectorAll(`#${CSS.escape(mounted.host.id)}`)]
        .find((n) => n !== mounted.host && /** @type {HTMLElement} */ (n).shadowRoot && !visibilityProblems(/** @type {HTMLElement} */ (n)).length);
      if (showing) {
        stoodAside = true;
        mounted.host.remove();
        record(`${why}, but another copy of Gesso is showing`, 'this copy stepped aside (no reload)');
        return;
      }
      const unsaved = unsavedWork();
      if (unsaved) {
        record(why, `not reloading: ${unsaved}`);
        showBanner({ title: 'Gesso didn’t finish starting', body: `It didn’t reload the page because there’s ${unsaved}. Finish or copy it, then reload.` });
        return;
      }
      let last = 0;
      try { last = Number(sessionStorage.getItem(KEY) || 0); } catch { /* ignore */ }
      if (Date.now() - last > RELOAD_COOLDOWN_MS) {
        try { sessionStorage.setItem(KEY, String(Date.now())); } catch { /* ignore */ }
        record(why, 'reloading the page (once)');
        api.reload(why);
      } else {
        record(`${why}, again`, 'startup error screen');
        onFatal(new Error('Gesso didn’t finish starting (twice in a row).'));
      }
    };
    setTimeout(check, delayMs);
  }

  const api = {
    install, ensureMounted, onReturn, noteError, extensionAlive, showCard, hideCard, showBanner, record, events, clearEvents, visibilityProblems, verifyStartup,
    startupWatchdog, unsavedWork, recover,
    isRetired: () => retired,
    /** What waits for the tab to be shown ('' = nothing). */
    pending: () => pending,
    /** Replaceable in tests (location.reload can't be stubbed). */
    reload: (/** @type {string} */ why) => { Gesso.log.warn(`Reloading: ${why}`); location.reload(); },
    /** For tests: forget remount/reload history; optionally undo a stand-down. */
    _reset: (/** @type {{ unretire?: boolean }} */ { unretire = false } = {}) => {
      remounts = [];
      cardShown = '';
      pending = '';
      stoodAside = false;
      document.querySelectorAll('[data-health-banner]').forEach((b) => b.remove());
      try { sessionStorage.removeItem(RELOAD_KEY); sessionStorage.removeItem(DEAD_RELOAD_KEY); sessionStorage.removeItem('gesso.startupReloadAt'); } catch { /* ignore */ }
      if (unretire && retired && ctx) { const c = ctx; retired = false; install(c); }
      else if (!retired) watch();
    },
  };
  Gesso.health = api;
})();
