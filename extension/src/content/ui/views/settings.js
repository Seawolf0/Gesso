// @ts-check
/**
 * #/settings (including the Canvas-pages dark mode section).
 * Stateless: every control writes settings right away; the store
 * re-renders right away (Gesso.settings notifies this tab itself), and
 * other tabs and the popup pick changes up too (storage events, plus pings).
 *
 * Two pages, with tabs at the top:
 *   General  #/settings
 *     Appearance      the theme showing, mode, density, and a link to Themes
 *     Dashboard       default view, "due soon" window
 *     Grades          GPA scale (the Grades page's dialog)
 *     Courses         courses hidden from Gesso
 *     Canvas pages    Gesso button on/off, dark mode
 *     Recordings      Panopto inside Gesso, or a card that opens it in a new tab
 *     Submitting      "Submit from Gesso": file uploads, text entry, website URLs
 *     Keyboard        shortcut list
 *     Data            clear cached data, reset settings
 *     About           version, tagline, the trademark disclaimer
 *   Themes   #/settings/themes
 *     the theme gallery, seasonal options, mode, accent, course colors,
 *     decorations, import, and the custom theme editor (ui/theme-editor.js)
 *
 * The General page has an "On this page" index. `#/settings?section=<name>`
 * scrolls to that section and focuses its first control; a section that
 * lives on the Themes page (appearance, custom, themes) opens that page
 * there, so older links keep working.
 */
(() => {
  const { h } = Gesso.dom;
  const { icon } = Gesso.icons;
  const ui = Gesso.ui;

  /** Shown in About and the README. Describing compatibility with Canvas is fine; the name isn't ours. */
  const DISCLAIMER = 'Gesso is an unofficial project and is not affiliated with or endorsed by Instructure. Canvas is a trademark of Instructure, Inc.';
  const version = (() => { try { return String(Gesso.browser.runtime.getManifest().version || ''); } catch { return ''; } })();

  const update = (/** @type {any} */ patch) => Gesso.settings.update(patch);

  function check(/** @type {string} */ fkey, /** @type {boolean} */ checked, /** @type {(on: boolean) => void} */ onChange, /** @type {boolean} */ disabled = false) {
    const input = /** @type {HTMLInputElement} */ (h('input', { type: 'checkbox', 'data-fkey': fkey, disabled }));
    input.checked = checked;
    input.addEventListener('change', () => onChange(input.checked));
    return input;
  }

  /** A row: label + hint on the left, control on the right. */
  const row = (/** @type {string} */ label, /** @type {string|null} */ hint, /** @type {any} */ control, /** @type {string} */ id = '') =>
    h('div', { class: 'set-line' },
      h('div', { class: 'set-line__text' },
        h(id ? 'label' : 'span', { class: 'set-line__label', for: id || undefined }, label),
        hint && h('span', { class: 'set-hint' }, hint)),
      h('div', { class: 'set-line__control' }, control));

  function nativeDarkPanel(/** @type {any} */ s) {
    const off = new Set(s.nativeDarkOff || []);
    const mode = s.nativeDark || 'match';
    const active = mode === 'on' || (mode === 'match' && s.theme !== 'light');
    const setType = (/** @type {string} */ type, /** @type {boolean} */ dark) => {
      const next = new Set(off);
      if (dark) next.delete(type); else next.add(type);
      update({ nativeDarkOff: [...next] });
    };
    return ui.panel({ title: 'Canvas pages', icon: 'moon', subtitle: 'Native Canvas pages: assignments, discussions, quizzes, the editor…', id: 'set-native' },
      row('Gesso button', 'The floating "Gesso" and moon buttons at the bottom-right of Canvas pages.',
        h('label', { class: 'switch' }, check('set-launcher', s.showLauncher !== false, (on) => update({ showLauncher: on })), h('span', { class: 'sr-only' }, 'Show the Gesso button on Canvas pages'))),
      h('div', { class: 'set-row' },
        ui.selectField({
          label: 'Dark mode', value: mode, fkey: 'set-native-dark',
          options: [['match', `Match the Gesso theme (now ${s.theme === 'light' ? 'light' : 'dark'})`], ['on', 'Always dark'], ['off', 'Off']],
          onChange: (v) => update({ nativeDark: /** @type {any} */ (v) }),
        })),
      h('fieldset', { class: 'set-group', disabled: !active },
        h('legend', { class: 'set-legend' }, 'Pages'),
        h('div', { class: 'set-grid' }, Gesso.nativeDark.PAGE_TYPES.map(([type, label]) =>
          h('label', { class: 'set-check' }, check(`set-type:${type}`, !off.has(type), (on) => setType(type, on)), h('span', null, label))))),
      h('fieldset', { class: 'set-group', disabled: !active },
        h('legend', { class: 'set-legend' }, 'Content'),
        h('label', { class: 'set-check' }, check('set-editor', s.darkEditor !== false, (on) => update({ darkEditor: on })),
          h('span', null, 'Dark text editor', h('span', { class: 'set-hint' }, 'Off keeps the editor light, so it looks like the published page.'))),
        h('label', { class: 'set-check' }, check('set-pdfs', !!s.darkPdfs, (on) => update({ darkPdfs: on })),
          h('span', null, 'Dark PDFs and document previews', h('span', { class: 'set-hint' }, 'Inverts the whole preview, including any photos in it. Photos and videos on pages always keep their real colors.')))),
      h('p', { class: 'faint set-note' }, 'The moon button on each Canvas page turns dark mode on or off for that kind of page. Changes apply to open tabs right away.'));
  }

  /**
   * Recordings: two visible choices (not a menu), so "a card instead
   * of the frame" can't be missed.
   */
  function recordingsPanel(/** @type {any} */ s) {
    const mode = s.recordingsOpen === 'tab' ? 'tab' : 'gesso';
    const choice = (/** @type {'gesso'|'tab'} */ value, /** @type {string} */ label, /** @type {string} */ hint) => {
      const input = /** @type {HTMLInputElement} */ (h('input', { type: 'radio', name: 'set-recordings-open', value, 'data-fkey': `set-recordings:${value}` }));
      input.checked = mode === value;
      input.addEventListener('change', () => { if (input.checked) update({ recordingsOpen: value }); });
      return h('label', { class: 'set-check' }, input, h('span', null, label, h('span', { class: 'set-hint' }, hint)));
    };
    return ui.panel({ title: 'Recordings', icon: 'video', id: 'set-recordings', subtitle: 'Panopto lecture recordings, in the Recordings tab of each course that has Panopto in Canvas.' },
      h('fieldset', { class: 'set-group set-group--last' },
        h('legend', { class: 'set-legend' }, 'Open recordings'),
        choice('gesso', 'Inside Gesso', 'Panopto plays right in the Recordings tab, the way Canvas shows it.'),
        choice('tab', 'In a new tab (show a card)', 'The Recordings tab shows a card with "Open Panopto in a new tab" instead of Panopto itself. Pick this if Panopto ever stays blank or asks you to sign in inside Gesso.')));
  }

  /** The General page's sections, in page order, for the index and `?section=`. */
  const SECTIONS = /** @type {[string, string][]} */ ([
    ['look', 'Appearance'], ['dashboard', 'Dashboard'], ['grades', 'Grades'], ['courses', 'Courses'],
    ['native', 'Canvas pages'], ['recordings', 'Recordings'], ['submit', 'Submitting'],
    ['keys', 'Keyboard'], ['data', 'Data'], ['about', 'About'],
  ]);
  /** `?section=` names that live on the Themes page. */
  const THEME_SECTIONS = new Set(['appearance', 'themes', 'theme', 'custom']);

  /** Which page: the route's tab, or Themes for a theme section linked from anywhere. */
  function pageOf(/** @type {any} */ route) {
    if (route.params.tab === 'themes') return 'themes';
    return THEME_SECTIONS.has(route.query.get('section') || '') ? 'themes' : 'general';
  }

  function pageTabs(/** @type {'general'|'themes'} */ page) {
    return h('div', { class: 'set-tabs' }, ui.navTabs([
      { href: Gesso.router.href('/settings'), label: 'General', current: page === 'general' },
      { href: Gesso.router.href('/settings/themes'), label: 'Themes', current: page === 'themes' },
    ], 'Settings pages'));
  }

  function sectionIndex() {
    return h('nav', { class: 'set-index', 'aria-label': 'Settings sections' },
      h('span', { class: 'set-index__label' }, 'On this page'),
      SECTIONS.map(([id, label]) => h('a', { class: 'set-index__link', href: Gesso.router.href(`/settings?section=${id}`), 'data-fkey': `set-index:${id}` }, label)),
      h('a', { class: 'set-index__link set-index__link--out', href: Gesso.router.href('/settings/themes'), 'data-fkey': 'set-index:themes' }, 'Themes', icon('chevronRight', { size: 12 })));
  }

  /** The `?section=` already scrolled to; cleared on every navigation so a repeat visit scrolls again. */
  let revealed = '';
  window.addEventListener('hashchange', () => { revealed = ''; });

  /** Scroll to `?section=` and focus its first control, once per navigation (not on data refreshes). */
  function revealSection(/** @type {HTMLElement} */ page) {
    const section = Gesso.router.parse().query.get('section');
    if (!section || revealed === section) return;
    revealed = section;
    // Older names for the Themes page's panels.
    const id = section === 'themes' || section === 'theme' ? 'appearance' : section;
    // After the app has put the page in place (a timer, not rAF: rAF waits while a tab is hidden).
    setTimeout(() => {
      const panel = /** @type {HTMLElement|null} */ (page.querySelector(`#set-${CSS.escape(id)}`));
      if (!panel) return;
      const reduce = matchMedia('(prefers-reduced-motion: reduce)').matches;
      panel.scrollIntoView({ block: 'start', behavior: reduce ? 'auto' : 'smooth' });
      const control = /** @type {HTMLElement|null} */ (panel.querySelector('input:checked, input, select, button, a[href]'));
      control?.focus({ preventScroll: true });
    }, 0);
  }

  async function clearCache() {
    await Gesso.cache.clear();
    Gesso.overlays.toast('Cached data cleared. Reloading from Canvas…', { tone: 'info' });
    await Gesso.sync.refresh({ force: true });
    const err = Gesso.store.get().sync.error;
    Gesso.overlays.toast(err ? `Reload from Canvas failed: ${err.message}` : 'Reloaded everything from Canvas', { tone: err ? 'danger' : 'ok' });
  }

  function confirmReset() {
    const dlg = Gesso.overlays.dialog({
      title: 'Reset settings?', class: 'dialog--narrow',
      body: h('div', { class: 'form' },
        h('p', null, 'Theme (back to Gesso, dark), accent, course colors, density, default view, the due-soon window, the GPA scale, the Gesso button, Canvas-page dark mode, where recordings open and the Submit from Gesso switches (off) go back to their defaults.'),
        h('p', { class: 'muted' }, 'Kept: your custom theme (pick it again in Settings → Themes), hidden courses, GPA credits and exclusions, and everything saved in Canvas (nicknames, colors, to-dos, done and snoozed items).'),
        h('div', { class: 'form__actions' },
          h('span', { style: { flex: '1' } }),
          h('button', { class: 'btn', type: 'button', onClick: () => dlg.close() }, 'Cancel'),
          h('button', { class: 'btn btn--primary', type: 'button', onClick: async () => { await Gesso.settings.reset(); dlg.close(); Gesso.overlays.toast('Settings reset', { tone: 'ok' }); } }, 'Reset'))),
    });
  }

  /** Settings → Submitting: one switch per type, all off by default. */
  function submitPanel(/** @type {any} */ s) {
    const type = (/** @type {string} */ key, /** @type {string} */ fkey, /** @type {string} */ label, /** @type {string} */ hint) =>
      h('label', { class: 'set-check' }, check(fkey, !!s[key], (on) => update({ [key]: on })), h('span', null, label, h('span', { class: 'set-hint' }, hint)));
    return ui.panel({ title: 'Submitting', icon: 'upload', id: 'set-submit',
      subtitle: 'Submit assignments from Gesso, in a Submit section on the assignment page. Off by default; "Submit in Canvas" always works.' },
      h('fieldset', { class: 'set-group set-group--last' },
        h('legend', { class: 'set-legend' }, 'Submit from Gesso'),
        type('submitFiles', 'set-submit-files', 'File uploads', 'Files go through Canvas’s own upload, with progress, and a clear error if a step stalls.'),
        type('submitText', 'set-submit-text', 'Text entry', 'Plain text; blank lines become paragraphs. Formatting, images and links in the text stay a Canvas job.'),
        type('submitUrl', 'set-submit-url', 'Website URLs', 'A link to your work, such as a shared document.')),
      h('p', { class: 'faint set-note' }, 'You always confirm before anything is sent, and Gesso only says "Submitted" once Canvas shows the new attempt with exactly what you sent.'));
  }

  /** Settings → Themes (`#/settings/themes`). */
  function themesPage(/** @type {any} */ state) {
    const page = h('div', { class: 'settings-page fade-in' },
      pageTabs('themes'),
      Gesso.themeEditor.appearancePanel(state),
      Gesso.themeEditor.customPanel(state));
    revealSection(page);
    return page;
  }

  function render(/** @type {any} */ state) {
    if (pageOf(Gesso.router.parse()) === 'themes') return themesPage(state);
    const s = state.settings;
    const courses = Gesso.derive.sortedCourses(state.data);
    const hidden = courses.filter((/** @type {any} */ c) => (s.hiddenCourses || []).includes(c.id));
    const gpaCustom = !!s.gpaScale;
    const isMac = /Mac/.test(navigator.platform || navigator.userAgent);

    const page = h('div', { class: 'settings-page fade-in' },
      pageTabs('general'),
      sectionIndex(),
      Gesso.themeEditor.summaryPanel(state),

      ui.panel({ title: 'Dashboard', icon: 'home', id: 'set-dashboard' },
        row('Open to', 'What Canvas shows when you open it from the toolbar or the bare address. The Dashboard link always goes to the dashboard.',
          ui.selectField({
            label: 'Default view', value: s.defaultView || 'dashboard', fkey: 'set-default-view',
            options: [['dashboard', 'Dashboard'], ['assignments', 'Assignments'], ['calendar', 'Calendar'], ['grades', 'Grades']],
            onChange: (v) => update({ defaultView: v }),
          })),
        row('"Due soon" window', 'How far ahead the Due soon panel, the stats and course cards look.',
          ui.selectField({
            label: 'Due soon', value: String(s.dueSoonDays), fkey: 'set-due-soon',
            options: [3, 5, 7, 10, 14, 21].map((n) => /** @type {[string, string]} */ ([String(n), `${n} days`])),
            onChange: (v) => update({ dueSoonDays: Number(v) }),
          }))),

      ui.panel({ title: 'Grades', icon: 'chart', id: 'set-grades' },
        row('GPA scale', gpaCustom ? 'Custom scale.' : 'Default 4.0 scale with +/−.',
          h('button', { class: 'btn', type: 'button', 'data-fkey': 'set-gpa', onClick: () => Gesso.views.grades.editScale(s) }, icon('pencil', { size: 14 }), 'Edit scale')),
        row('Credits and courses in the GPA', null, h('a', { class: 'btn btn--ghost', href: Gesso.router.href('/grades') }, 'On the Grades page', icon('chevronRight', { size: 13 })))),

      ui.panel({ title: 'Courses', icon: 'book', id: 'set-courses', subtitle: 'Hide a course with Edit… on the Courses page, or Settings in its workspace. Only affects Gesso.' },
        hidden.length
          ? h('ul', { class: 'set-list' }, hidden.map((/** @type {any} */ c) => h('li', { class: 'set-list__row' },
            h('span', { class: 'dot', style: { '--c': c.color }, 'aria-hidden': 'true' }),
            h('span', { class: 'truncate' }, c.code ? `${c.code} — ${Gesso.derive.courseTitle(c)}` : Gesso.derive.courseTitle(c)),
            h('button', { class: 'btn btn--sm', type: 'button', 'data-fkey': `set-unhide:${c.id}`, onClick: () => Gesso.courseSettings.setHidden(c.id, false) }, icon('eye', { size: 14 }), 'Show'))))
          : h('p', { class: 'faint' }, 'No hidden courses.')),

      nativeDarkPanel(s),

      recordingsPanel(s),

      submitPanel(s),

      ui.panel({ title: 'Keyboard', icon: 'grid', id: 'set-keys' },
        row('Shortcuts', `${isMac ? '⌘K' : 'Ctrl+K'} opens the command palette; g then d, a, c, g, o or s goes to a page.`,
          h('button', { class: 'btn', type: 'button', 'data-fkey': 'set-shortcuts', onClick: () => Gesso.shortcuts.showHelp() }, 'Show all (?)'))),

      ui.panel({ title: 'Data', icon: 'refresh', id: 'set-data', subtitle: 'Everything is stored on this Mac in Safari’s extension storage. Nothing is sent anywhere but Canvas.' },
        row('Cached Canvas data', state.meta?.syncedAt?.all ? `Last synced ${Gesso.time.relative(new Date(state.meta.syncedAt.all))}.` : 'Not synced yet.',
          h('button', { class: 'btn', type: 'button', 'data-fkey': 'set-clear', disabled: !!state.sync.running, onClick: clearCache }, 'Clear and reload')),
        row('Settings', 'Back to the defaults. Your data in Canvas isn’t touched.',
          h('button', { class: 'btn', type: 'button', 'data-fkey': 'set-reset', onClick: confirmReset }, 'Reset settings…'))),

      ui.panel({ title: 'About', icon: 'page', id: 'set-about' },
        h('p', null, h('strong', null, 'Gesso'), version ? ` ${version}` : '', ' · An unofficial dashboard for Canvas.'),
        h('p', { class: 'muted' }, DISCLAIMER)),
    );
    revealSection(page);
    return page;
  }

  Gesso.views = Gesso.views || {};
  Gesso.views.settings = { render };
})();
