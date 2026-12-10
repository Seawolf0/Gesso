// @ts-check
/**
 * Course workspace → Recordings tab: the course's Panopto,
 * inside Gesso.
 *
 * How it launches: a same-origin frame of Canvas's own tool page
 * (`/courses/:id/external_tools/:toolId`), the page native Canvas shows for
 * the "Panopto Recordings" tab. Canvas runs the LTI launch in its usual
 * `tool_content` frame, with its own postMessage handlers and storage frame,
 * so Panopto sees exactly what it sees in Canvas. Gesso only adds a stylesheet
 * to that page hiding Canvas's navigation, so the tool fills the frame.
 * (Gesso's content scripts don't run in frames, so nothing else of Gesso is in there.)
 *
 * What it watches, without ever reading Panopto (a cross-origin frame):
 *   - the Canvas page itself: if it doesn't load as Canvas (signed out, sent
 *     elsewhere) or has no tool frame (tool turned off), show the card instead
 *   - Panopto's frame: it must reach a non-Canvas origin; Panopto's pages hold
 *     frames of their own, and a frame's child count is readable across
 *     origins, so "it has child frames" confirms Panopto drew a real page
 *   - a launch loop (Safari's classic symptom when cookies are blocked):
 *     many loads in a short time → the card
 *   - slow or unconfirmed: the frame stays, with the new-tab way out made prominent
 * A Panopto sign-in prompt can't be told apart from the outside, so the line
 * under the frame always offers the new tab, and Settings → Recordings can
 * make the card the default.
 *
 * The frame element is kept across re-renders (the workspace re-renders on
 * every data change, and re-inserting an iframe reloads it): course.js keeps
 * this controller and only re-attaches it when the tab is opened.
 */
(() => {
  const { h, replace } = Gesso.dom;
  const { icon } = Gesso.icons;
  const ui = Gesso.ui;

  /** Timings (ms). An object so tests can shorten them. */
  const TIMING = {
    loopLoads: 8,         // tool-frame loads…
    loopWindow: 20_000,   // …within this long = a launch loop
    settle: 1_200,        // after Panopto's first load, before showing it unconfirmed
    unconfirmed: 12_000,  // Panopto loaded but never showed a real page
    slow: 25_000,         // never reached Panopto at all
    every: 100,
  };

  /** What Gesso asks the framed Canvas page to hide; the tool fills the rest. */
  const EMBED_CSS = `
    #header, #mobile-header, .ic-app-header, .ic-app-nav-toggle-and-crumbs, #left-side,
    #right-side-wrapper, .ic-Layout-watermark, #footer, .ic-app-footer, #flash_message_holder { display: none !important; }
    html, body { height: 100% !important; min-height: 0 !important; margin: 0 !important; overflow: hidden !important; background: transparent !important; }
    #application, #wrapper, #main, #not_right_side, #content-wrapper, #content, .tool_content_wrapper {
      margin: 0 !important; padding: 0 !important; border: 0 !important; max-width: none !important;
      min-height: 0 !important; height: 100% !important; width: 100% !important; box-sizing: border-box !important;
    }
    iframe.tool_launch, iframe[id^="tool_content"] { display: block !important; width: 100% !important; height: 100% !important; border: 0 !important; }
  `;

  /** Permissions Canvas itself gives the tool frame (copied from its live page). Ours delegates to Canvas's page. */
  const ALLOW = 'geolocation; microphone; camera; midi; encrypted-media; autoplay; clipboard-write; display-capture; fullscreen; picture-in-picture';

  const abs = (/** @type {string} */ path) => `${Gesso.config.canvasOrigin}${path}`;

  /**
   * Where the frame points. Replaceable so the dev preview can serve a
   * stand-in tool page instead of real Canvas.
   * @param {string} path  Canvas path of the tool page
   */
  let frameSrc = (path) => abs(path);

  /** True when the frame shows a page of another origin (reading it throws). */
  function isCross(/** @type {HTMLIFrameElement} */ f) {
    try { void f.contentWindow?.location.href; return false; } catch { return true; }
  }

  /** Child frames of a (possibly cross-origin) frame's window; readable across origins. */
  function childFrames(/** @type {HTMLIFrameElement} */ f) {
    try { return f.contentWindow?.length || 0; } catch { return 0; }
  }

  /**
   * Watches one launch. Calls `onChange(state)` when its phase changes:
   *   loading → ready | unconfirmed | slow → (ready) ; any → failed
   * @param {HTMLIFrameElement} frame
   * @param {string} toolPath
   * @param {(s: { phase: string, reason?: string }) => void} onChange
   */
  function watchLaunch(frame, toolPath, onChange) {
    const started = Date.now();
    /** @type {{ phase: string, reason?: string }} */
    let state = { phase: 'loading' };
    let outerLoaded = false;
    /** @type {HTMLIFrameElement|null} */
    let tool = null;
    /** @type {number[]} */
    const toolLoads = [];
    let firstCrossAt = 0;
    let confirmed = false;
    let stopped = false;

    const set = (/** @type {string} */ phase, /** @type {string} */ reason = '') => {
      if (stopped || (state.phase === phase && state.reason === reason)) return;
      state = { phase, reason };
      Gesso.log.info(`Recordings: ${phase}${reason ? ` (${reason})` : ''}`);
      (Gesso.diagnostics ||= {}).recordings = { phase, reason, toolLoads: toolLoads.length, confirmed, ms: Date.now() - started };
      onChange(state);
    };

    /** The framed Canvas document, when it's ours to read. */
    const doc = () => { try { return frame.contentDocument; } catch { return null; } };

    function injectChrome(/** @type {Document} */ d) {
      if (d.getElementById('gesso-embed') || !d.documentElement) return;
      const style = d.createElement('style');
      style.id = 'gesso-embed';
      style.textContent = EMBED_CSS;
      (d.head || d.documentElement).append(style);
    }

    function onToolLoad() {
      const now = Date.now();
      toolLoads.push(now);
      while (toolLoads.length && now - toolLoads[0] > TIMING.loopWindow) toolLoads.shift();
      if (toolLoads.length >= TIMING.loopLoads) { set('failed', 'loop'); return; }
      if (tool && isCross(tool) && !firstCrossAt) firstCrossAt = now;
    }

    function tick() {
      if (stopped) return;
      if (!frame.isConnected && outerLoaded) { stopped = true; window.clearInterval(timer); return; } // view rebuilt
      const d = doc();
      // 1. Hide Canvas's navigation as soon as the tool page exists (the frame
      //    starts as about:blank; it only ever loads the tool page).
      if (d && d.documentElement && d.URL !== 'about:blank') injectChrome(d);
      // 2. Find Canvas's tool frame (its id has a random number: tool_content_667).
      if (d && !tool) {
        tool = /** @type {HTMLIFrameElement|null} */ (d.querySelector('iframe.tool_launch, iframe[id^="tool_content"]'));
        if (tool) tool.addEventListener('load', onToolLoad);
      }
      if (outerLoaded && state.phase !== 'failed') {
        if (!d) { set('failed', 'not-canvas'); return; } // sent to another site, e.g. a sign-in page
        const p = d.location?.pathname || '';
        if (/^\/login\b/.test(p)) { set('failed', 'signed-out'); return; }
        if (!tool && d.readyState === 'complete') { set('failed', 'no-tool'); return; }
      }
      // 3. Is Panopto there?
      if (tool && isCross(tool)) {
        if (!firstCrossAt) firstCrossAt = Date.now();
        if (childFrames(tool) > 0) confirmed = true;
      }
      const now = Date.now();
      if (confirmed) set('ready');
      else if (firstCrossAt && now - firstCrossAt > TIMING.unconfirmed) set('unconfirmed');
      else if (firstCrossAt && now - firstCrossAt > TIMING.settle && state.phase === 'loading') set('settling');
      else if (!firstCrossAt && now - started > TIMING.slow) set('slow');
    }

    frame.addEventListener('load', () => { outerLoaded = true; tick(); });
    const timer = window.setInterval(() => {
      tick();
      // Keep watching until confirmed (loads still count for the loop check through the listener).
      if (confirmed || state.phase === 'failed') window.clearInterval(timer);
    }, TIMING.every);

    return {
      get state() { return state; },
      stop() { stopped = true; window.clearInterval(timer); tool?.removeEventListener('load', onToolLoad); },
    };
  }

  const FAIL_TEXT = /** @type {Record<string, [string, string]>} */ ({
    loop: ['Panopto kept reloading', 'Inside a frame, Panopto couldn’t finish signing you in. Safari’s cross-site cookie blocking usually causes this. It works in its own tab.'],
    'not-canvas': ['Canvas didn’t open the recordings', 'Canvas sent the page somewhere else, usually its sign-in. Sign in to Canvas, then try again here.'],
    'signed-out': ['You’re signed out of Canvas', 'Sign in to Canvas, then try again here.'],
    'no-tool': ['Canvas didn’t start Panopto', 'Canvas opened the page but no tool started. The tool may be turned off for this course right now.'],
  });

  /** One per course workspace; keeps its frame while the Recordings tab is open. */
  function create() {
    const el = h('div', { class: 'rec' });
    /** Identity of what's mounted: course, tool, mode, attempt. */
    let mountedKey = '';
    let attempt = 0;
    /** Session override after a failure ("Try again in Gesso") or a card for this visit. */
    let forceEmbed = false;
    /** @type {ReturnType<typeof watchLaunch>|null} */
    let watcher = null;
    /** @type {{ phase: string, reason?: string }} */
    let launch = { phase: 'loading' };
    /** @type {any} */
    let last = null;

    // Embed-mode parts. The stage (holding the frame) is never re-rendered.
    const bar = h('div', { class: 'rec__bar' });
    const stage = h('div', { class: 'rec__stage' });
    const overlay = h('div', { class: 'rec__overlay' });
    const help = h('div', { class: 'rec__help' });
    const status = h('p', { class: 'sr-only', role: 'status' });

    function stop() {
      watcher?.stop();
      watcher = null;
      window.removeEventListener('resize', onResize);
    }

    function sizeStage() {
      if (!stage.isConnected) return;
      const top = stage.getBoundingClientRect().top + window.scrollY;
      const helpH = help.getBoundingClientRect().height || 40;
      stage.style.setProperty('--rec-h', `${Math.max(460, Math.round(window.innerHeight - top - helpH - 28))}px`);
    }
    let resizeTimer = 0;
    const onResize = () => { clearTimeout(resizeTimer); resizeTimer = window.setTimeout(sizeStage, 120); };

    function mountFrame(/** @type {any} */ course, /** @type {any} */ tool) {
      stop();
      const p = Gesso.tools.paths(course.id, tool.toolId);
      const frame = /** @type {HTMLIFrameElement} */ (h('iframe', {
        class: 'rec__frame',
        title: `${tool.label}, ${Gesso.derive.courseTitle(course)}`,
        allow: ALLOW,
        allowfullscreen: true,
        'data-fkey': 'rec-frame',
      }));
      launch = { phase: 'loading' };
      watcher = watchLaunch(frame, p.tool, (s) => { launch = s; paint(); });
      replace(stage, frame, overlay);
      window.addEventListener('resize', onResize);
      frame.src = frameSrc(p.tool);
      replace(el, bar, stage, help, status);
    }

    function card(/** @type {any} */ course, /** @type {any} */ tool, /** @type {string|null} */ failure) {
      const p = Gesso.tools.paths(course.id, tool.toolId);
      const [title, body] = failure
        ? FAIL_TEXT[failure] || ['Recordings didn’t load here', 'They still open in their own tab.']
        : ['Lecture recordings', `${tool.label} opens in its own tab, signed in through Canvas.`];
      return h('section', { class: ['panel', 'rec-card', failure && 'rec-card--failed'], 'aria-labelledby': 'rec-card-title' },
        h('div', { class: 'rec-card__icon', 'aria-hidden': 'true' }, icon(failure ? 'alert' : 'video', { size: 22 })),
        h('div', { class: 'rec-card__text' },
          h('h2', { class: 'rec-card__title', id: 'rec-card-title' }, title),
          h('p', { class: 'rec-card__body' }, body,
            !failure && h('span', null, ' To show Panopto here instead, use the button below or ',
              h('a', { class: 'link', href: Gesso.router.href('/settings?section=recordings'), 'data-fkey': 'rec-card-settings' }, 'Settings → Recordings'), '.')),
          h('div', { class: 'rec-card__actions' },
            h('a', { class: 'btn btn--primary', href: abs(p.newTab), target: '_blank', rel: 'noopener', 'data-fkey': 'rec-newtab' },
              'Open Panopto in a new tab', icon('external', { size: 13 })),
            h('a', { class: 'btn', href: abs(p.tool), 'data-fkey': 'rec-canvas' }, 'Open in Canvas'),
            failure
              ? h('button', { class: 'btn btn--ghost', type: 'button', 'data-fkey': 'rec-retry', onClick: () => { forceEmbed = true; attempt++; refresh(); } }, icon('refresh', { size: 14 }), 'Try again in Gesso')
              : h('button', { class: 'btn btn--ghost', type: 'button', 'data-fkey': 'rec-embed', onClick: () => Gesso.settings.update({ recordingsOpen: 'gesso' }) }, 'Show recordings in Gesso instead'))));
    }

    /** Repaint the bar, overlay and help line for the current launch phase. */
    function paint() {
      if (!last) return;
      const { course, tool } = last;
      if (launch.phase === 'failed') { refresh(); return; }
      const p = Gesso.tools.paths(course.id, tool.toolId);
      const loading = launch.phase === 'loading' || launch.phase === 'slow';
      const shown = launch.phase === 'ready' || launch.phase === 'settling' || launch.phase === 'unconfirmed';
      stage.classList.toggle('rec__stage--shown', shown);
      overlay.hidden = shown;
      replace(overlay, launch.phase === 'slow'
        ? h('div', { class: 'rec__overlay-inner' },
          icon('clock', { size: 22 }),
          h('p', { class: 'rec__overlay-title' }, 'Panopto is taking a while'),
          h('p', { class: 'rec__overlay-body' }, 'It may still appear. Or open it in its own tab.'),
          h('a', { class: 'btn btn--sm', href: abs(p.newTab), target: '_blank', rel: 'noopener' }, 'Open Panopto in a new tab', icon('external', { size: 12 })))
        : h('div', { class: 'rec__overlay-inner' },
          icon('refresh', { size: 20, class: 'spin' }),
          h('p', { class: 'rec__overlay-title' }, 'Opening Panopto…')));
      replace(bar,
        h('span', { class: 'rec__title' }, icon('video', { size: 16 }), tool.label),
        h('span', { class: 'rec__state' }, loading ? 'Loading…' : launch.phase === 'unconfirmed' ? 'Not confirmed' : ''),
        h('span', { style: { flex: '1' } }),
        h('button', { class: 'btn btn--ghost btn--sm', type: 'button', 'data-fkey': 'rec-reload', onClick: () => { attempt++; refresh(); } }, icon('refresh', { size: 14 }), 'Reload'),
        h('a', { class: 'btn btn--sm', href: abs(p.newTab), target: '_blank', rel: 'noopener', 'data-fkey': 'rec-bar-newtab' }, 'Open in new tab', icon('external', { size: 12 })),
        h('a', { class: 'btn btn--ghost btn--sm', href: abs(p.tool), 'data-fkey': 'rec-bar-canvas' }, 'Open in Canvas'));
      const warn = launch.phase === 'unconfirmed' || launch.phase === 'slow';
      replace(help, h('p', { class: ['rec__help-text', warn && 'rec__help-text--warn'] },
        warn && icon('alert', { size: 14 }),
        h('span', null,
          warn ? 'Panopto hasn’t shown your recordings yet. If it’s blank or asking you to sign in, ' : 'Blank, or asking you to sign in? ',
          h('a', { class: 'link', href: abs(p.newTab), target: '_blank', rel: 'noopener', 'data-fkey': 'rec-help-newtab' }, warn ? 'open Panopto in a new tab' : 'Open Panopto in a new tab'),
          '.'),
        h('button', { class: 'linkbtn', type: 'button', 'data-fkey': 'rec-always-tab', onClick: () => Gesso.settings.update({ recordingsOpen: 'tab' }) }, 'Always open recordings in a new tab'),
        h('a', { class: 'linkbtn', href: Gesso.router.href('/settings?section=recordings'), 'data-fkey': 'rec-settings' }, 'Settings')));
      status.textContent = loading ? 'Opening Panopto' : launch.phase === 'ready' ? 'Panopto recordings loaded' : '';
      sizeStage();
    }

    /** Decide card vs frame for the current inputs, (re)mounting only when that changes. */
    function refresh() {
      if (!last) return;
      const { course, tool, settings } = last;
      const failed = launch.phase === 'failed' ? launch.reason || 'unknown' : null;
      const mode = failed && !forceEmbed ? 'failed' : settings.recordingsOpen === 'tab' && !forceEmbed ? 'card' : 'embed';
      const key = `${course.id}:${tool.toolId}:${mode}:${mode === 'embed' ? attempt : failed}`;
      if (key !== mountedKey) {
        mountedKey = key;
        if (mode === 'embed') {
          if (failed) forceEmbed = false; // a retry gets one fresh attempt; a new failure shows the card again
          mountFrame(course, tool);
        } else {
          stop();
          replace(el, card(course, tool, mode === 'failed' ? failed : null));
          return;
        }
      }
      if (mode === 'embed') paint();
    }

    return {
      el,
      /** @param {{ course: any, tool: any, settings: any }} input */
      update(input) {
        if (last && last.settings.recordingsOpen !== input.settings.recordingsOpen) forceEmbed = false;
        last = input;
        if (launch.phase === 'failed' && forceEmbed) launch = { phase: 'loading' };
        refresh();
        requestAnimationFrame(sizeStage);
      },
      /** The tab was left: drop the frame (stops playback) so a return starts fresh. */
      detach() {
        if (!mountedKey && !el.firstChild) return;
        stop();
        mountedKey = '';
        launch = { phase: 'loading' };
        forceEmbed = false;
        el.replaceChildren();
      },
    };
  }

  /**
   * The Recordings tab's content for one render.
   * @param {any} ctx  the workspace's local state (holds the controller as ctx.recordings)
   */
  function render(ctx) {
    const { course, state } = ctx;
    const found = Gesso.tools.forCourse(course, { ensure: true });
    if (found.status === 'checking') {
      return h('div', { class: 'panel', 'aria-busy': 'true' }, h('div', { class: 'skel', style: { height: '320px' } }));
    }
    if (found.status !== 'available') {
      return h('div', { class: 'panel' }, ui.emptyState({
        icon: 'video', title: 'No recordings here',
        body: 'This course has no Panopto tab in Canvas. When your instructor adds one, it shows up here.',
        action: h('a', { class: 'btn btn--sm', href: Gesso.router.href(`/courses/${course.id}`) }, 'Course overview'),
      }));
    }
    ctx.recordings ||= create();
    ctx.recordings.update({ course, tool: found.tool, settings: state.settings });
    return ctx.recordings.el;
  }

  Gesso.views = Gesso.views || {};
  Gesso.views.courseRecordings = {
    render, create, watchLaunch, EMBED_CSS, TIMING,
    get frameSrc() { return frameSrc; },
    set frameSrc(fn) { frameSrc = fn; },
  };
})();
