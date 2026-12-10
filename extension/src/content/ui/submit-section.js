// @ts-check
/**
 * The inline "Submit" section of an assignment's detail page,
 * like Canvas's own: shown when the assignment accepts a type switched on in
 * Settings → Submitting.
 *
 *   - A segmented control for the allowed types (File / Text / Website URL).
 *     Files: a drop zone plus picker, the chosen files with remove buttons,
 *     the allowed types and size checks. Text: a plain text area. URL: an
 *     input with validation. An optional comment for the instructor.
 *   - Attempt number, attempts left, due and lock status, late and group
 *     warnings, right there.
 *   - Submit stays disabled until the input is valid (the reason is shown
 *     next to it). It opens only a short confirmation (`confirm()`): what
 *     will be submitted, with Cancel and Submit. Cancel or Escape changes
 *     nothing; focus starts on Cancel and Enter never confirms (Space or a
 *     click on Submit does).
 *   - After confirming, progress shows inline: the steps, per-file progress,
 *     Cancel while uploading. It ends in "Submitted. Canvas recorded it." or
 *     an error naming the step, with "Retry failed files" and "Submit in
 *     Canvas instead". The detail data refreshes in place (data/submit.js).
 *
 * The section is a persistent element per assignment (`forAssignment`): the
 * detail view is rebuilt on every store change, but the inputs, chosen files
 * and a running submission live here, so typing, switching types and
 * progress survive re-renders, and leaving the page doesn't orphan a run.
 * Inputs are cleared after a successful submission.
 *
 * Never lose input: every section says whether a reload would lose
 * something (typed text, a URL, a comment, picked files, a running upload)
 * through `Gesso.unsavedWork`, and marks its element with `data-unsaved`
 * (for another copy of Gesso in the page). health.js asks before any
 * automatic reload, and shows a banner instead.
 */
(() => {
  const { h, replace } = Gesso.dom;
  const { icon } = Gesso.icons;
  const S = Gesso.submit;

  const TYPE_TAB = /** @type {Record<string, string>} */ ({ online_upload: 'File', online_text_entry: 'Text', online_url: 'Website URL' });
  const TYPE_NAME = /** @type {Record<string, string>} */ ({ online_upload: 'File upload', online_text_entry: 'Text entry', online_url: 'Website URL' });
  const STEP_NAME = /** @type {Record<string, string>} */ ({
    read: 'reading your current submission', space: 'checking free space', slot: 'step 1 of 3, asking Canvas for an upload slot',
    upload: 'step 2 of 3, sending the file', confirm: 'step 3 of 3, confirming the file', submit: 'submitting to Canvas', verify: 'checking that Canvas recorded it',
  });
  const STAGE_LABEL = /** @type {Record<string, string>} */ ({ slot: 'Asking for an upload slot…', sending: 'Uploading', server: 'Waiting for the storage server…', confirm: 'Confirming with Canvas…' });

  /** Section controllers by `course:assignment` (drafts and runs survive re-renders and navigation). */
  /** @type {Map<string, ReturnType<typeof create>>} */
  const sections = new Map();
  const MAX_KEPT = 8;

  /** The section for one assignment (made on first use). */
  function forAssignment(/** @type {string} */ courseId, /** @type {string} */ aid) {
    const key = `${courseId}:${aid}`;
    let c = sections.get(key);
    if (c) { sections.delete(key); sections.set(key, c); } // most recent last
    else {
      c = create(courseId, aid);
      sections.set(key, c);
      for (const [k, other] of sections) { // forget the oldest idle ones
        if (sections.size <= MAX_KEPT) break;
        if (!other.busy()) sections.delete(k);
      }
    }
    return c;
  }

  /** What a reload would lose in any section of this copy ('' if nothing). */
  function unsavedWork() {
    for (const c of sections.values()) { const d = c.unsaved(); if (d) return d; }
    return '';
  }
  Gesso.unsavedWork?.add(unsavedWork);

  /** This copy stands down for a newer one: cancel uploads that can still be cancelled (nothing is submitted). */
  function standDown() {
    for (const c of sections.values()) c.cancelIfPossible();
  }

  // While a submission runs, leaving or reloading the page asks first (an upload would stop half-way).
  let running = 0;
  const onBeforeUnload = (/** @type {BeforeUnloadEvent} */ e) => { e.preventDefault(); e.returnValue = ''; };
  const runStarted = () => { if (running++ === 0) window.addEventListener('beforeunload', onBeforeUnload); };
  const runEnded = () => { if (--running === 0) window.removeEventListener('beforeunload', onBeforeUnload); };

  const words = (/** @type {string} */ t) => (t.trim() ? t.trim().split(/\s+/).length : 0);
  const fmtWhen = (/** @type {string|null|undefined} */ iso) => { const d = Gesso.time.toDate(iso); return d ? Gesso.time.dueLabel(d) : ''; };

  /**
   * @param {string} courseId @param {string} aid
   */
  function create(courseId, aid) {
    /** Everything the section remembers. */
    const st = {
      /** @type {string|null} */ type: null,
      text: '', url: '', comment: '',
      /** @type {any[]} */ entries: [],
      /** @type {{ quota: number|null, used: number|null }|null} */ space: null,
      spaceAsked: false,
      urlTouched: false,
      /** @type {'edit'|'running'|'done'|'error'} */ phase: 'edit',
      /** @type {string|null} */ runPhase: null,
      /** @type {string|null} */ runType: null,
      /** @type {any} */ result: null,
      /** @type {AbortController|null} */ controller: null,
      cancellable: false,
      /** Latest inputs from the detail view. */
      /** @type {any} */ ctx: null,
    };

    // ---- persistent DOM -------------------------------------------------------
    const titleText = h('span', null, 'Submit');
    const live = h('p', { class: 'sr-only', role: 'status', 'aria-live': 'polite' });
    const facts = h('ul', { class: 'subx-facts', 'aria-label': 'Attempt and dates' });
    const reason = h('div', { class: 'subx-reason' });
    const seg = h('div', { class: 'seg subx-seg', role: 'radiogroup', 'aria-label': 'Submission type' });

    // Files
    const picker = /** @type {HTMLInputElement} */ (h('input', { type: 'file', multiple: true, id: 'subx-file', class: 'subx-drop__input', 'aria-describedby': 'subx-file-hint', 'data-fkey': 'subx-file' }));
    const fileHint = h('p', { class: 'field__hint', id: 'subx-file-hint' });
    const fileList = h('ul', { class: 'sub-files', 'aria-label': 'Files to submit' });
    const drop = h('div', { class: 'subx-drop' },
      picker,
      h('span', { class: 'subx-drop__icon', 'aria-hidden': 'true' }, icon('upload', { size: 20 })),
      h('p', { class: 'subx-drop__text' }, h('label', { class: 'subx-drop__pick', for: 'subx-file' }, 'Choose files'), ' or drop them here'),
      fileHint);
    const fileField = h('div', { class: 'field subx-field' }, h('span', { class: 'field__label', id: 'subx-file-label' }, 'Files'), drop, fileList);

    // Text
    const textArea = /** @type {HTMLTextAreaElement} */ (h('textarea', { class: 'field__input field__input--area subx-text', id: 'subx-text', rows: '8', 'aria-describedby': 'subx-text-hint', 'data-fkey': 'subx-text' }));
    const textCount = h('span', { class: 'subx-count tabular' });
    const textField = h('div', { class: 'field subx-field' },
      h('label', { class: 'field__label', for: 'subx-text' }, 'Your text'), textArea,
      h('p', { class: 'field__hint', id: 'subx-text-hint' }, 'Plain text; blank lines become paragraphs. For formatting, images or links in the text, submit in Canvas. ', textCount));

    // URL
    const urlInput = /** @type {HTMLInputElement} */ (h('input', { class: 'field__input', type: 'url', id: 'subx-url', placeholder: 'https://…', inputmode: 'url', autocomplete: 'url', spellcheck: 'false', 'aria-describedby': 'subx-url-hint subx-url-error', 'data-fkey': 'subx-url' }));
    const urlError = h('p', { class: 'field__error', id: 'subx-url-error' });
    const urlField = h('div', { class: 'field subx-field' },
      h('label', { class: 'field__label', for: 'subx-url' }, 'Website URL'), urlInput,
      h('p', { class: 'field__hint', id: 'subx-url-hint' }, 'The full address of the page, like a shared document. Canvas adds http:// when it’s missing.'), urlError);

    // Comment (all types)
    const commentArea = /** @type {HTMLTextAreaElement} */ (h('textarea', { class: 'field__input field__input--area subx-comment', id: 'subx-comment', rows: '2', 'data-fkey': 'subx-comment' }));
    const commentField = h('div', { class: 'field subx-field' }, h('label', { class: 'field__label', for: 'subx-comment' }, 'Comment for your instructor (optional)'), commentArea);

    const fields = /** @type {HTMLFieldSetElement} */ (h('fieldset', { class: 'subx-fields' }, h('legend', { class: 'sr-only' }, 'What to submit'), fileField, textField, urlField, commentField));
    const canvasLink = /** @type {HTMLAnchorElement} */ (h('a', { class: 'btn btn--ghost', href: '#', 'data-fkey': 'subx-canvas' }, 'Submit in Canvas instead', icon('external', { size: 13 })));
    const why = h('span', { class: 'subx-why', id: 'subx-why' });
    const submitBtn = /** @type {HTMLButtonElement} */ (h('button', { class: 'btn btn--primary', type: 'button', 'aria-describedby': 'subx-why', 'data-fkey': 'subx-submit' }, 'Submit'));
    const actions = h('div', { class: 'subx-actions' }, canvasLink, h('span', { class: 'subx-actions__spacer' }), why, submitBtn);
    const form = h('div', { class: 'subx-form' }, seg, fields, actions);
    const progress = h('div', { class: 'subx-progress' });

    const root = h('section', { class: 'panel subx', id: 'submit-section', 'aria-labelledby': 'subx-title' },
      h('header', { class: 'panel__head' },
        h('div', null, h('h2', { class: 'panel__title', id: 'subx-title', tabindex: '-1', 'data-fkey': 'subx-title' }, icon('upload', { size: 16 }), titleText))),
      facts, reason, progress, form, live);

    // ---- input events -----------------------------------------------------------
    /** Any edit after a finished run starts a fresh draft (keeps uploaded files' ids). */
    const editing = () => {
      if (st.phase === 'done' || (st.phase === 'error' && !st.result?.posted)) {
        st.phase = 'edit'; st.result = null;
        for (const e of st.entries) if (e.status !== 'done') { e.status = 'ready'; e.error = null; e.failedStep = null; e.progress = 0; e.stage = null; }
      }
    };
    textArea.addEventListener('input', () => { st.text = textArea.value; editing(); sync(); });
    urlInput.addEventListener('input', () => { st.url = urlInput.value; editing(); sync(); });
    urlInput.addEventListener('blur', () => { st.urlTouched = true; sync(); });
    commentArea.addEventListener('input', () => { st.comment = commentArea.value; mark(); });
    const addFiles = (/** @type {FileList|File[]|null} */ files) => {
      if (!files || !files.length) return;
      editing();
      for (const f of files) st.entries.push(S.entryFor(f));
      live.textContent = `${files.length} file${files.length === 1 ? '' : 's'} added.`;
      sync();
    };
    picker.addEventListener('change', () => { addFiles(picker.files ? [...picker.files] : null); picker.value = ''; });
    drop.addEventListener('dragenter', (e) => { if (fields.disabled) return; e.preventDefault(); drop.classList.add('subx-drop--over'); });
    drop.addEventListener('dragover', (e) => { if (fields.disabled) return; e.preventDefault(); if (e.dataTransfer) e.dataTransfer.dropEffect = 'copy'; });
    drop.addEventListener('dragleave', (e) => { if (!drop.contains(/** @type {Node|null} */ (e.relatedTarget))) drop.classList.remove('subx-drop--over'); });
    drop.addEventListener('drop', (e) => {
      e.preventDefault();
      drop.classList.remove('subx-drop--over');
      if (!fields.disabled) addFiles(e.dataTransfer?.files ? [...e.dataTransfer.files] : null);
    });
    submitBtn.addEventListener('click', () => { if (validity().ok) confirm(); });

    // ---- derived state ----------------------------------------------------------

    /** Is this input ready to submit? `why` says what's missing. */
    function validity() {
      const c = st.ctx;
      if (!c || !c.el.ok) return { ok: false, why: c?.el.reason || '' };
      if (st.phase === 'running') return { ok: false, why: '' };
      if (st.phase === 'error' && st.result?.posted) return { ok: false, why: 'First check whether Canvas recorded your last submission.' };
      if (st.type === 'online_upload') {
        if (!st.entries.length) return { ok: false, why: 'Choose at least one file.' };
        const check = S.checkFiles(st.entries, c.a, st.space || {});
        if (!check.ok) return { ok: false, why: check.problems.filter((p) => !/at least one/.test(p))[0] || check.problems[0] };
        return { ok: true, why: '' };
      }
      if (st.type === 'online_text_entry') return st.text.trim() ? { ok: true, why: '' } : { ok: false, why: 'Write something to submit.' };
      if (st.type === 'online_url') {
        if (!st.url.trim()) return { ok: false, why: 'Enter the web address to submit.' };
        return S.normalizeUrl(st.url) ? { ok: true, why: '' } : { ok: false, why: 'Enter a full web address, like https://example.com/page.' };
      }
      return { ok: false, why: '' };
    }

    const busy = () => st.phase === 'running';

    // ---- rendering --------------------------------------------------------------

    function renderFacts() {
      const { a, sub, el, now } = st.ctx;
      const items = [];
      const used = sub?.attempt ?? a.submission?.attempt ?? 0;
      if (el.ok) {
        items.push(h('li', null, icon('upload', { size: 13 }), el.attemptsLeft != null
          ? `Attempt ${el.attempt} of ${a.allowedAttempts} · ${el.attemptsLeft === 1 ? 'the last one' : `${el.attemptsLeft} left including this one`}`
          : `Attempt ${el.attempt} · unlimited attempts`));
      } else if (a.allowedAttempts > 0) {
        items.push(h('li', null, icon('upload', { size: 13 }), `${used} of ${a.allowedAttempts} attempts used`));
      }
      const due = Gesso.time.toDate(a.dueAt);
      if (due && !a.staleDue) {
        items.push(el.late
          ? h('li', { class: 'subx-facts__warn' }, icon('alert', { size: 13 }), `Past due (${Gesso.time.dueLabel(due)}): Canvas will mark it late.`)
          : h('li', null, icon('clock', { size: 13 }), `Due ${Gesso.time.dueLabel(due)} · ${Gesso.time.relative(due, now)}`));
      }
      const unlock = Gesso.time.toDate(a.unlockAt);
      const lock = Gesso.time.toDate(a.lockAt);
      if (unlock && unlock > now) items.push(h('li', null, icon('lock', { size: 13 }), `Opens ${Gesso.time.dueLabel(unlock)}`));
      if (lock) items.push(h('li', { class: lock <= now ? 'subx-facts__warn' : undefined }, icon('lock', { size: 13 }), lock <= now ? `Closed ${Gesso.time.dueLabel(lock)}` : `Closes ${Gesso.time.dueLabel(lock)}`));
      if (a.locked) items.push(h('li', { class: 'subx-facts__warn' }, icon('lock', { size: 13 }), 'Locked'));
      if (el.group) items.push(h('li', null, icon('alert', { size: 13 }), 'Group assignment: this submits for your whole group.'));
      const prevAt = sub?.submittedAt || a.submission?.submittedAt;
      if (el.ok && prevAt) items.push(h('li', null, icon('checkCircle', { size: 13 }), `Replaces your current submission (${fmtWhen(prevAt)}) as the latest attempt; earlier attempts stay in Canvas’s history.`));
      replace(facts, items);
    }

    function renderSeg() {
      const types = st.ctx.el.types;
      seg.hidden = types.length < 2;
      const have = [...seg.querySelectorAll('input')].map((x) => /** @type {HTMLInputElement} */ (x).value).join();
      if (have !== types.join()) {
        replace(seg, types.map((/** @type {string} */ t) => {
          const input = /** @type {HTMLInputElement} */ (h('input', { type: 'radio', name: 'subx-type', value: t, class: 'seg__input', 'data-fkey': `subx-type:${t}` }));
          input.addEventListener('change', () => { if (input.checked) { st.type = t; editing(); sync(); } });
          return h('label', { class: 'seg__opt' }, input, h('span', null, TYPE_TAB[t]));
        }));
      }
      for (const x of seg.querySelectorAll('input')) /** @type {HTMLInputElement} */ (x).checked = /** @type {HTMLInputElement} */ (x).value === st.type;
    }

    function renderFiles() {
      const { a } = st.ctx;
      const allowed = (a.allowedExtensions || []).map((/** @type {string} */ x) => String(x).toLowerCase().replace(/^\./, '')).filter(Boolean);
      if (allowed.length) picker.setAttribute('accept', allowed.map((/** @type {string} */ x) => `.${x}`).join(','));
      else picker.removeAttribute('accept');
      const free = st.space && st.space.quota != null && st.space.used != null ? Math.max(0, st.space.quota - st.space.used) : null;
      replace(fileHint,
        allowed.length ? `Allowed: ${allowed.map((/** @type {string} */ x) => `.${x}`).join(', ')}` : 'Any file type',
        free != null ? ` · ${S.fmtBytes(free)} free in your Canvas files` : '',
        '. Several files are submitted together as one attempt.');
      const check = S.checkFiles(st.entries, a, st.space || {});
      const showStatus = st.phase !== 'edit';
      replace(fileList, st.entries.map((e, i) => fileRow(e, i, check.perFile[i], showStatus)));
    }

    function fileRow(/** @type {any} */ e, /** @type {number} */ i, /** @type {string|null} */ problem, /** @type {boolean} */ showStatus, removable = true) {
      const pct = Math.round(e.progress * 100);
      const status = !showStatus || e.status === 'ready' ? ''
        : e.status === 'queued' ? 'Queued, starts after the file above'
          : e.status === 'uploading' ? (e.stage === 'sending' ? `Uploading ${pct}%` : STAGE_LABEL[e.stage] || 'Uploading')
            : e.status === 'retrying' ? 'Retrying once…'
              : e.status === 'done' ? 'Uploaded'
                : e.status === 'failed' ? `Failed${e.failedStep ? ` at ${STEP_NAME[e.failedStep] || e.failedStep}` : ''}`
                  : e.status === 'cancelled' ? 'Cancelled' : '';
      const showBar = showStatus && (e.status === 'uploading' || e.status === 'done');
      return h('li', { class: ['sub-file', `sub-file--${e.status}`] },
        h('span', { class: 'sub-file__icon', 'aria-hidden': 'true' }, icon(e.status === 'done' ? 'checkCircle' : e.status === 'failed' || problem ? 'alert' : 'file', { size: 16 })),
        h('span', { class: 'sub-file__main' },
          h('span', { class: 'sub-file__name' }, e.name),
          h('span', { class: 'sub-file__meta' },
            S.fmtBytes(e.size),
            status && ` · ${status}`,
            problem && h('span', { class: 'sub-file__bad' }, ` · ${problem}`),
            e.status === 'failed' && e.error && h('span', { class: 'sub-file__bad' }, ` · ${e.error}`)),
          showBar && h('span', {
            class: 'sub-file__bar', role: 'progressbar', 'aria-label': `Upload of ${e.name}`,
            'aria-valuemin': '0', 'aria-valuemax': '100', 'aria-valuenow': String(e.status === 'done' ? 100 : pct),
            style: { '--p': `${e.status === 'done' ? 100 : pct}%` },
          })),
        removable && h('button', {
          class: 'btn btn--ghost btn--icon btn--sm', type: 'button', 'aria-label': `Remove ${e.name}`, title: 'Remove', 'data-fkey': `subx-rm:${i}`,
          disabled: busy(),
          onClick: () => {
            st.entries.splice(i, 1);
            editing();
            live.textContent = `${e.name} removed.`;
            sync();
            /** @type {HTMLElement|null} */ (fileList.querySelector(`[data-fkey="subx-rm:${Math.min(i, st.entries.length - 1)}"]`) || picker).focus({ preventScroll: true });
          },
        }, icon('x', { size: 14 })));
    }

    function renderProgress() {
      if (st.phase === 'edit') { replace(progress); return; }
      if (st.phase === 'running') { replace(progress, runningView()); return; }
      replace(progress, resultView());
    }

    function runningView() {
      const order = st.runType === 'online_upload' ? ['checking', 'uploading', 'submitting', 'confirming'] : ['checking', 'submitting', 'confirming'];
      const at = order.indexOf(st.runPhase || 'checking');
      const label = /** @type {Record<string, string>} */ ({
        checking: 'Read your current submission',
        uploading: `Upload ${st.entries.length} file${st.entries.length === 1 ? '' : 's'}`,
        submitting: 'Submit to Canvas',
        confirming: 'Check that Canvas recorded it',
      });
      const status = /** @type {Record<string, string>} */ ({
        checking: 'Reading your current submission from Canvas…',
        uploading: 'Uploading files…',
        submitting: 'Submitting to Canvas…',
        confirming: 'Checking that Canvas recorded it…',
      })[st.runPhase || 'checking'];
      return h('div', { class: 'subx-run', role: 'group', 'aria-labelledby': 'subx-run-status' },
        h('p', { class: 'subx-run__status', id: 'subx-run-status', tabindex: '-1', 'data-fkey': 'subx-run-status' }, h('span', { class: 'subx-spinner', 'aria-hidden': 'true' }), status),
        h('ol', { class: 'subx-steps' }, order.map((p, i) => h('li', { class: ['subx-step', i < at && 'subx-step--done', i === at && 'subx-step--on'] },
          h('span', { class: 'subx-step__mark', 'aria-hidden': 'true' }, i < at ? icon('check', { size: 12 }) : null),
          h('span', null, label[p], h('span', { class: 'sr-only' }, i < at ? ' (done)' : i === at ? ' (in progress)' : '')),
          p === 'uploading' && i <= at && h('ul', { class: 'sub-files subx-run__files', 'aria-label': 'Upload progress' },
            st.entries.map((e, k) => fileRow(e, k, null, true, false)))))),
        h('div', { class: 'subx-run__actions' },
          h('button', { class: 'btn', type: 'button', 'data-fkey': 'subx-cancel', disabled: !st.cancellable, onClick: () => st.controller?.abort() },
            st.runType === 'online_upload' ? 'Cancel upload' : 'Cancel'),
          !st.cancellable && h('span', { class: 'faint subx-run__note' }, 'Canvas is recording the submission; it can’t be cancelled now.')));
    }

    function resultView() {
      const r = st.result;
      const { nativeUrl } = st.ctx;
      if (st.phase === 'done') {
        const after = r.after || {};
        const files = (after.attachments || []).map((/** @type {any} */ x) => x.display_name || x.filename);
        return h('div', { class: 'subx-result subx-result--ok', role: 'status' },
          h('span', { class: 'subx-result__icon', 'aria-hidden': 'true' }, icon('checkCircle', { size: 22 })),
          h('div', { class: 'subx-result__body' },
            h('h3', { class: 'subx-result__title', tabindex: '-1', 'data-fkey': 'subx-result' }, 'Submitted. Canvas recorded it.'),
            h('p', null, `Attempt ${after.attempt ?? '?'}${after.submitted_at ? `, ${fmtWhen(after.submitted_at)}` : ''}${after.late ? ' (late)' : ''}.`),
            files.length > 0 && h('p', { class: 'muted' }, `Files: ${files.join(', ')}`),
            after.url && h('p', { class: 'muted' }, `Website: ${after.url}`),
            r.recovered && h('p', { class: 'muted' }, 'The request itself didn’t get a clean answer, but Canvas shows the new attempt, so it went through.'),
            h('div', { class: 'subx-result__actions' },
              h('a', { class: 'btn btn--ghost btn--sm', href: nativeUrl }, 'View in Canvas', icon('external', { size: 12 })))));
      }
      // Error, unconfirmed or cancelled.
      const title = r.cancelled ? 'Cancelled' : r.posted ? 'Couldn’t confirm the submission' : 'Not submitted';
      const failedFiles = st.entries.some((e) => e.status === 'failed');
      return h('div', { class: ['subx-result', r.cancelled ? 'subx-result--info' : 'subx-result--error'], role: r.cancelled ? 'status' : 'alert' },
        h('span', { class: 'subx-result__icon', 'aria-hidden': 'true' }, icon(r.cancelled ? 'x' : 'alert', { size: 22 })),
        h('div', { class: 'subx-result__body' },
          h('h3', { class: 'subx-result__title', tabindex: '-1', 'data-fkey': 'subx-result' }, title),
          h('p', null, h('strong', null, r.message)),
          r.step && !r.cancelled && h('p', { class: 'subx-result__step' }, `Stopped at: ${STEP_NAME[r.step] || r.step}.`),
          r.problems?.length ? h('ul', { class: 'subx-result__list' }, r.problems.map((/** @type {string} */ p) => h('li', null, p))) : null,
          r.cancelled
            ? (st.runType === 'online_upload' && st.entries.some((e) => e.status === 'done') && h('p', { class: 'muted' }, 'Files that finished uploading stay unused in your Canvas files; they aren’t submitted.'))
            : r.posted
              ? h('p', null, 'It may still have reached Canvas. ', h('a', { class: 'link', href: nativeUrl }, 'Check in Canvas'), ' before submitting again, or check from here.')
              : h('p', { class: 'muted' }, r.stage === 'upload' ? 'Files that uploaded are kept, so a retry only re-sends the ones that failed.' : 'You can try again.'),
          h('div', { class: 'subx-result__actions' },
            r.posted
              ? h('button', { class: 'btn btn--primary btn--sm', type: 'button', 'data-fkey': 'subx-recheck', onClick: recheck }, icon('refresh', { size: 13 }), 'Check again')
              : !r.cancelled && h('button', { class: 'btn btn--primary btn--sm', type: 'button', 'data-fkey': 'subx-retry', disabled: !validity().ok, onClick: () => start() },
                r.stage === 'upload' && failedFiles ? 'Retry failed files' : 'Try again'),
            h('a', { class: 'btn btn--ghost btn--sm', href: nativeUrl, 'data-fkey': 'subx-result-canvas' }, r.posted ? 'Check in Canvas' : 'Submit in Canvas instead', icon('external', { size: 12 })),
            h('a', { class: 'btn btn--ghost btn--sm', href: Gesso.router.href('/debug?section=submit-log') }, 'Step log'))));
    }

    /** What a reload would lose here ('' if nothing). */
    function unsaved() {
      const name = st.ctx?.a?.name ? `“${st.ctx.a.name}”` : 'an assignment';
      if (st.phase === 'running') return st.runType === 'online_upload' ? `an upload in progress for ${name}` : `a submission in progress for ${name}`;
      if (st.text.trim() || st.url.trim() || st.comment.trim() || st.entries.length) return `unsaved input in the Submit section of ${name}`;
      return '';
    }
    /** Mark the element, so another copy of Gesso in the page can tell too. */
    function mark() {
      const d = unsaved();
      if (d) root.setAttribute('data-unsaved', d); else root.removeAttribute('data-unsaved');
    }

    /** Bring the whole section in line with the state. */
    function sync() {
      mark();
      const c = st.ctx;
      if (!c) return;
      const { el, nativeUrl } = c;
      titleText.textContent = (c.sub?.submittedAt || c.a.submission?.submittedAt) ? 'Resubmit' : 'Submit';
      canvasLink.href = nativeUrl;
      renderFacts();
      // Not possible right now (locked, closed, no attempts left…): say why, offer Canvas.
      form.hidden = busy() || !el.ok;
      replace(reason, !el.ok && st.phase !== 'running' && st.phase !== 'done'
        ? h('p', { class: 'subx-reason__text' }, icon('lock', { size: 14 }), el.reason, ' ', h('a', { class: 'link', href: nativeUrl }, 'Open in Canvas'))
        : null);
      if (el.ok || busy()) {
        if (!st.type || !el.types.includes(st.type)) st.type = el.types[0] || null;
        renderSeg();
        const t = busy() ? st.runType : st.type;
        fileField.hidden = t !== 'online_upload';
        textField.hidden = t !== 'online_text_entry';
        urlField.hidden = t !== 'online_url';
        fields.disabled = busy();
        for (const x of seg.querySelectorAll('input')) /** @type {HTMLInputElement} */ (x).disabled = busy();
        if (textArea.value !== st.text) textArea.value = st.text;
        if (urlInput.value !== st.url) urlInput.value = st.url;
        if (commentArea.value !== st.comment) commentArea.value = st.comment;
        textCount.textContent = st.text.trim() ? `${words(st.text)} word${words(st.text) === 1 ? '' : 's'}.` : '';
        const badUrl = st.urlTouched && st.url.trim() && !S.normalizeUrl(st.url);
        urlInput.toggleAttribute('aria-invalid', !!badUrl);
        urlError.textContent = badUrl ? 'That isn’t a full web address. Try something like https://example.com/page.' : '';
        if (t === 'online_upload') {
          renderFiles();
          if (!st.spaceAsked) {
            st.spaceAsked = true;
            S.filesSpace().then((sp) => { st.space = sp; sync(); });
          }
        }
        const v = validity();
        submitBtn.disabled = !v.ok;
        submitBtn.textContent = `Submit attempt ${el.attempt}`;
        why.textContent = busy() ? '' : v.why;
        actions.hidden = busy();
      }
      renderProgress();
    }

    // ---- confirmation -------------------------------------------------------------

    /** The short confirmation window. Resolves nothing; Submit starts the run. */
    function confirm() {
      const c = st.ctx;
      const { a, el, course } = c;
      const type = /** @type {string} */ (st.type);
      const total = st.entries.reduce((n, e) => n + e.size, 0);
      const lines = st.text.trim().split('\n').map((l) => l.trim()).filter(Boolean);
      const shown = lines.slice(0, 3).map((l) => (l.length > 160 ? `${l.slice(0, 160)}…` : l));
      const url = S.normalizeUrl(st.url);
      const due = Gesso.time.toDate(a.dueAt);
      const row = (/** @type {string} */ dt, /** @type {any} */ dd) => h('div', { class: 'subx-sum__row' }, h('dt', null, dt), h('dd', null, dd));

      const cancelBtn = /** @type {HTMLButtonElement} */ (h('button', { class: 'btn', type: 'button', 'data-fkey': 'subx-confirm-cancel' }, 'Cancel'));
      const goBtn = /** @type {HTMLButtonElement} */ (h('button', { class: 'btn btn--primary', type: 'button', 'data-fkey': 'subx-confirm-go', 'aria-describedby': 'subx-confirm-hint' }, `Submit attempt ${el.attempt}`));
      const body = h('div', { class: 'subx-confirm' },
        h('dl', { class: 'subx-sum', id: 'subx-confirm-sum' },
          row('Assignment', `${a.name}${course.code ? ` · ${course.code}` : ''}`),
          row('Type', TYPE_NAME[type]),
          type === 'online_upload' && row(st.entries.length === 1 ? 'File' : `Files (${st.entries.length})`,
            h('div', null,
              h('ul', { class: 'subx-sum__files' }, st.entries.map((e) => h('li', null, h('span', { class: 'subx-sum__name' }, e.name), h('span', { class: 'faint tabular' }, S.fmtBytes(e.size))))),
              st.entries.length > 1 && h('span', { class: 'faint' }, `${S.fmtBytes(total)} in all`))),
          type === 'online_text_entry' && row('Text', h('div', null,
            h('blockquote', { class: 'subx-sum__text' }, shown.map((l) => h('span', null, l))),
            h('span', { class: 'faint' }, `${lines.length > 3 ? `First 3 of ${lines.length} lines · ` : ''}${words(st.text)} word${words(st.text) === 1 ? '' : 's'}`))),
          type === 'online_url' && row('Website', h('span', { class: 'subx-sum__url' }, url || st.url)),
          st.comment.trim() && row('Comment', st.comment.trim().length > 200 ? `${st.comment.trim().slice(0, 200)}…` : st.comment.trim()),
          row('Attempt', el.attemptsLeft != null ? `${el.attempt} of ${a.allowedAttempts}${el.attemptsLeft === 1 ? ' (your last)' : ` (${el.attemptsLeft - 1} left after this)`}` : `${el.attempt} (unlimited attempts)`)),
        el.late && h('p', { class: 'subx-confirm__warn' }, icon('alert', { size: 14 }), `Past due${due ? ` (${Gesso.time.dueLabel(due)})` : ''}: Canvas will mark this submission late.`),
        el.group && h('p', { class: 'subx-confirm__warn' }, icon('alert', { size: 14 }), 'Group assignment: this submits for your whole group.'),
        h('p', { class: 'faint subx-confirm__hint', id: 'subx-confirm-hint' }, 'Nothing is sent until you choose Submit. With the keyboard, Tab to it and press Space.'),
        h('div', { class: 'form__actions' }, h('span', { style: { flex: '1' } }), cancelBtn, goBtn));

      const dlg = Gesso.overlays.dialog({ title: 'Submit to Canvas?', body, class: 'dialog--narrow dialog--confirm', describedBy: 'subx-confirm-sum', initialFocus: cancelBtn });
      const openedAt = Date.now();
      cancelBtn.addEventListener('click', () => dlg.close());
      // A deliberate choice only: Enter never confirms, and a click within the first moment
      // (a double-click carried over from the page) doesn't either.
      goBtn.addEventListener('keydown', (e) => { if (e.key === 'Enter') { e.preventDefault(); e.stopPropagation(); } });
      goBtn.addEventListener('click', () => {
        if (Date.now() - openedAt < 350) return;
        dlg.close();
        start(true);
      });
      dlg.el.addEventListener('keydown', (e) => { if (e.key === 'Enter' && e.target === goBtn) { e.preventDefault(); e.stopPropagation(); } }, true);
    }

    // ---- running ------------------------------------------------------------------

    let renderQueued = 0;
    /** Progress events come fast: redraw at most every 100 ms (a timer, not rAF, which waits in hidden tabs). */
    const queueRender = () => { if (!renderQueued) renderQueued = setTimeout(() => { renderQueued = 0; sync(); }, 100); };

    /** Run the submission (after the confirmation, or from Retry). */
    async function start(fromConfirm = false) {
      if (busy() || !validity().ok) return;
      const c = st.ctx;
      const type = /** @type {string} */ (st.type);
      st.phase = 'running'; st.runType = type; st.runPhase = 'checking'; st.result = null;
      st.controller = new AbortController();
      st.cancellable = true;
      runStarted();
      const shadow = /** @type {any} */ (root.getRootNode());
      const hadFocus = fromConfirm || root.contains(shadow?.activeElement || null);
      sync();
      // After the confirmation has closed (and tried to give focus back to the now hidden Submit button).
      if (hadFocus) setTimeout(() => /** @type {HTMLElement|null} */ (progress.querySelector('[data-fkey="subx-run-status"]'))?.focus({ preventScroll: true }), 0);
      live.textContent = 'Submitting. Reading your current submission from Canvas.';
      const common = { courseId: courseId, assignmentId: aid, userId: c.userId, comment: st.comment, title: `${c.course.code ? `${c.course.code} ` : ''}${c.a.name}` };
      const onPhase = (/** @type {string} */ phase) => {
        st.runPhase = phase;
        if (phase === 'submitting') st.cancellable = false; // past the point of cancelling
        live.textContent = ({ checking: '', uploading: 'Uploading files.', submitting: 'Submitting to Canvas.', confirming: 'Checking that Canvas recorded it.' })[phase] || '';
        sync();
      };
      /** @type {any} */ let result;
      try {
        if (type === 'online_upload') {
          for (const e of st.entries) if (e.status === 'cancelled' || e.status === 'failed') { e.status = 'ready'; e.progress = 0; e.error = null; e.failedStep = null; }
          result = await S.submitFiles({ ...common, entries: st.entries }, { signal: st.controller.signal, onPhase: /** @type {any} */ (onPhase), onUpdate: queueRender });
        } else {
          result = await S.submit({ ...common, type: /** @type {any} */ (type), text: st.text, url: st.url }, /** @type {any} */ (onPhase), { signal: st.controller.signal });
        }
      } catch (err) {
        result = { ok: false, posted: true, message: `Something went wrong in Gesso: ${/** @type {any} */ (err)?.message || err}. Check in Canvas before submitting again.` };
        Gesso.log.error('Submission failed unexpectedly', err);
      } finally {
        runEnded();
      }
      finish(result);
    }

    function finish(/** @type {any} */ result) {
      clearTimeout(renderQueued); renderQueued = 0;
      st.controller = null;
      st.cancellable = false;
      st.result = result;
      const wasVisible = root.isConnected;
      if (result.ok) {
        st.phase = 'done';
        // Cleared after a successful submission.
        st.text = ''; st.url = ''; st.comment = ''; st.entries = []; st.urlTouched = false; st.space = null; st.spaceAsked = false;
        live.textContent = 'Submitted. Canvas recorded it.';
      } else {
        st.phase = 'error';
        live.textContent = '';
      }
      sync();
      if (wasVisible) setTimeout(() => /** @type {HTMLElement|null} */ (progress.querySelector('[data-fkey="subx-result"]'))?.focus({ preventScroll: true }), 0);
      else {
        // The page was left while it ran: say how it ended.
        const name = st.ctx?.a?.name || 'the assignment';
        Gesso.overlays.toast(result.ok ? `Submitted: ${name}` : result.cancelled ? `Submission cancelled: ${name}` : `Submission of ${name} didn’t finish. Open it to see why.`,
          { tone: result.ok ? 'ok' : 'danger', action: result.ok ? undefined : { label: 'Open', onClick: () => Gesso.router.go(`/courses/${courseId}/assignments/${aid}`) } });
      }
    }

    async function recheck() {
      const r = st.result;
      if (!r?.before && !r?.sent) return;
      st.phase = 'running'; st.runPhase = 'confirming'; st.cancellable = false;
      sync();
      finish(await S.recheck({ courseId, assignmentId: aid, userId: st.ctx.userId, before: r.before, sent: r.sent, title: st.ctx.a.name }));
    }

    /**
     * Call before the detail view rebuilds: moving this element into the new
     * tree takes focus out of it (it leaves the page for a moment), and the
     * view's own focus restore runs too late to see it. So remember the
     * focused control and its caret, and put them back once the new tree is
     * in place (a microtask: before any key press is handled).
     */
    function holdFocus() {
      const shadow = /** @type {any} */ (root.getRootNode());
      const active = /** @type {any} */ (shadow?.activeElement);
      if (!active || !root.contains(active)) return;
      let sel = null;
      try { sel = 'selectionStart' in active ? [active.selectionStart, active.selectionEnd] : null; } catch { /* not a text field */ }
      queueMicrotask(() => {
        if (!active.isConnected || shadow.activeElement === active) return;
        active.focus({ preventScroll: true });
        if (sel) { try { active.setSelectionRange(sel[0], sel[1]); } catch { /* not a text field */ } }
      });
    }

    return {
      el: root,
      busy,
      holdFocus,
      unsaved,
      cancelIfPossible() { if (busy() && st.cancellable) st.controller?.abort(); },
      /**
       * New data from the detail view (on every render).
       * @param {{ course: any, a: any, sub: any, userId: string, nativeUrl: string, settings: any, now: Date }} c
       */
      update(c) {
        const el = S.eligibility(c.a, c.sub, c.now, S.enabledTypes(c.settings));
        st.ctx = { ...c, el };
        sync();
      },
      /** Scroll to the section and put focus on its first control (the header's Submit button). */
      reveal() {
        const reduce = matchMedia('(prefers-reduced-motion: reduce)').matches;
        root.scrollIntoView({ block: 'start', behavior: reduce ? 'auto' : 'smooth' });
        const first = /** @type {HTMLElement|null} */ (root.querySelector('.subx-seg:not([hidden]) input:checked')
          || (st.type === 'online_upload' ? picker : st.type === 'online_text_entry' ? textArea : st.type === 'online_url' ? urlInput : root.querySelector('#subx-title')));
        first?.focus({ preventScroll: true });
      },
      /** For tests and #/debug. */
      state: () => st,
    };
  }

  Gesso.submitSection = { forAssignment, TYPE_NAME, unsavedWork, standDown };
})();
