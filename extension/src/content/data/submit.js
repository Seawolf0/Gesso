// @ts-check
/**
 * Text, website-URL and file-upload submissions from Gesso.
 * Media and annotations still go to Canvas.
 *
 * Settings → Submitting → "Submit from Gesso" has a switch per type, all off
 * by default (`enabledTypes`). All three types are verified with real Canvas
 * submissions.
 *
 * A submission is a logged run of time-limited steps (data/steps.js), so it
 * always ends, in success or in an error that names the step:
 *   read     GET my submission first (attempt + submitted_at before); if that
 *            fails, nothing is sent
 *   files    for each file: slot → send → confirm (data/upload.js), one at a
 *            time, with one automatic retry on a passing failure (network,
 *            stall, 5xx, timeout) using a fresh slot. Uploaded files keep
 *            their ids, so retrying after a failure re-sends only the failures.
 *   submit   one POST (never retried automatically: a timeout or 5xx may
 *            still have been recorded, and a retry would be a second attempt)
 *   verify   GET it again and compare: a newer submitted_at (or a higher
 *            attempt), the type sent, and the same text (as plain text, since
 *            Canvas sanitizes HTML), URL (normalized, since Canvas adds
 *            http://) or files (by id, or name and size)
 * The re-read happens even when the POST failed or timed out, so Gesso never
 * says it failed when Canvas recorded it, and never says "Submitted" unless
 * Canvas shows it. Results say whether Canvas may have it (`posted`).
 *
 * Top half pure (unit-tested), bottom half I/O.
 */
(() => {
  const SUPPORTED = /** @type {const} */ (['online_upload', 'online_text_entry', 'online_url']);

  /**
   * The submission types these settings turn on (Settings → Submitting).
   * @param {any} settings @returns {Set<string>}
   */
  function enabledTypes(settings) {
    const on = new Set();
    if (settings?.submitFiles) on.add('online_upload');
    if (settings?.submitText) on.add('online_text_entry');
    if (settings?.submitUrl) on.add('online_url');
    return on;
  }

  // ---------------------------------------------------------------------------
  // Pure helpers
  // ---------------------------------------------------------------------------

  /**
   * Can this assignment take a submission from Gesso right now?
   * @param {any} a  assignment detail (normalize.assignmentDetail)
   * @param {any} sub  submission detail, or null
   * @param {Date} [now]
   * @param {Set<string>|null} [enabled]  types switched on in Settings (enabledTypes); null = all supported
   * @returns {{ ok: boolean, types: string[], reason: string|null, attempt: number, attemptsLeft: number|null, late: boolean, group: boolean }}
   */
  function eligibility(a, sub, now = new Date(), enabled = null) {
    const allowed = a?.submissionTypes || [];
    const types = SUPPORTED.filter((t) => allowed.includes(t) && (!enabled || enabled.has(t)));
    const used = sub?.attempt ?? a?.submission?.attempt ?? 0;
    const limited = a?.allowedAttempts != null && a.allowedAttempts > 0;
    const base = { types, attempt: used + 1, attemptsLeft: limited ? Math.max(0, a.allowedAttempts - used) : null,
      late: !!(a?.dueAt && Date.parse(a.dueAt) < now.getTime()), group: !!a?.groupAssignment };
    const no = (/** @type {string} */ reason) => ({ ...base, ok: false, reason });
    if (!a || a.layout !== 'assignment') return no('Only regular assignments can be submitted here.');
    if (!types.length) {
      const supported = (a?.submissionTypes || []).some((/** @type {string} */ t) => /** @type {readonly string[]} */ (SUPPORTED).includes(t));
      return no(supported ? 'Submitting this kind of work from Gesso is turned off in Settings.' : 'This assignment takes a kind of submission Gesso can’t send (media or annotation).');
    }
    if (a.locked) return no('This assignment is locked.');
    if (a.unlockAt && Date.parse(a.unlockAt) > now.getTime()) return no('This assignment isn’t open yet.');
    if (a.lockAt && Date.parse(a.lockAt) <= now.getTime()) return no('This assignment is closed for submissions.');
    if (limited && used >= a.allowedAttempts) return no('No attempts left.');
    return { ...base, ok: true, reason: null };
  }

  const ESC = /** @type {Record<string, string>} */ ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' });
  /** Plain text → a safe HTML snippet: blank lines make paragraphs, single newlines <br>. */
  function textToHtml(/** @type {string} */ text) {
    return String(text).trim().split(/\n\s*\n/).map((p) =>
      `<p>${p.replace(/[&<>"']/g, (c) => ESC[c]).replace(/\n/g, '<br>')}</p>`).join('');
  }

  /** Visible text of an HTML snippet, whitespace collapsed (for comparing what Canvas stored). */
  function plainText(/** @type {string|null|undefined} */ html) {
    if (!html) return '';
    const doc = new DOMParser().parseFromString(`<body>${html.replace(/<br\s*\/?>/gi, '\n').replace(/<\/p>/gi, '</p>\n')}</body>`, 'text/html');
    return (doc.body.textContent || '').replace(/\s+/g, ' ').trim();
  }

  /** A URL as Canvas will store it: http(s) only, no scheme → http, host lowercased, no lone trailing slash. */
  function normalizeUrl(/** @type {string} */ raw) {
    const s = String(raw || '').trim();
    if (!s) return null;
    const withScheme = /^[a-z][a-z0-9+.-]*:/i.test(s) ? s : `http://${s}`;
    let u;
    try { u = new URL(withScheme); } catch { return null; }
    if (u.protocol !== 'http:' && u.protocol !== 'https:') return null;
    if (!u.hostname.includes('.') && u.hostname !== 'localhost') return null;
    const href = u.href;
    return u.pathname === '/' && !u.search && !u.hash ? href.replace(/\/$/, '') : href;
  }

  /** Lowercased extension without the dot ('' if none). */
  const extOf = (/** @type {string} */ name) => { const m = /\.([^./\\]+)$/.exec(name || ''); return m ? m[1].toLowerCase() : ''; };

  /**
   * Check files before anything is uploaded.
   * @param {{ name: string, size: number }[]} files
   * @param {{ allowedExtensions?: string[] }} a
   * @param {{ quota?: number|null, used?: number|null }} [space]
   * @returns {{ ok: boolean, problems: string[], perFile: (string|null)[] }}
   */
  function checkFiles(files, a, space = {}) {
    const allowed = (a.allowedExtensions || []).map((x) => String(x).toLowerCase().replace(/^\./, '')).filter(Boolean);
    const perFile = files.map((f) => {
      if (!f.size) return 'This file is empty.';
      if (allowed.length && !allowed.includes(extOf(f.name))) return `Not an allowed type. Allowed: ${allowed.map((x) => `.${x}`).join(', ')}.`;
      return null;
    });
    const problems = [];
    if (!files.length) problems.push('Choose at least one file.');
    if (perFile.some(Boolean)) problems.push('Some files can’t be submitted (see the list).');
    const names = files.map((f) => f.name);
    if (new Set(names).size !== names.length) problems.push('Two files have the same name. Rename one first.');
    const total = files.reduce((n, f) => n + (f.size || 0), 0);
    if (space.quota != null && space.used != null && space.used + total > space.quota) {
      problems.push(`Not enough space in your Canvas files: ${fmtBytes(space.quota - space.used)} free, these files total ${fmtBytes(total)}.`);
    }
    return { ok: problems.length === 0, problems, perFile };
  }
  const fmtBytes = (/** @type {number} */ n) => (n >= 1e9 ? `${(n / 1e9).toFixed(1)} GB` : n >= 1e6 ? `${(n / 1e6).toFixed(1)} MB` : n >= 1e3 ? `${Math.round(n / 1e3)} KB` : `${n} byte${n === 1 ? '' : 's'}`);

  /**
   * Are the recorded attachments exactly the uploaded files? By id, or (if
   * Canvas copied them under new ids) by name and size.
   * @param {any[]} attachments @param {{ id: string, name: string, size: number }[]} sent
   */
  function sameFiles(attachments, sent) {
    const att = (attachments || []).map((x) => ({ id: String(x.id), name: x.display_name || x.filename, size: x.size }));
    if (att.length !== sent.length) return false;
    const ids = new Set(att.map((x) => x.id));
    if (sent.every((f) => ids.has(String(f.id)))) return true;
    const key = (/** @type {{ name: string, size: number }} */ x) => `${x.name}\u0000${x.size}`;
    const left = att.map(key).sort();
    return sent.map(key).sort().every((k, i) => k === left[i]);
  }

  /**
   * Did Canvas record what we sent?
   * @param {any} before  raw submission before the POST (or null)
   * @param {any} after   raw submission after
   * @param {{ type: string, text?: string, url?: string, files?: { id: string, name: string, size: number }[] }} sent
   * @returns {{ ok: boolean, problems: string[] }}
   */
  function confirmRecorded(before, after, sent) {
    const problems = [];
    if (!after?.submitted_at) problems.push('Canvas shows no submission time.');
    else {
      const newer = !before?.submitted_at || Date.parse(after.submitted_at) > Date.parse(before.submitted_at);
      const nextAttempt = (after.attempt ?? 0) > (before?.attempt ?? 0);
      if (!newer && !nextAttempt) problems.push(`Canvas still shows the previous submission (attempt ${before?.attempt ?? 0}, ${before?.submitted_at}).`);
    }
    if (after?.submission_type !== sent.type) problems.push(`Canvas recorded type ${JSON.stringify(after?.submission_type ?? null)}, not ${sent.type}.`);
    if (sent.type === 'online_text_entry' && plainText(after?.body) !== plainText(textToHtml(sent.text || ''))) {
      problems.push('The text Canvas stored doesn’t match what was sent.');
    }
    if (sent.type === 'online_url' && normalizeUrl(after?.url || '') !== normalizeUrl(sent.url || '')) {
      problems.push(`Canvas stored the URL ${JSON.stringify(after?.url ?? null)}.`);
    }
    if (sent.type === 'online_upload' && !sameFiles(after?.attachments, sent.files || [])) {
      const got = (after?.attachments || []).map((/** @type {any} */ x) => x.display_name || x.filename).join(', ') || 'none';
      problems.push(`Canvas shows different files on the submission (${got}).`);
    }
    return { ok: problems.length === 0, problems };
  }

  // ---------------------------------------------------------------------------
  // I/O
  // ---------------------------------------------------------------------------

  const S = () => Gesso.steps;
  const T = () => Gesso.steps.TIMING;

  /** Assignments with a submission run in progress (`course:assignment`): one at a time each. */
  const active = new Set();

  /**
   * @typedef {{ file: File|Blob, name: string, size: number,
   *   status: 'ready'|'queued'|'uploading'|'retrying'|'done'|'failed'|'cancelled',
   *   stage: null|'slot'|'sending'|'server'|'confirm', progress: number,
   *   id: string|null, error: string|null, failedStep: string|null }} FileEntry
   * `ready`: picked, not part of a run yet. `queued`: in a run, waiting its turn.
   */

  /** A list entry per picked file. */
  const entryFor = (/** @type {File} */ f) => /** @type {FileEntry} */ ({ file: f, name: f.name, size: f.size, status: 'ready', stage: null, progress: 0, id: null, error: null, failedStep: null });

  /**
   * @typedef {{ ok: true, after: any, recovered?: boolean, runId: string }
   *   | { ok: false, posted: boolean, message: string, problems?: string[], stage?: 'busy'|'read'|'upload'|'submit'|'verify',
   *       step?: string, cancelled?: boolean, before?: any, sent?: any, runId?: string }} SubmitResult
   * `posted`: Canvas may have the submission (check before submitting again).
   * `recovered`: the POST failed or timed out, but the re-read shows Canvas recorded it.
   */

  /** Common start of a run: the one-at-a-time guard, the logged run, the "before" read. */
  function begin(/** @type {{ courseId: string, assignmentId: string, title?: string }} */ o, /** @type {any} */ meta, /** @type {AbortSignal|undefined} */ signal) {
    const key = `${o.courseId}:${o.assignmentId}`;
    if (active.has(key)) return null;
    active.add(key);
    const run = S().createRun('submission', { title: o.title || `Assignment ${o.assignmentId}`, courseId: o.courseId, assignmentId: o.assignmentId, ...meta }, { signal });
    return { key, run };
  }

  /** Read the current submission as the `read` step. */
  function readBefore(/** @type {Gesso.steps.Run} */ run, /** @type {{ courseId: string, assignmentId: string, userId: string }} */ o) {
    return run.step('read', 'Read your current submission from Canvas', async (signal, ctx) => {
      const sub = await Gesso.api.canvas.getMySubmission(o.courseId, o.assignmentId, o.userId, { signal });
      ctx.log(`Canvas shows attempt ${sub?.attempt ?? 0}${sub?.submitted_at ? `, submitted ${sub.submitted_at}` : ', nothing submitted yet'}`);
      return sub;
    }, { ms: T().readMs, timeoutMessage: (ms) => `Canvas didn’t answer within ${S().fmtDuration(ms)} when Gesso read your current submission.` });
  }

  const readFailed = (/** @type {any} */ err) => ({ ok: /** @type {false} */ (false), posted: false, stage: /** @type {'read'} */ ('read'), step: 'read',
    message: `Couldn’t read your current submission from Canvas, so nothing was sent: ${err?.message || err}` });

  /** Is `after` a newer submission than `before`? */
  const isNewer = (/** @type {any} */ before, /** @type {any} */ after) => !!after?.submitted_at && (
    !before?.submitted_at || Date.parse(after.submitted_at) > Date.parse(before.submitted_at) || (after.attempt ?? 0) > (before?.attempt ?? 0));

  /**
   * Re-read the submission and compare it with what was sent.
   * @returns {Promise<{ state: 'recorded'|'absent'|'mismatch'|'unreadable', after: any, problems: string[] }>}
   *   absent: Canvas shows the previous submission; mismatch: a newer one that isn't ours.
   */
  async function verify(/** @type {Gesso.steps.Run} */ run, /** @type {any} */ o, /** @type {any} */ before, /** @type {any} */ sent, tries = T().verifyTries) {
    /** @type {any} */ let after = null;
    /** @type {any} */ let lastErr = null;
    let check = { ok: false, problems: /** @type {string[]} */ ([]) };
    for (let i = 0; i < tries; i++) {
      if (i) await S().sleep(T().verifyGapMs).catch(() => {});
      try {
        const got = await run.step('verify', `Check that Canvas recorded it${tries > 1 ? ` (read ${i + 1} of ${tries})` : ''}`, async (signal, ctx) => {
          const sub = await Gesso.api.canvas.getMySubmission(o.courseId, o.assignmentId, o.userId, { signal });
          ctx.log(`Canvas shows attempt ${sub?.attempt ?? 0}, ${sub?.submission_type || 'no type'}, submitted ${sub?.submitted_at || 'never'}`);
          return sub;
        }, { ms: T().readMs, timeoutMessage: (ms) => `Canvas didn’t answer the re-read within ${S().fmtDuration(ms)}.` });
        after = got;
        lastErr = null;
        check = confirmRecorded(before, after, sent);
        if (check.ok) { run.log('verify', 'ok', 'Canvas shows exactly what was sent.'); return { state: 'recorded', after, problems: [] }; }
        run.log('verify', 'info', `Not confirmed yet: ${check.problems.join(' ')}`);
      } catch (err) {
        lastErr = err;
      }
    }
    if (!after) return { state: 'unreadable', after: null, problems: [`Couldn’t re-read the submission: ${lastErr?.message || lastErr}`] };
    return { state: isNewer(before, after) ? 'mismatch' : 'absent', after, problems: check.problems };
  }

  /**
   * POST the submission, then re-read it whatever the POST said.
   * @returns {Promise<SubmitResult>}
   */
  async function submitAndVerify(/** @type {Gesso.steps.Run} */ run, /** @type {any} */ o, /** @type {any} */ before, /** @type {any} */ body, /** @type {any} */ sent, /** @type {(p: string) => void} */ onPhase) {
    /** @type {any} */ let postError = null;
    onPhase('submitting');
    try {
      await run.step('submit', 'Submit to Canvas', async (signal, ctx) => {
        const r = await Gesso.api.canvas.submitAssignment(o.courseId, o.assignmentId, body, { signal });
        ctx.log(`Canvas answered: attempt ${r?.attempt ?? '?'}, ${r?.workflow_state || 'no state'}`);
        return r;
      }, { ms: T().submitMs, timeoutMessage: (ms) => `Canvas didn’t answer the submission within ${S().fmtDuration(ms)}.` });
    } catch (err) {
      postError = err;
    }
    onPhase('confirming');
    // A 4xx is a clear "no" from Canvas: one re-read is enough. Otherwise allow for lag.
    const definiteNo = postError && postError.status >= 400 && postError.status < 500;
    const v = await verify(run, o, before, sent, definiteNo ? 1 : T().verifyTries);
    if (v.state === 'recorded') {
      applyToStore(o.courseId, o.assignmentId, v.after);
      if (postError) run.log('verify', 'info', 'The submission request failed, but Canvas recorded it anyway.');
      run.end('ok', `attempt ${v.after?.attempt ?? '?'}`);
      return { ok: true, after: v.after, recovered: !!postError, runId: run.id };
    }
    if (postError) {
      if (v.state === 'absent') {
        run.end('failed', 'not recorded');
        return { ok: false, posted: false, stage: 'submit', step: 'submit', runId: run.id, before, sent,
          message: `${postError.status >= 400 && postError.status < 500 ? 'Canvas didn’t accept the submission' : 'The submission didn’t go through'}: ${postError.message} Canvas shows no new attempt (checked again just now), so nothing was submitted.` };
      }
      run.end('unconfirmed', v.state);
      return { ok: false, posted: true, stage: 'submit', step: 'submit', runId: run.id, before, sent,
        message: `The submission didn’t get a clear answer (${postError.message}), and Gesso couldn’t confirm whether Canvas recorded it.`, problems: v.problems };
    }
    run.end('unconfirmed', v.state);
    return { ok: false, posted: true, stage: 'verify', step: 'verify', runId: run.id, before, sent,
      message: 'Canvas accepted the request, but the submission it shows doesn’t confirm it.', problems: v.problems };
  }

  /**
   * Submit text or a URL, then confirm Canvas recorded it.
   * @param {{ courseId: string, assignmentId: string, userId: string, type: 'online_text_entry'|'online_url', text?: string, url?: string, comment?: string, title?: string }} o
   * @param {(phase: 'checking'|'submitting'|'confirming') => void} [onPhase]
   * @param {{ signal?: AbortSignal }} [opts]  cancels until the POST starts
   * @returns {Promise<SubmitResult>}
   */
  async function submit(o, onPhase = () => {}, { signal } = {}) {
    const started = begin(o, { type: o.type }, signal);
    if (!started) return { ok: false, posted: false, stage: 'busy', message: 'A submission for this assignment is already running.' };
    const { key, run } = started;
    try {
      onPhase('checking');
      /** @type {any} */ let before;
      try { before = await readBefore(run, o); } catch (err) {
        if (S().isAbort(err)) { run.end('cancelled'); return { ok: false, posted: false, cancelled: true, message: 'Cancelled. Nothing was submitted.', runId: run.id }; }
        run.end('failed', 'read'); return { ...readFailed(err), runId: run.id };
      }
      if (run.signal.aborted) { run.end('cancelled'); return { ok: false, posted: false, cancelled: true, message: 'Cancelled. Nothing was submitted.', runId: run.id }; }
      /** @type {any} */
      const body = { submission: o.type === 'online_text_entry' ? { submission_type: o.type, body: textToHtml(o.text || '') } : { submission_type: o.type, url: normalizeUrl(o.url || '') || o.url } };
      if (o.comment && o.comment.trim()) body.comment = { text_comment: o.comment.trim() };
      return await submitAndVerify(run, o, before, body, { type: o.type, text: o.text, url: o.url }, /** @type {any} */ (onPhase));
    } finally {
      active.delete(key);
    }
  }

  /**
   * Upload the files that aren't uploaded yet, then submit them all and
   * confirm. `entries` are updated in place (call again to retry: done files
   * are skipped). When it returns, no entry is left `queued`, `uploading` or
   * `retrying`.
   * @param {{ courseId: string, assignmentId: string, userId: string, entries: FileEntry[], comment?: string, title?: string }} o
   * @param {{ onPhase?: (phase: 'checking'|'uploading'|'submitting'|'confirming') => void, onUpdate?: () => void, signal?: AbortSignal }} [hooks]
   *   `signal` cancels until the submission POST starts (Canvas has nothing by then).
   * @returns {Promise<SubmitResult>}
   */
  async function submitFiles(o, { onPhase = () => {}, onUpdate = () => {}, signal } = {}) {
    const { entries } = o;
    const started = begin(o, { type: 'online_upload', files: entries.map((e) => ({ name: e.name, size: e.size })) }, signal);
    if (!started) return { ok: false, posted: false, stage: 'busy', message: 'A submission for this assignment is already running.' };
    const { key, run } = started;
    const cancelledResult = () => {
      for (const e of entries) if (e.status !== 'done' && e.status !== 'failed') { e.status = 'cancelled'; e.stage = null; e.progress = 0; }
      onUpdate();
      run.end('cancelled');
      return { ok: /** @type {false} */ (false), posted: false, cancelled: true, message: 'Cancelled. Nothing was submitted.', runId: run.id };
    };
    try {
      for (const e of entries) if (e.status !== 'done' || !e.id) { e.status = 'queued'; e.stage = null; e.progress = 0; e.error = null; e.failedStep = null; }
      onUpdate();
      onPhase('checking');
      /** @type {any} */ let before;
      try { before = await readBefore(run, o); } catch (err) {
        if (S().isAbort(err)) return cancelledResult();
        for (const e of entries) if (e.status === 'queued') e.status = 'ready'; // never started
        onUpdate();
        run.end('failed', 'read');
        return { ...readFailed(err), runId: run.id };
      }

      onPhase('uploading');
      for (const e of entries) {
        if (e.status === 'done' && e.id) continue;
        if (run.signal.aborted) break;
        for (let attempt = 0; attempt < 2; attempt++) {
          e.status = 'uploading'; e.stage = 'slot'; e.progress = 0; e.error = null; e.failedStep = null; onUpdate();
          try {
            const r = await Gesso.upload.uploadForSubmission(run, o.courseId, o.assignmentId, e.file, e.name, {
              onProgress: (loaded, total) => { e.progress = total ? loaded / total : 0; onUpdate(); },
              onStage: (stage) => { e.stage = stage; if (stage !== 'slot' && stage !== 'sending') e.progress = 1; onUpdate(); },
            });
            if (Number(r.file.size) !== e.size) throw new Gesso.steps.StepError(`Canvas stored ${r.file.size} bytes of ${e.name}, but the file has ${e.size}.`, { step: 'confirm', label: `Confirm ${e.name}`, file: e.name });
            e.id = String(r.file.id); e.status = 'done'; e.stage = null; e.progress = 1; onUpdate();
            break;
          } catch (err) {
            const x = /** @type {any} */ (err);
            if (S().isAbort(x) || run.signal.aborted) break;
            e.error = x?.message || String(err);
            e.failedStep = x?.step || null;
            e.stage = null;
            if (x?.transient && attempt === 0) {
              e.status = 'retrying'; onUpdate();
              run.log(x?.step || 'upload', 'info', `Retrying ${e.name} once with a fresh upload slot.`);
              try { await S().sleep(T().retryDelayMs, run.signal); } catch { break; }
              continue;
            }
            e.status = 'failed'; onUpdate();
            break;
          }
        }
        if (run.signal.aborted) break;
      }
      if (run.signal.aborted) return cancelledResult();
      const failed = entries.filter((e) => e.status !== 'done' || !e.id);
      if (failed.length) {
        for (const e of failed) if (e.status !== 'failed') { e.status = 'failed'; e.error ||= 'Not uploaded.'; }
        onUpdate();
        run.end('failed', `${failed.length} file(s) not uploaded`);
        return { ok: false, posted: false, stage: 'upload', step: failed[0].failedStep || 'upload', runId: run.id,
          message: `${failed.length} of ${entries.length} file${entries.length === 1 ? '' : 's'} didn’t upload. Nothing was submitted.`,
          problems: failed.map((e) => `${e.name}: ${e.error || 'not uploaded'}`) };
      }

      /** @type {any} */
      const body = { submission: { submission_type: 'online_upload', file_ids: entries.map((e) => e.id) } };
      if (o.comment && o.comment.trim()) body.comment = { text_comment: o.comment.trim() };
      const sent = { type: 'online_upload', files: entries.map((e) => ({ id: /** @type {string} */ (e.id), name: e.name, size: e.size })) };
      return await submitAndVerify(run, o, before, body, sent, /** @type {any} */ (onPhase));
    } finally {
      // Whatever happened, nothing is left looking busy.
      let changed = false;
      for (const e of entries) {
        if (e.status === 'queued' || e.status === 'uploading' || e.status === 'retrying') { e.status = 'failed'; e.stage = null; e.error ||= 'Stopped before it finished.'; changed = true; }
      }
      if (changed) onUpdate();
      active.delete(key);
    }
  }

  /**
   * "Check again" after an unconfirmed submission: re-read and compare with
   * what was sent, as its own logged run.
   * @param {{ courseId: string, assignmentId: string, userId: string, before: any, sent: any, title?: string }} o
   * @returns {Promise<SubmitResult>}
   */
  async function recheck(o) {
    const started = begin(o, { recheck: true, type: o.sent?.type }, undefined);
    if (!started) return { ok: false, posted: true, stage: 'busy', message: 'A submission for this assignment is already running.' };
    const { key, run } = started;
    try {
      const v = await verify(run, o, o.before, o.sent, 1);
      if (v.state === 'recorded') { applyToStore(o.courseId, o.assignmentId, v.after); run.end('ok'); return { ok: true, after: v.after, recovered: true, runId: run.id }; }
      if (v.state === 'absent') { run.end('failed', 'not recorded'); return { ok: false, posted: false, stage: 'verify', step: 'verify', runId: run.id, before: o.before, sent: o.sent, message: 'Canvas still shows your previous submission, so this one wasn’t recorded. You can submit again.' }; }
      run.end('unconfirmed', v.state);
      return { ok: false, posted: true, stage: 'verify', step: 'verify', runId: run.id, before: o.before, sent: o.sent, message: 'Gesso still can’t confirm what Canvas recorded.', problems: v.problems };
    } finally {
      active.delete(key);
    }
  }

  /** Is a submission for this assignment running now? */
  const isRunning = (/** @type {string} */ courseId, /** @type {string} */ assignmentId) => active.has(`${courseId}:${assignmentId}`);

  /** Free space in the user's Canvas files, or nulls if Canvas won't say (or takes too long). */
  async function filesSpace() {
    const ctrl = new AbortController();
    const timer = setTimeout(() => ctrl.abort(), T().spaceMs);
    try {
      const q = await Gesso.api.client.get('/api/v1/users/self/files/quota', undefined, { signal: ctrl.signal });
      return { quota: q?.quota ?? null, used: q?.quota_used ?? null };
    } catch {
      return { quota: null, used: null };
    } finally {
      clearTimeout(timer);
    }
  }

  /** Show the new submission everywhere: the detail view refetches; the synced summary updates now. */
  function applyToStore(/** @type {string} */ courseId, /** @type {string} */ aid, /** @type {any} */ raw) {
    Gesso.resources.invalidate(`assignment:${courseId}:${aid}`);
    const s = Gesso.store.get();
    const cw = s.data.coursework?.[courseId];
    if (!cw) return;
    const N = Gesso.normalize;
    const assignments = cw.assignments.map((/** @type {any} */ a) => {
      if (a.id !== aid) return a;
      const submission = N.submission(raw);
      return { ...a, submission, status: N.deriveStatus(submission, a.submissionTypes) };
    });
    const coursework = { ...s.data.coursework, [courseId]: { ...cw, assignments } };
    Gesso.store.set({ data: { coursework } });
    Gesso.cache.save({ coursework }, s.meta);
  }

  Gesso.submit = { SUPPORTED, enabledTypes, eligibility, textToHtml, plainText, normalizeUrl, confirmRecorded, submit, extOf, checkFiles, sameFiles, entryFor, submitFiles, recheck, isRunning, filesSpace, fmtBytes };
})();
