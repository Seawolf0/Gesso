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

  await check('settings: accent, density, default view, due-soon window write settings', async () => {
    await go('/settings');
    await waitFor(() => $('[data-fkey="set-accent:#e0876a"]'), 2000, 'settings page');
    $('[data-fkey="set-accent:#e0876a"]').click();
    await waitFor(() => host.style.getPropertyValue('--accent') === '#e0876a', 1000, 'accent applied');
    const compact = $('[data-fkey="set-density:compact"]');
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
    await go('/settings');
    await waitFor(() => $('[data-fkey="theme:linen"]'), 2000, 'gallery');
    clickCard('linen');
    await waitFor(() => applied('linen', 'dark'), 1000, 'Linen colors applied without a reload');
    await waitFor(() => selected('linen'), 1000, 'Linen card selected (ring, check, checked radio)');
    clickCard('christmas');
    await waitFor(() => applied('christmas', 'dark') && selected('christmas'), 1000, 'then Christmas');
    ok(!host.style.getPropertyValue('--bg').startsWith(T.resolve({ themeId: 'linen' }, 'dark').bg), 'old colors gone');
  }));

  await check('theme switch (no storage events): with "Change with the seasons" on, a card click turns it off and applies', () => withoutStorageEvents(async () => {
    await go('/settings');
    await waitFor(() => $('[data-fkey="set-seasonal"]'), 2000, 'switch');
    $('[data-fkey="set-seasonal"]').click();
    const today = T.scheduledFor(new Date());
    await waitFor(() => applied(today, 'dark') && selected(today), 1000, 'seasonal theme applied and selected');
    clickCard('paper');
    await waitFor(() => applied('paper', 'dark') && selected('paper'), 1000, 'Paper applied and selected');
    ok(Gesso.store.get().settings.seasonal === false && !$('.seasonal-status'), 'seasonal mode off');
  }));

  await check('theme switch (no storage events): mode, accent and the custom editor apply at once', () => withoutStorageEvents(async () => {
    await go('/settings');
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
    await go('/settings');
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
    await go('/settings');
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
    await go('/settings');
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

  await check('submit here is off by default; files and text/URL have separate switches', async () => {
    await Gesso.settings.update({ experimentalSubmit: false, submitFiles: false });
    await go('/courses/103/assignments/21');
    const prim = await waitFor(() => { const b = $('[data-fkey="detail-primary"]'); return b && $('.adetail__actions') && b; }, 4000, 'primary action');
    await sleep(300); // full details loaded
    ok($('[data-fkey="detail-primary"]').tagName === 'A' && /Submit in Canvas/.test($('[data-fkey="detail-primary"]').textContent), `got ${prim.outerHTML.slice(0, 80)}`);
    await go('/settings');
    const files = await waitFor(() => $('#set-submit [data-fkey="set-submit-files"]'), 2000, '"Submit from Gesso" in Submitting');
    const exp = $('#set-experimental [data-fkey="set-exp-submit"]');
    ok(!files.checked && !exp.checked, 'both off by default');
    ok(!/experimental|not yet verified/i.test($('#set-submit').textContent), 'files setting carries no experimental wording');
    ok(/not been verified|isn’t verified|verified with a real submission yet/i.test($('#set-experimental').textContent) && !/file/i.test($('#set-experimental').textContent), 'experimental: text and URL only');
    // Files on, text/URL off: a text-only assignment still goes to Canvas.
    files.click();
    await waitFor(() => Gesso.store.get().settings.submitFiles === true, 1000, 'files enabled');
    await go('/courses/103/assignments/21');
    await waitFor(() => $('[data-fkey="detail-primary"]'), 4000, 'primary');
    await sleep(300);
    ok($('[data-fkey="detail-primary"]').tagName === 'A', 'text/URL assignment: Submit in Canvas while only files are on');
    await Gesso.settings.update({ submitFiles: false, experimentalSubmit: true });
  });

  await check('submit here: text submission is confirmed before "Submitted"', async () => {
    delete window.__mockSubs?.['103:21'];
    await go('/courses/103/assignments/21');
    const btn = await waitFor(() => { const b = $('[data-fkey="detail-primary"]'); return b && b.tagName === 'BUTTON' && b; }, 4000, 'Submit button (full details loaded)');
    btn.click();
    const dlg = await waitFor(() => $('dialog[open] form'), 1000, 'dialog');
    ok(/attempt 1/.test(dlg.textContent), 'says which attempt');
    const note = dlg.querySelector('.sub-facts__exp');
    ok(note && !note.hidden && /Experimental/.test(note.textContent), 'text: labeled experimental');
    const submit = dlg.querySelector('button[type="submit"]');
    submit.click();
    await waitFor(() => /Write something/.test(dlg.textContent), 1000, 'empty text rejected');
    const ta = dlg.querySelector('#sub-text');
    ta.value = 'UI check text';
    submit.click();
    await waitFor(() => /Canvas recorded it/.test($('dialog[open]')?.textContent || ''), 6000, 'confirmed');
    ok(window.__mockSubs['103:21']?.attempt === 1, 'mock recorded');
  });

  await check('submit here: URL validation, and a dropped submission says to check Canvas', async () => {
    await go('/courses/103/assignments/21');
    const btn = await waitFor(() => { const b = $('[data-fkey="detail-primary"]'); return b && b.tagName === 'BUTTON' && /Resubmit/.test(b.textContent) && b; }, 4000, 'Resubmit button');
    btn.click();
    const dlg = await waitFor(() => $('dialog[open] form'), 1000, 'dialog');
    dlg.querySelector('input[value="online_url"]').click();
    const url = dlg.querySelector('#sub-url');
    url.value = 'not a url';
    dlg.querySelector('button[type="submit"]').click();
    await waitFor(() => /full website address/.test(dlg.textContent), 1000, 'bad URL rejected');
    url.value = 'example.com/doc';
    window.__mockSubmitBroken = true;
    dlg.querySelector('button[type="submit"]').click();
    await waitFor(() => /Check in Canvas/.test(dlg.textContent), 8000, 'posted-but-unconfirmed message');
    window.__mockSubmitBroken = false;
    ok(dlg.querySelector('button[type="submit"]').disabled, 'no blind resubmit from the same dialog');
    await Gesso.settings.update({ experimentalSubmit: false });
  });

  await check('submit files ("Submit from Gesso", verified): wrong type refused before upload; two files upload and are confirmed', async () => {
    await Gesso.settings.update({ experimentalSubmit: false, submitFiles: true });
    await go('/courses/101/assignments/1');
    const btn = await waitFor(() => { const b = $('[data-fkey="detail-primary"]'); return b && b.tagName === 'BUTTON' && b; }, 4000, 'Submit button');
    btn.click();
    const dlg = await waitFor(() => $('dialog[open] form'), 1000, 'dialog');
    ok(dlg.querySelector('.sub-facts__exp')?.hidden === true && !/Experimental|not yet verified/i.test(dlg.querySelector('.sub-facts').innerText), 'files: no experimental label');
    const picker = dlg.querySelector('#sub-files');
    ok(picker && picker.getAttribute('accept') === '.zip,.java', `accept=${picker?.getAttribute('accept')}`);
    const add = (files) => { const dt = new DataTransfer(); files.forEach((f) => dt.items.add(f)); picker.files = dt.files; picker.dispatchEvent(new Event('change')); };
    add([new File(['x'], 'notes.txt')]);
    await waitFor(() => /Not an allowed type/.test(dlg.textContent), 1000, 'type flagged');
    dlg.querySelector('button[aria-label="Remove notes.txt"]').click();
    add([new File(['class Main {}'], 'Main.java'), new File(['PK'], 'project.zip')]);
    const before = window.__mockWrites.length;
    dlg.querySelector('button[type="submit"]').click();
    await waitFor(() => /Canvas recorded it/.test($('dialog[open]')?.textContent || ''), 15000, 'confirmed');
    ok(/Main\.java, project\.zip/.test($('dialog[open]').textContent), 'lists the files');
    ok(window.__mockWrites.slice(before).some((w) => w.body?.submission?.submission_type === 'online_upload'), 'submitted as online_upload');
    await Gesso.settings.update({ experimentalSubmit: false, submitFiles: false });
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

  const failed = results.filter((r) => !r.ok);
  window.__uiChecks = { passed: results.length - failed.length, failed: failed.length, failures: failed };
  for (const r of results) console[r.ok ? 'log' : 'error'](`${r.ok ? 'PASS' : 'FAIL'} ${r.name}${r.ok ? '' : ` — ${r.error}`}`);
})();
