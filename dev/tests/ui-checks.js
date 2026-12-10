// Interaction checks against Gesso running in the preview: command palette,
// shortcuts, the ? overlay, settings controls, the popup summary.
// Loaded by dev/preview/index.html?uicheck=1 after the app starts; results in
// window.__uiChecks. Run by dev/tools/test.sh.
(async () => {
  const results = [];
  const host = document.getElementById('host');
  const shadow = host.shadowRoot;
  const $ = (sel) => shadow.querySelector(sel);
  const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
  async function waitFor(fn, ms = 3000, what = 'condition') {
    const end = Date.now() + ms;
    for (;;) {
      const v = fn();
      if (v) return v;
      if (Date.now() > end) throw new Error(`timed out waiting for ${what}`);
      await sleep(30);
    }
  }
  const check = async (name, fn) => {
    try { await fn(); results.push({ name, ok: true }); }
    catch (err) { results.push({ name, ok: false, error: String(err && err.message || err) }); }
    // Leave every check with no dialog open.
    shadow.querySelectorAll('dialog[open]').forEach((d) => d.close());
    await sleep(30);
  };
  const ok = (v, msg) => { if (!v) throw new Error(msg || 'expected truthy'); };
  const eq = (a, b, msg = '') => { if (JSON.stringify(a) !== JSON.stringify(b)) throw new Error(`${msg} expected ${JSON.stringify(b)}, got ${JSON.stringify(a)}`); };
  /** Key press from inside the shadow root (retargeted like a real one). */
  const press = (key, opts = {}, target = $('main')) => target.dispatchEvent(new KeyboardEvent('keydown', { key, bubbles: true, composed: true, cancelable: true, ...opts }));
  const go = async (path) => { location.hash = path; await sleep(150); };

  await waitFor(() => window.__ready && window.__ready(), 8000, 'app ready');

  await check('⌘K opens the palette with focus in the combobox', async () => {
    press('k', { metaKey: true });
    const dlg = await waitFor(() => $('dialog.palette[open]'), 1000, 'palette');
    const input = dlg.querySelector('input[role="combobox"]');
    ok(shadow.activeElement === input, 'focus in input');
    ok(input.getAttribute('aria-controls') === 'palette-list' && input.getAttribute('aria-activedescendant') === 'pal-opt-0', 'combobox wiring');
    ok(dlg.querySelectorAll('[role="option"]').length > 5, 'default results');
    press('k', { metaKey: true }, input);
    await waitFor(() => !$('dialog.palette'), 1000, 'palette closed by ⌘K');
  });

  await check('palette: type, arrow, Enter navigates to the assignment', async () => {
    await go('/');
    Gesso.palette.show();
    const input = await waitFor(() => $('dialog.palette[open] input'));
    input.value = 'lab 9';
    input.dispatchEvent(new Event('input'));
    const first = await waitFor(() => $('#pal-opt-0'));
    ok(/Lab 9: Recursion/.test(first.textContent), `first result: ${first.textContent}`);
    press('ArrowDown', {}, input);
    ok(input.getAttribute('aria-activedescendant') === 'pal-opt-1' || !$('#pal-opt-1'), 'arrow moves');
    press('ArrowUp', {}, input);
    ok(input.getAttribute('aria-activedescendant') === 'pal-opt-0', 'arrow back');
    press('Enter', {}, input);
    await waitFor(() => location.hash === '#/courses/101/assignments/2', 1500, `hash, got ${location.hash}`);
    ok(!$('dialog.palette'), 'closed after opening');
  });

  await check('palette: actions run (theme toggle), and focus returns to the opener', async () => {
    await go('/');
    const btn = $('[data-fkey="palette-open"]');
    btn.focus();
    btn.click();
    const input = await waitFor(() => $('dialog.palette[open] input'));
    input.value = 'light theme';
    input.dispatchEvent(new Event('input'));
    press('Enter', {}, input);
    await waitFor(() => host.getAttribute('data-theme') === 'light', 1500, 'light theme');
    ok(shadow.activeElement?.getAttribute('data-fkey') === 'palette-open', `focus back on the opener, got ${shadow.activeElement?.outerHTML?.slice(0, 80)}`);
    await Gesso.settings.update({ theme: 'dark' });
    await waitFor(() => host.getAttribute('data-theme') === 'dark');
  });

  await check('palette: no matches shows a message', async () => {
    Gesso.palette.show();
    const input = await waitFor(() => $('dialog.palette[open] input'));
    input.value = 'zzzzqqqq';
    input.dispatchEvent(new Event('input'));
    await waitFor(() => $('.palette__empty'), 1000, 'empty message');
    ok(!input.hasAttribute('aria-activedescendant'), 'no active option');
  });

  await check('g a / g c / g g / g d navigate', async () => {
    await go('/');
    for (const [k, hash] of [['a', '#/assignments'], ['c', '#/calendar'], ['g', '#/grades'], ['o', '#/courses'], ['s', '#/settings'], ['d', '#/']]) {
      press('g'); press(k);
      await waitFor(() => location.hash === hash, 1000, `g ${k} → ${hash} (at ${location.hash})`);
    }
  });

  await check("g a on the calendar goes to Assignments (doesn't switch the calendar to agenda)", async () => {
    await go('/calendar/week/2026-11-15');
    await waitFor(() => $('.cal'), 2000, 'calendar');
    press('g'); press('a');
    await waitFor(() => location.hash === '#/assignments', 1000, `hash ${location.hash}`);
    await go('/calendar/week/2026-11-15');
    await waitFor(() => $('.cal'));
    press('a');
    await waitFor(() => location.hash.startsWith('#/calendar/agenda'), 1000, 'plain a still switches to agenda');
  });

  await check('shortcuts stay quiet while typing', async () => {
    await go('/assignments');
    const input = await waitFor(() => $('input[type="search"]'), 2000, 'search field');
    input.focus();
    press('g', {}, input); press('d', {}, input);
    await sleep(100);
    ok(location.hash === '#/assignments', `moved to ${location.hash}`);
    press('?', { shiftKey: true }, input);
    await sleep(50);
    ok(!$('dialog[open]'), 'no help overlay while typing');
  });

  await check('? opens the shortcut list; ⌘K is ignored over another dialog', async () => {
    await go('/calendar/week/2026-11-15');
    press('?', { shiftKey: true });
    const dlg = await waitFor(() => $('dialog[open]'), 1000, 'help');
    ok(/Keyboard shortcuts/.test(dlg.textContent) && /g\s*a/.test(dlg.textContent.replace(/\s+/g, ' ')), 'content');
    ok(dlg.querySelector('.keys--here'), 'calendar section highlighted on the calendar');
    press('k', { metaKey: true }, dlg.querySelector('button'));
    await sleep(80);
    ok(!$('dialog.palette'), 'no palette stacked on the help dialog');
  });

  await check('settings: accent (Themes), density, default view, due-soon window (General) write settings', async () => {
    await go('/settings/themes');
    await waitFor(() => $('[data-fkey="set-accent:#e0876a"]'), 2000, 'Themes page');
    $('[data-fkey="set-accent:#e0876a"]').click();
    await waitFor(() => host.style.getPropertyValue('--accent') === '#e0876a', 1000, 'accent applied');
    await go('/settings');
    const compact = await waitFor(() => $('[data-fkey="set-density:compact"]'), 2000, 'General page');
    compact.click();
    await waitFor(() => host.getAttribute('data-density') === 'compact', 1000, 'density');
    const sel = $('[data-fkey="set-default-view"]');
    sel.value = 'calendar'; sel.dispatchEvent(new Event('change'));
    const due = $('[data-fkey="set-due-soon"]');
    due.value = '14'; due.dispatchEvent(new Event('change'));
    await waitFor(() => Gesso.store.get().settings.defaultView === 'calendar' && Gesso.store.get().settings.dueSoonDays === 14, 1000, 'stored');
    await Gesso.settings.reset();
    await waitFor(() => host.getAttribute('data-density') === 'comfortable' && Gesso.store.get().settings.dueSoonDays === 7, 1000, 'reset');
  });

  // ---- Theme switching must not depend on storage.onChanged reaching this tab ----
  // (1.2 bug: a card click saved the theme but nothing changed until a reload.)
  // These run with the mock's storage events switched off, so only the app's
  // own same-tab path can make them pass.
  const T = Gesso.themes;
  const applied = (id, mode) => {
    const t = T.resolve({ themeId: id }, mode);
    return host.getAttribute('data-theme-id') === id && host.style.getPropertyValue('--bg') === t.bg && host.getAttribute('data-theme') === t.scheme;
  };
  const selected = (id) => {
    const input = $(`[data-fkey="theme:${id}"]`);
    return !!input && input.checked && !!input.closest('.tcard--on') && !!$(`.tcard--on [data-fkey="theme:${id}"]`) && shadow.querySelectorAll('.tcard--on').length === 1;
  };
  const clickCard = (id) => $(`[data-fkey="theme:${id}"]`).closest('label').click();
  const withoutStorageEvents = async (fn) => {
    window.__mockStorageEvents = 'none';
    try { await fn(); } finally { window.__mockStorageEvents = undefined; await Gesso.settings.reset(); await Gesso.settings.update({ customTheme: null }); await sleep(100); }
  };

  await check('theme switch (no storage events): a card click applies the theme and selects the card at once', () => withoutStorageEvents(async () => {
    await go('/settings/themes');
    await waitFor(() => $('[data-fkey="theme:linen"]'), 2000, 'gallery');
    clickCard('linen');
    await waitFor(() => applied('linen', 'dark'), 1000, 'Linen colors applied without a reload');
    await waitFor(() => selected('linen'), 1000, 'Linen card selected (ring, check, checked radio)');
    clickCard('christmas');
    await waitFor(() => applied('christmas', 'dark') && selected('christmas'), 1000, 'then Christmas');
    ok(!host.style.getPropertyValue('--bg').startsWith(T.resolve({ themeId: 'linen' }, 'dark').bg), 'old colors gone');
  }));

  await check('theme switch (no storage events): with "Change with the seasons" on, a card click turns it off and applies', () => withoutStorageEvents(async () => {
    await go('/settings/themes');
    await waitFor(() => $('[data-fkey="set-seasonal"]'), 2000, 'switch');
    $('[data-fkey="set-seasonal"]').click();
    const today = T.scheduledFor(new Date());
    await waitFor(() => applied(today, 'dark') && selected(today), 1000, 'seasonal theme applied and selected');
    clickCard('paper');
    await waitFor(() => applied('paper', 'dark') && selected('paper'), 1000, 'Paper applied and selected');
    ok(Gesso.store.get().settings.seasonal === false && !$('.seasonal-status'), 'seasonal mode off');
  }));

  await check('theme switch (no storage events): mode, accent and the custom editor apply at once', () => withoutStorageEvents(async () => {
    await go('/settings/themes');
    await waitFor(() => $('[data-fkey="theme:harbor"]'), 2000, 'gallery');
    clickCard('harbor');
    await waitFor(() => applied('harbor', 'dark'), 1000, 'Harbor');
    $('[data-fkey="set-theme:light"]').click();
    await waitFor(() => applied('harbor', 'light') && selected('harbor'), 1000, 'light mode applied');
    $('[data-fkey="set-accent:#e0876a"]').click();
    await waitFor(() => host.style.getPropertyValue('--accent') === '#e0876a' && $('[data-fkey="set-accent:#e0876a"]').getAttribute('aria-checked') === 'true', 1000, 'accent applied and checked');
    $('[data-fkey="theme:custom"]').closest('label').click();
    await waitFor(() => $('#set-custom') && host.getAttribute('data-theme-id') === 'custom' && selected('custom'), 1000, 'custom theme applied, editor open');
    const well = $('[data-fkey="ced:accent"]');
    well.value = '#2a9d8f'; well.dispatchEvent(new Event('change'));
    await waitFor(() => host.style.getPropertyValue('--accent') === '#2a9d8f' && $('[data-fkey="ced:accent"]')?.value === '#2a9d8f', 1000, 'custom accent applied and shown');
  }));

  await check('theme switch: another tab’s change applies here (storage event, or the cross-tab ping alone)', async () => {
    ok(location.protocol.startsWith('http'), 'run over http (test.sh serves it): BroadcastChannel needs a real origin');
    await go('/settings/themes');
    await waitFor(() => $('[data-fkey="theme:dusk"]'), 2000, 'gallery');
    // 1. Another tab writes; this tab hears it through storage.onChanged.
    const cur = (await browser.storage.local.get('settings')).settings || {};
    await browser.storage.local.set({ settings: { ...Gesso.settings.DEFAULTS, ...cur, themeId: 'dusk' } });
    await waitFor(() => applied('dusk', 'dark') && selected('dusk'), 1000, 'Dusk from the storage event');
    // 2. The storage event never arrives: the cross-tab ping makes this tab re-read.
    window.__mockStorageEvents = 'none';
    try {
      await browser.storage.local.set({ settings: { ...Gesso.settings.DEFAULTS, ...cur, themeId: 'graphite' } });
      const other = new BroadcastChannel('gesso-settings');
      other.postMessage({ t: 'settings' });
      other.close();
      await waitFor(() => applied('graphite', 'dark') && selected('graphite'), 1500, 'Graphite from the ping');
    } finally { window.__mockStorageEvents = undefined; }
    await Gesso.settings.reset();
  });

  await check('settings: theme gallery switches themes; the custom editor previews live and saves on change', async () => {
    await go('/settings/themes');
    const card = await waitFor(() => $('[data-fkey="theme:harbor"]'), 2000, 'gallery');
    ok(shadow.querySelectorAll('.tgallery [role="radiogroup"][aria-labelledby]').length === 3, 'a labelled radio group per section');
    card.click();
    const harbor = Gesso.themes.resolve({ themeId: 'harbor' }, 'dark');
    await waitFor(() => host.style.getPropertyValue('--bg') === harbor.bg && host.getAttribute('data-theme-id') === 'harbor', 1000, 'harbor applied');
    ok($('.tcard--on [data-fkey="theme:harbor"]'), 'selected state');
    ok(Gesso.themes.readPaintRecord(localStorage.getItem('gesso.paint'))?.bg === harbor.bg, 'paint mirror written');
    // Course colors from the theme palette, then back.
    $('[data-fkey="set-course-colors:theme"]').click();
    await waitFor(() => $('.pstrip'), 1000, 'palette strip');
    $('[data-fkey="set-course-colors:canvas"]').click();
    // Create a custom theme from the current one.
    $('[data-fkey="theme:custom"]').click();
    await waitFor(() => $('#set-custom'), 1500, 'custom editor');
    eq(Gesso.store.get().settings.customTheme.base, 'harbor');
    // Live preview: moving the accent changes the page but writes nothing.
    const well = $('[data-fkey="ced:accent"]');
    well.value = '#e0876a'; well.dispatchEvent(new Event('input'));
    ok(host.style.getPropertyValue('--accent') === '#e0876a', 'previewed');
    ok(Gesso.store.get().settings.customTheme.accent === '', 'not saved yet');
    well.dispatchEvent(new Event('change'));
    await waitFor(() => Gesso.store.get().settings.customTheme.accent === '#e0876a', 1000, 'saved on change');
    // A hand-picked low-contrast text color is reported.
    const text = $('[data-fkey="ced:text"]');
    text.value = '#3a3a3a'; text.dispatchEvent(new Event('change'));
    await waitFor(() => $('.ced-check--warn'), 1000, 'contrast warning');
    ok(/Text on/.test($('.ced-check--warn').textContent), 'names the pair');
    $('[data-fkey="ced-auto:text"]').click();
    await waitFor(() => $('.ced-check--ok'), 1000, 'back to readable');
    // Export produces a valid theme file.
    $('[data-fkey="ced-export"]').click();
    await waitFor(() => Gesso.diagnostics?.lastThemeExport, 1000, 'export');
    ok(Gesso.themes.parseFile(Gesso.diagnostics.lastThemeExport.text).ok, 'exported file parses');
    await Gesso.settings.reset();
    await waitFor(() => host.getAttribute('data-theme-id') === 'gesso', 1000, 'reset to Gesso');
  });

  await check('settings: change with the seasons, decorations, and an explicit pick turning it off', async () => {
    await go('/settings/themes');
    await Gesso.settings.update({ themeId: 'harbor' });
    const sw = await waitFor(() => $('[data-fkey="set-seasonal"]'), 2000, 'seasonal switch');
    sw.click();
    const today = Gesso.themes.scheduledFor(new Date());
    await waitFor(() => host.getAttribute('data-theme-id') === today, 1000, 'scheduled theme applied');
    await waitFor(() => $('.seasonal-status'), 1000, 'status line');
    ok($('.seasonal-status').textContent.includes(Gesso.themes.byId(today).name) && /Harbor/.test($('.seasonal-status').textContent), 'names the showing and the chosen theme');
    ok($(`.tcard--on [data-fkey="theme:${today}"]`) && /Showing now/.test($('.tcard--on').textContent), 'showing-now card');
    const motif = await waitFor(() => $('.sidebar .sidebar-motif'), 1000, 'sidebar motif');
    eq(motif.getAttribute('data-motif'), Gesso.themes.byId(today).motif);
    $('[data-fkey="set-decorations"]').click();
    await waitFor(() => !$('.sidebar .sidebar-motif') && !$('.tp__motif'), 1000, 'decorations off');
    $('[data-fkey="set-decorations"]').click();
    await waitFor(() => $('.sidebar .sidebar-motif'), 1000, 'decorations back');
    // Picking a theme turns the schedule off.
    $('[data-fkey="theme:paper"]').click();
    await waitFor(() => Gesso.store.get().settings.seasonal === false && host.getAttribute('data-theme-id') === 'paper', 1000, 'explicit pick wins');
    await waitFor(() => !$('.sidebar .sidebar-motif'), 1000, 'everyday theme: no motif');
    await Gesso.settings.reset();
  });

  await check('settings: launcher toggle and GPA scale dialog', async () => {
    await go('/settings');
    const cb = await waitFor(() => $('[data-fkey="set-launcher"]'));
    cb.click();
    await waitFor(() => Gesso.store.get().settings.showLauncher === false, 1000, 'launcher off');
    $('[data-fkey="set-launcher"]').click();
    await waitFor(() => Gesso.store.get().settings.showLauncher === true, 1000, 'launcher on');
    $('[data-fkey="set-gpa"]').click();
    const dlg = await waitFor(() => $('dialog[open]'), 1000, 'GPA dialog');
    ok(/GPA scale/.test(dlg.textContent), 'GPA dialog title');
  });

  await check('popup summary is written for the toolbar', async () => {
    let s = null;
    for (let i = 0; i < 60 && !s; i++) { s = (await browser.storage.local.get('popup.summary'))['popup.summary']; if (!s) await sleep(50); }
    ok(s && Array.isArray(s.items) && s.items.length > 0, 'items');
    ok(s.items.every((i) => /^https:\/\/umd\.instructure\.com\//.test(i.url)), 'absolute URLs');
  });

  // ---- Submitting from Gesso: inline section + confirmation ----
  const SUBX = () => $('#submit-section');
  const typeIn = (el, v) => { el.value = v; el.dispatchEvent(new Event('input', { bubbles: true })); };
  const addFiles = (files) => { const picker = $('#subx-file'); const dt = new DataTransfer(); files.forEach((f) => dt.items.add(f)); picker.files = dt.files; picker.dispatchEvent(new Event('change')); };
  const openConfirm = async () => { $('[data-fkey="subx-submit"]').click(); return waitFor(() => $('dialog.dialog--confirm[open]'), 1500, 'confirmation'); };
  /** Click the confirmation's Submit as a person would: after the brief guard against carried-over double clicks. */
  const confirmGo = async (dlg) => { await sleep(400); dlg.querySelector('[data-fkey="subx-confirm-go"]').click(); };
  const allOn = () => Gesso.settings.update({ submitFiles: true, submitText: true, submitUrl: true });
  const allOff = () => Gesso.settings.update({ submitFiles: false, submitText: false, submitUrl: false });

  await check('submitting: off by default, three switches in Submitting, no experimental wording anywhere', async () => {
    await allOff();
    await go('/courses/103/assignments/21');
    await waitFor(() => $('[data-fkey="detail-primary"]') && $('.adetail__grid'), 4000, 'detail');
    await sleep(300);
    ok(!SUBX(), 'no Submit section while everything is off');
    ok($('[data-fkey="detail-primary"]').tagName === 'A' && /Submit in Canvas/.test($('[data-fkey="detail-primary"]').textContent), 'header links to Canvas');
    await go('/settings');
    const panel = await waitFor(() => $('#set-submit'), 2000, 'Submitting');
    const boxes = ['set-submit-files', 'set-submit-text', 'set-submit-url'].map((k) => panel.querySelector(`[data-fkey="${k}"]`));
    ok(boxes.every((b) => b && !b.checked), 'three switches, all off');
    eq(panel.querySelector('legend').textContent, 'Submit from Gesso');
    ok(/File uploads/.test(panel.textContent) && /Text entry/.test(panel.textContent) && /Website URLs/.test(panel.textContent), 'labels');
    ok(!$('#set-experimental') && !/experimental|not yet verified|unverified/i.test($('main').textContent), 'no Experimental section or wording');
    // Only text on: the text/URL assignment offers Text only.
    boxes[1].click();
    await waitFor(() => Gesso.store.get().settings.submitText === true, 1000, 'text on');
    await go('/courses/103/assignments/21');
    const sec = await waitFor(() => SUBX(), 4000, 'Submit section');
    ok($('.subx-seg').hidden && !$('#subx-text').closest('.subx-field').hidden && $('#subx-url').closest('.subx-field').hidden, 'one type: no segmented control, the text area');
    ok(!/experimental/i.test(sec.textContent), 'no experimental label');
    await allOff();
  });

  await check('submitting: inline section — types, inputs survive switching, Submit disabled until valid, URL validation', async () => {
    await allOn();
    await go('/courses/103/assignments/21');
    const sec = await waitFor(() => SUBX(), 4000, 'Submit section');
    ok($('.adetail__grid > .stack').contains(sec), 'in the main column, under the instructions');
    eq([...sec.querySelectorAll('.subx-seg .seg__opt')].map((x) => x.textContent), ['Text', 'Website URL'], 'only the allowed types');
    ok(/Attempt 1 of 2/.test($('.subx-facts').textContent), `attempt count: ${$('.subx-facts').textContent}`);
    const btn = $('[data-fkey="subx-submit"]');
    ok(btn.disabled && /Write something/.test($('#subx-why').textContent), 'disabled with the reason');
    typeIn($('#subx-text'), 'Draft text');
    ok(!btn.disabled && /Submit attempt 1/.test(btn.textContent), 'enabled once valid');
    sec.querySelector('input[value="online_url"]').click();
    await waitFor(() => !$('#subx-url').closest('.subx-field').hidden, 1000, 'URL field');
    ok($('[data-fkey="subx-submit"]').disabled, 'URL empty: disabled');
    typeIn($('#subx-url'), 'not a url');
    $('#subx-url').dispatchEvent(new Event('blur'));
    await waitFor(() => /full web address/.test($('#subx-why').textContent) && $('#subx-url').hasAttribute('aria-invalid') && /isn’t a full web address/.test($('#subx-url-error').textContent), 1000, 'invalid URL flagged');
    typeIn($('#subx-url'), 'docs.example.com/essay');
    ok(!$('[data-fkey="subx-submit"]').disabled && !$('#subx-url').hasAttribute('aria-invalid'), 'valid URL accepted');
    sec.querySelector('input[value="online_text_entry"]').click();
    await waitFor(() => $('#subx-text').value === 'Draft text', 1000, 'text kept after switching types');
    sec.querySelector('input[value="online_url"]').click();
    await waitFor(() => $('#subx-url').value === 'docs.example.com/essay', 1000, 'URL kept too');
    // A store refresh rebuilds the detail view; the draft, focus and caret stay.
    const url = $('#subx-url');
    url.focus();
    url.setSelectionRange(4, 4);
    Gesso.resources.invalidate('assignment:103:21');
    await sleep(400);
    ok($('#subx-url').value === 'docs.example.com/essay', 'survives a re-render');
    ok(shadow.activeElement === url && url.selectionStart === 4, `focus and caret kept across the re-render (focus on ${shadow.activeElement?.id || shadow.activeElement?.tagName})`);
    // The header's Submit jumps to the section.
    $('[data-fkey="detail-primary"]').click();
    await waitFor(() => shadow.activeElement?.getAttribute('data-fkey') === 'subx-type:online_url', 1500, 'focus moved into the section');
  });

  await check('submitting: the confirmation summarizes, starts on Cancel, Enter never confirms, Cancel/Escape send nothing', async () => {
    await go('/courses/103/assignments/21');
    await waitFor(() => SUBX(), 4000, 'section');
    SUBX().querySelector('input[value="online_text_entry"]').click();
    typeIn($('#subx-text'), 'First line of my analysis.\nSecond line.\nThird line.\nFourth line.');
    const writes = window.__mockWrites.length;
    let dlg = await openConfirm();
    const text = dlg.textContent;
    const aName = Gesso.store.get().data.coursework['103'].assignments.find((x) => x.id === '21').name;
    ok(/Submit to Canvas\?/.test(text) && text.includes(aName), `title and assignment (${aName})`);
    ok(/Text entry/.test(text) && /First line of my analysis\./.test(text) && /First 3 of 4 lines/.test(text) && /Attempt/.test(text) && /1 of 2/.test(text), `summary: ${text}`);
    ok(dlg.getAttribute('aria-describedby') === 'subx-confirm-sum', 'the summary describes the dialog');
    eq(shadow.activeElement?.getAttribute('data-fkey'), 'subx-confirm-cancel', 'initial focus on Cancel, not Submit');
    const go2 = dlg.querySelector('[data-fkey="subx-confirm-go"]');
    await sleep(400);
    go2.focus();
    go2.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true, composed: true, cancelable: true }));
    await sleep(200);
    ok(dlg.open && window.__mockWrites.length === writes, 'Enter on Submit did nothing');
    dlg.querySelector('[data-fkey="subx-confirm-cancel"]').click();
    await waitFor(() => !$('dialog.dialog--confirm'), 1000, 'closed by Cancel');
    eq(window.__mockWrites.length, writes, 'Cancel sent nothing');
    ok($('#subx-text').value.startsWith('First line'), 'input unchanged');
    dlg = await openConfirm();
    dlg.dispatchEvent(new Event('cancel', { cancelable: true })); // what Escape does
    dlg.close();
    await waitFor(() => !$('dialog.dialog--confirm'), 1000, 'closed by Escape');
    eq(window.__mockWrites.length, writes, 'Escape sent nothing');
    ok(!$('.subx-run') && !$('.subx-result'), 'no progress or result');
  });

  await check('submitting: text — inline progress, "Submitted. Canvas recorded it.", details refresh in place, inputs cleared', async () => {
    delete window.__mockSubs?.['103:21'];
    Gesso.resources.invalidate('assignment:103:21');
    await go('/courses/103/assignments/21');
    await waitFor(() => SUBX() && /Attempt 1 of 2/.test($('.subx-facts')?.textContent || ''), 4000, 'fresh section');
    SUBX().querySelector('input[value="online_text_entry"]').click();
    typeIn($('#subx-text'), 'UI check text');
    const dlg = await openConfirm();
    await confirmGo(dlg);
    await waitFor(() => $('.subx-run') || $('.subx-result'), 2000, 'inline progress');
    const done = await waitFor(() => $('.subx-result--ok'), 8000, 'success');
    ok(/Submitted\. Canvas recorded it\./.test(done.textContent) && /Attempt 1/.test(done.textContent), done.textContent);
    ok(window.__mockSubs['103:21']?.attempt === 1, 'mock recorded');
    eq($('#subx-text').value, '', 'text cleared');
    await waitFor(() => /Submitted/.test($('.mysub')?.textContent || '') && /View my text entry/.test($('.mysub')?.textContent || ''), 4000, 'My submission refreshed in place');
    await waitFor(() => /Attempt 2 of 2/.test($('.subx-facts')?.textContent || ''), 4000, 'next attempt counted');
    eq($('#subx-title').textContent, 'Resubmit');
  });

  await check('submitting: URL — a dropped submission says to check Canvas; Check again; no blind resubmit', async () => {
    await go('/courses/103/assignments/21');
    await waitFor(() => SUBX(), 4000, 'section');
    SUBX().querySelector('input[value="online_url"]').click();
    typeIn($('#subx-url'), 'example.com/doc');
    window.__mockSubmitBroken = true;
    try {
      await confirmGo(await openConfirm());
      const err = await waitFor(() => $('.subx-result--error'), 10000, 'unconfirmed');
      ok(/Couldn’t confirm/.test(err.textContent) && /Check in Canvas/.test(err.textContent), err.textContent);
      ok($('[data-fkey="subx-recheck"]') && !$('[data-fkey="subx-retry"]'), 'Check again, no retry');
      ok($('[data-fkey="subx-submit"]').disabled && /check whether Canvas recorded/i.test($('#subx-why').textContent), 'Submit blocked until checked');
    } finally { window.__mockSubmitBroken = false; }
    $('[data-fkey="subx-recheck"]').click();
    await waitFor(() => /still shows your previous submission/.test($('.subx-result')?.textContent || ''), 6000, 'recheck: not recorded');
    ok($('[data-fkey="subx-retry"]'), 'now it can be retried');
    await allOff();
  });

  await check('submitting: files — drop zone, wrong type refused, two files with per-file progress, confirmed, attempt history refreshed', async () => {
    await Gesso.settings.update({ submitFiles: true });
    await go('/courses/101/assignments/1');
    const sec = await waitFor(() => SUBX(), 4000, 'section');
    ok($('.subx-seg').hidden, 'files only');
    ok($('#subx-file').getAttribute('accept') === '.zip,.java' && /Allowed: \.zip, \.java/.test($('#subx-file-hint').textContent), 'allowed types');
    await waitFor(() => /free in your Canvas files/.test($('#subx-file-hint').textContent), 3000, 'size check uses the free space');
    addFiles([new File(['x'], 'notes.txt')]);
    await waitFor(() => /Not an allowed type/.test(sec.textContent), 1000, 'type flagged');
    ok($('[data-fkey="subx-submit"]').disabled, 'disabled with a bad file');
    ok(!/Waiting|Queued/.test($('.sub-files').textContent), 'no status words before submitting');
    $('button[aria-label="Remove notes.txt"]').click();
    // Drop onto the zone.
    const dt = new DataTransfer();
    dt.items.add(new File(['class Main {}'], 'Main.java'));
    dt.items.add(new File(['PK'], 'project.zip'));
    $('.subx-drop').dispatchEvent(new DragEvent('drop', { dataTransfer: dt, bubbles: true, cancelable: true }));
    await waitFor(() => $('.sub-files').children.length === 2 && !$('[data-fkey="subx-submit"]').disabled, 1000, 'two files dropped, valid');
    const dlg = await openConfirm();
    ok(/Main\.java/.test(dlg.textContent) && /project\.zip/.test(dlg.textContent) && /File upload/.test(dlg.textContent) && /bytes/.test(dlg.textContent), `confirm lists files and sizes: ${dlg.textContent}`);
    window.__mockUploadDelay = 400;
    const seen = new Set();
    const watch = setInterval(() => { if ($('.subx-run [role="progressbar"]')) seen.add('bar'); if (/Queued/.test($('.subx-run')?.textContent || '')) seen.add('queued'); if ($('[data-fkey="subx-cancel"]:not([disabled])')) seen.add('cancel'); }, 30);
    try {
      await confirmGo(dlg);
      await waitFor(() => $('.subx-result--ok'), 20000, 'confirmed');
    } finally { clearInterval(watch); window.__mockUploadDelay = 0; }
    ok(seen.has('bar') && seen.has('cancel'), `progress bars and a Cancel button while uploading: ${[...seen]}`);
    ok(/Main\.java, project\.zip/.test($('.subx-result--ok').textContent), 'lists the files');
    eq($('.sub-files')?.children.length || 0, 0, 'files cleared');
    await waitFor(() => /Main\.java/.test($('.mysub')?.textContent || ''), 4000, 'My submission shows the files');
  });

  await check('submitting: a stalled upload ends in an error naming the step, with Retry failed files and Submit in Canvas instead', async () => {
    const saved = { ...Gesso.steps.TIMING };
    Object.assign(Gesso.steps.TIMING, { stallMs: 400, minBytesPerSec: 1e9, retryDelayMs: 20 });
    try {
      await go('/courses/101/assignments/1');
      await waitFor(() => SUBX() && $('#subx-file'), 4000, 'section');
      addFiles([new File(['class A {}'], 'A.java'), new File(['class B {}'], 'B.java')]);
      window.__mockUploadNoProgress = 2; // A.java and its automatic retry
      await confirmGo(await openConfirm());
      const err = await waitFor(() => $('.subx-result--error'), 15000, 'error');
      ok(/Not submitted/.test(err.textContent) && /1 of 2 files didn’t upload/.test(err.textContent), err.textContent);
      ok(/A\.java: The upload of A\.java stalled/.test(err.textContent), 'names the file and what happened');
      ok(/Failed at step 2 of 3, sending the file/.test($('.sub-files').textContent), `the file row names the step: ${$('.sub-files').textContent}`);
      const retry = $('[data-fkey="subx-retry"]');
      ok(retry && retry.textContent === 'Retry failed files', 'Retry failed files');
      ok(/Submit in Canvas instead/.test($('[data-fkey="subx-result-canvas"]').textContent), 'Submit in Canvas instead');
      ok(err.getAttribute('role') === 'alert', 'announced');
      const before = window.__mockWrites.filter((w) => /self\/files$/.test(w.path)).length;
      retry.click();
      await waitFor(() => $('.subx-result--ok'), 15000, 'retry confirmed');
      eq(window.__mockWrites.filter((w) => /self\/files$/.test(w.path)).length - before, 1, 'only A.java re-sent');
      await waitFor(() => $('.attempts') && $('.attempts').children.length >= 2, 4000, 'Past attempts lists both attempts');
    } finally {
      Object.assign(Gesso.steps.TIMING, saved);
      window.__mockUploadNoProgress = undefined;
      await allOff();
    }
  });

  await check('#/debug → Simulate a display failure: a banner (no reload) while a Submit section holds input; a reload once it’s cleared', async () => {
    const reloads = [];
    const orig = Gesso.health.reload;
    Gesso.health.reload = (why) => reloads.push(why);
    // Reloads only ever happen in a visible tab; the offscreen runner may count as hidden.
    Object.defineProperty(document, 'visibilityState', { configurable: true, get: () => 'visible' });
    await Gesso.settings.update({ submitText: true });
    try {
      await go('/courses/103/assignments/21');
      const ta = await waitFor(() => $('#subx-text'), 4000, 'Submit section');
      ta.value = 'draft';
      ta.dispatchEvent(new Event('input', { bubbles: true }));
      await go('/debug');
      (await waitFor(() => $('[data-fkey="health-simulate"]'), 2000, 'button')).click();
      const banner = await waitFor(() => document.querySelector('[data-health-banner]'), 1000, 'banner');
      ok(/unsaved input in the Submit section/.test(banner.textContent), banner.textContent);
      eq(reloads.length, 0, 'no reload over the draft');
      banner.querySelector('button:last-child').click(); // Dismiss
      ok(!document.querySelector('[data-health-banner]'), 'dismissed');
      await go('/courses/103/assignments/21');
      const ta2 = await waitFor(() => $('#subx-text'), 4000, 'section again');
      eq(ta2.value, 'draft', 'the draft survived');
      ta2.value = '';
      ta2.dispatchEvent(new Event('input', { bubbles: true }));
      // Earlier checks left drafts too (e.g. the URL of the unconfirmed submission): they count, so clear them all.
      for (const [cid, aid] of [['103', '21'], ['101', '1']]) {
        const st = Gesso.submitSection.forAssignment(cid, aid).state();
        Object.assign(st, { text: '', url: '', comment: '', entries: [], phase: 'edit', result: null });
      }
      eq(Gesso.health.unsavedWork(), '', 'nothing unsaved anywhere now');
      await go('/debug');
      (await waitFor(() => $('[data-fkey="health-simulate"]'), 2000, 'button')).click();
      eq(reloads, ['simulated display failure (#/debug)'], 'nothing unsaved: the normal reload path');
    } finally {
      Gesso.health.reload = orig;
      Gesso.health._reset();
      delete document.visibilityState; // back to the real one
      await Gesso.settings.update({ submitText: false });
    }
  });

  await check('#/debug shows no tokens or verifiers', async () => {
    await go('/debug');
    const run = await waitFor(() => $('[data-fkey="up-run"]'), 2000, 'upload test button');
    run.click();
    await waitFor(() => /Passed: the upload/.test(shadow.textContent), 20000, 'upload test passed');
    const text = $('main').textContent;
    ok(!/token=eyJ|verifier=v\d|x-amz-signature":\s*"sig/.test(text) && !/eyJ[A-Za-z0-9_-]{8,}\./.test(text), 'secrets visible');
  });

  // ---- Recordings (Panopto) — framed stand-in: window.__mockToolPage (mock-env.js) ----
  const R = Gesso.views.courseRecordings;
  const tabLabels = () => [...shadow.querySelectorAll('.tabs__tab')].map((t) => t.textContent.replace(/\d+$/, ''));
  const recFrame = () => $('.rec__frame');
  const setScenario = (name) => { window.__recScenario = name; };

  await check('recordings: the tab shows only for courses with Panopto (label, host, unreadable list)', async () => {
    await go('/courses/101');
    await waitFor(() => tabLabels().includes('Recordings'), 3000, '101: Panopto by label and host');
    await go('/courses/102');
    await waitFor(() => tabLabels().includes('Recordings'), 3000, '102: renamed tab, found by the tool host');
    await go('/courses/103');
    await waitFor(() => Gesso.resources.entry('navtools:103')?.data, 3000, '103 tool list');
    await sleep(100);
    ok(!tabLabels().includes('Recordings'), '103: "Panopto Captioning" on another host is not recordings');
    await go('/courses/104');
    await waitFor(() => Gesso.resources.entry('navtools:104')?.data, 3000, '104 tool list');
    await sleep(100);
    ok(!tabLabels().includes('Recordings'), '104: Top Hat only');
    await go('/courses/105');
    await waitFor(() => tabLabels().includes('Recordings'), 3000, '105: tool list forbidden, label still says Panopto');
    await go('/courses/106');
    await sleep(150);
    ok(!tabLabels().includes('Recordings'), '106: no tool tabs');
    ok(!window.__mockToolRequests.includes('106'), 'a course with no tool tabs never fetches a tool list');
  });

  await check('recordings: overview links to it; a course without it shows an empty state', async () => {
    await go('/courses/101');
    const link = await waitFor(() => $('[data-fkey="ov-recordings"]'), 2000, 'overview link');
    eq(link.getAttribute('href'), '#/courses/101/recordings');
    await go('/courses/104');
    await sleep(100);
    ok(!$('[data-fkey="ov-recordings"]'), 'no link without Panopto');
    await go('/courses/104/recordings');
    await waitFor(() => /No recordings here/.test($('.workspace__panel')?.textContent || ''), 2000, 'empty state');
  });

  await check('recordings: Panopto loads in the frame, Canvas chrome hidden, real colors, frame survives refreshes', async () => {
    setScenario('ok');
    await go('/courses/101/recordings');
    const frame = await waitFor(() => recFrame(), 2000, 'frame');
    eq(window.__recFramePaths.at(-1), '/courses/101/external_tools/9001', 'frames Canvas\'s tool page for that course and tool');
    await waitFor(() => $('.rec__stage--shown'), 15000, 'shown');
    eq(Gesso.diagnostics.recordings.phase, 'ready');
    const doc = frame.contentDocument;
    ok(doc.getElementById('gesso-embed'), 'embed style injected');
    eq(getComputedStyle(doc.getElementById('header')).display, 'none', 'Canvas header hidden');
    eq(getComputedStyle(doc.getElementById('left-side')).display, 'none', 'course menu hidden');
    // Nothing between the page and Panopto filters it.
    for (let n = frame; n && n !== shadow; n = n.parentNode instanceof ShadowRoot ? null : n.parentNode) eq(getComputedStyle(n).filter, 'none', `filter on ${n.className}`);
    eq(getComputedStyle(host).filter, 'none', 'host');
    ok(frame.getAttribute('allow').includes('fullscreen') && frame.hasAttribute('allowfullscreen'), 'fullscreen delegated');
    ok(frame.title.includes('Panopto Recordings'), 'frame has a title');
    // A data refresh re-renders the workspace: same element, no reload.
    let reloads = 0;
    frame.addEventListener('load', () => reloads++);
    await Gesso.sync.refresh({ force: true });
    await sleep(300);
    ok(recFrame() === frame && frame.isConnected, 'same frame element');
    eq(reloads, 0, 'not reloaded by a refresh');
    // The way out is always there.
    eq($('[data-fkey="rec-bar-newtab"]').getAttribute('href'), `${Gesso.config.canvasOrigin}/courses/101/external_tools/9001?display=borderless`);
    eq($('[data-fkey="rec-bar-newtab"]').getAttribute('target'), '_blank');
    eq($('[data-fkey="rec-bar-canvas"]').getAttribute('href'), `${Gesso.config.canvasOrigin}/courses/101/external_tools/9001`);
    ok($('[data-fkey="rec-help-newtab"]'), 'help line link');
  });

  await check('recordings: its own URL — back/forward and leaving the tab', async () => {
    await go('/courses/101/files');
    ok(!recFrame(), 'frame dropped when leaving (stops playback)');
    history.back();
    await waitFor(() => location.hash === '#/courses/101/recordings' && recFrame(), 3000, 'back to recordings');
    history.forward();
    await waitFor(() => location.hash === '#/courses/101/files' && !recFrame(), 3000, 'forward to files');
    await go('/open?path=' + encodeURIComponent('/courses/101/external_tools/9001'));
    await waitFor(() => location.hash === '#/courses/101/recordings', 3000, `native Panopto page → Recordings, got ${location.hash}`);
  });

  await check('recordings: a launch loop or a missing tool frame shows the card, not a broken frame', async () => {
    for (const [scenario, title] of [['loop', /kept reloading/], ['notool', /didn’t start Panopto/]]) {
      setScenario(scenario);
      await go('/courses/102');
      await go('/courses/102/recordings');
      const card = await waitFor(() => $('.rec-card--failed'), 20000, `${scenario} card`);
      ok(title.test(card.textContent), `${scenario}: ${card.textContent}`);
      ok(!recFrame(), `${scenario}: no frame`);
      eq($('[data-fkey="rec-newtab"]').getAttribute('href'), `${Gesso.config.canvasOrigin}/courses/102/external_tools/9002?display=borderless`);
      ok($('[data-fkey="rec-canvas"]'), 'Open in Canvas');
    }
    setScenario('ok');
    $('[data-fkey="rec-retry"]').click();
    await waitFor(() => $('.rec__stage--shown'), 15000, 'retry works');
  });

  await check('recordings: unconfirmed and slow launches make the new-tab way out prominent', async () => {
    const saved = { ...R.TIMING };
    Object.assign(R.TIMING, { unconfirmed: 600, slow: 600 });
    try {
      setScenario('noframes');
      await go('/courses/101');
      await go('/courses/101/recordings');
      await waitFor(() => $('.rec__help-text--warn'), 15000, 'unconfirmed warning');
      ok($('.rec__stage--shown'), 'frame stays visible (it may be fine, e.g. a viewer page)');
      setScenario('slow');
      await go('/courses/101');
      await go('/courses/101/recordings');
      await waitFor(() => /taking a while/.test($('.rec__overlay')?.textContent || ''), 15000, 'slow overlay');
      ok($('.rec__overlay a[target="_blank"]'), 'new-tab link on the overlay');
    } finally {
      Object.assign(R.TIMING, saved);
      setScenario('ok');
    }
  });

  await check('recordings: "In a new tab" setting shows the card, and switching back works', async () => {
    await go('/courses/101/recordings');
    (await waitFor(() => $('[data-fkey="rec-always-tab"]'), 3000, 'always-tab button')).click();
    const card = await waitFor(() => $('.rec-card:not(.rec-card--failed)'), 3000, 'card');
    ok(/Open Panopto in a new tab/.test(card.textContent) && /Open in Canvas/.test(card.textContent), 'card actions');
    eq(Gesso.store.get().settings.recordingsOpen, 'tab');
    await go('/settings');
    const radio = await waitFor(() => $('[data-fkey="set-recordings:tab"]'), 2000, 'settings radio');
    ok(radio.checked && !$('[data-fkey="set-recordings:gesso"]').checked, 'Settings shows "In a new tab" selected');
    await go('/courses/101/recordings');
    (await waitFor(() => $('[data-fkey="rec-embed"]'), 2000, 'show in Gesso')).click();
    await waitFor(() => recFrame(), 3000, 'frame again');
    eq(Gesso.store.get().settings.recordingsOpen, 'gesso');
  });

  await check('settings: the Recordings section is visible, linked, and its choice drives the Recordings tab', async () => {
    await Gesso.settings.update({ recordingsOpen: 'gesso' });
    await go('/settings');
    const panel = await waitFor(() => $('#set-recordings'), 2000, 'Recordings section');
    eq(panel.querySelector('.panel__title').textContent, 'Recordings');
    eq(getComputedStyle(panel).display, 'block', 'not hidden');
    ok(panel.getBoundingClientRect().height > 100, 'has content');
    const gesso = panel.querySelector('[data-fkey="set-recordings:gesso"]');
    const tab = panel.querySelector('[data-fkey="set-recordings:tab"]');
    ok(gesso.checked && !tab.checked, 'Inside Gesso is the default');
    ok(/In a new tab \(show a card\)/.test(tab.closest('label').textContent) && /Open Panopto in a new tab/.test(tab.closest('label').textContent), 'the card option says what it does');
    eq(gesso.closest('fieldset').querySelector('legend').textContent, 'Open recordings');
    // The index at the top of Settings links to it; following the link scrolls there and focuses the choice.
    const link = $('.set-index [data-fkey="set-index:recordings"]');
    ok(link && link.textContent === 'Recordings', 'index link');
    eq(link.getAttribute('href'), '#/settings?section=recordings');
    window.scrollTo(0, 0);
    link.click();
    await waitFor(() => shadow.activeElement === gesso || shadow.activeElement?.getAttribute('data-fkey') === 'set-recordings:gesso', 3000, 'focus on the checked choice');
    const barBottom = () => $('.topbar').getBoundingClientRect().bottom;
    await waitFor(() => { const t = $('#set-recordings').getBoundingClientRect().top; return t >= barBottom() - 1 && t < innerHeight / 2; }, 3000, 'scrolled to the section, heading below the top bar');
    // Choosing "In a new tab" changes the setting and the Recordings tab shows the card.
    const tab2 = $('[data-fkey="set-recordings:tab"]');
    tab2.click();
    await waitFor(() => Gesso.store.get().settings.recordingsOpen === 'tab', 2000, 'setting saved');
    await waitFor(() => $('[data-fkey="set-recordings:tab"]')?.checked, 2000, 'stays selected after re-render');
    await go('/courses/101/recordings');
    await waitFor(() => $('.rec-card:not(.rec-card--failed)'), 3000, 'card by default');
    ok(!recFrame(), 'no frame');
    eq($('[data-fkey="rec-card-settings"]').getAttribute('href'), '#/settings?section=recordings', 'card links to the setting');
    // …and back.
    $('[data-fkey="rec-card-settings"]').click();
    const g2 = await waitFor(() => $('[data-fkey="set-recordings:gesso"]'), 2000, 'back in Settings');
    g2.click();
    await waitFor(() => Gesso.store.get().settings.recordingsOpen === 'gesso', 2000, 'back to inside Gesso');
    await go('/courses/101/recordings');
    await waitFor(() => recFrame(), 3000, 'frame again');
    eq($('[data-fkey="rec-settings"]').getAttribute('href'), '#/settings?section=recordings', 'help line links to the setting');
  });

  await check('settings: General is short (themes on their own page); index, ?section= links and old theme links land correctly', async () => {
    await go('/settings');
    const page = await waitFor(() => $('.settings-page'), 2000, 'General');
    const tabs = [...page.querySelectorAll('.set-tabs .tabs__tab')];
    eq(tabs.map((t) => t.textContent), ['General', 'Themes']);
    eq(tabs[0].getAttribute('aria-current'), 'page');
    ok(!page.querySelector('.tgallery') && !page.querySelector('#set-custom'), 'no gallery or editor on General');
    ok(page.querySelector('#set-look') && /Theme: /.test(page.querySelector('#set-look').textContent) && page.querySelector('[data-fkey="set-density:compact"]') && page.querySelector('[data-fkey="set-theme:light"]'), 'compact Appearance: theme, mode, density');
    const recTop = $('#set-recordings').getBoundingClientRect().top + window.scrollY;
    ok(recTop < 2000, `Recordings is near the top now (${Math.round(recTop)} px; was ~3,200 px)`);
    eq([...page.querySelectorAll('.set-index__link')].map((a) => a.textContent), ['Appearance', 'Dashboard', 'Grades', 'Courses', 'Canvas pages', 'Recordings', 'Submitting', 'Keyboard', 'Data', 'About', 'Themes']);
    // The index scrolls to Submitting and focuses its first switch.
    $('[data-fkey="set-index:submit"]').click();
    await waitFor(() => shadow.activeElement?.getAttribute('data-fkey') === 'set-submit-files', 3000, 'focus on the first Submitting switch');
    // Themes page: the gallery, the editor entry, import, seasonal.
    $('[data-fkey="set-themes-link"]').click();
    await waitFor(() => location.hash === '#/settings/themes' && $('.tgallery'), 2000, 'Themes page');
    ok($('[data-fkey="set-theme-import"]') && $('[data-fkey="set-seasonal"]') && $('[data-fkey="theme:custom"]') && $('[data-fkey="set-decorations"]'), 'gallery, import, seasonal, custom, decorations');
    ok(!$('#set-recordings') && !$('.set-index'), 'nothing else on the Themes page');
    eq([...shadow.querySelectorAll('.set-tabs .tabs__tab')][1].getAttribute('aria-current'), 'page');
    // An old link to the Appearance section opens the Themes page.
    await go('/settings?section=appearance');
    await waitFor(() => $('.tgallery') && $('#set-appearance'), 2000, 'old ?section=appearance lands on Themes');
    // Settings → Recordings still lands.
    await go('/settings?section=recordings');
    await waitFor(() => shadow.activeElement?.getAttribute('data-fkey') === 'set-recordings:gesso', 3000, 'Recordings focused');
    // ⌘K finds Themes.
    eq(Gesso.search.search(Gesso.search.buildIndex(Gesso.store.get()), 'themes')[0]?.id, 'view:themes');
  });

  const failed = results.filter((r) => !r.ok);
  window.__uiChecks = { passed: results.length - failed.length, failed: failed.length, failures: failed };
  for (const r of results) console[r.ok ? 'log' : 'error'](`${r.ok ? 'PASS' : 'FAIL'} ${r.name}${r.ok ? '' : ` — ${r.error}`}`);
})();
