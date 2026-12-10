// @ts-check
/**
 * File uploads: Canvas's three-step flow, for assignment submissions
 * (`uploadForSubmission`) and the #/debug upload test to personal Files
 * (`uploadToMyFiles`, `selfTest`).
 *
 * Canvas's three-step upload (File Uploads API, checked 2026-11-20 and 2026-12-10):
 *   1. POST …/files { name, size, content_type, … } → { upload_url,
 *      upload_params }. Canvas creates the file "pending", with no content.
 *      The signature is valid for 30 minutes.
 *   2. POST multipart to upload_url: every upload_params field unchanged,
 *      then `file` LAST. No Authorization header. The answer is a 3XX to a
 *      Canvas `Location`, or a 201 (with the file JSON or a `Location`).
 *   3. GET that Location with the normal session → the file JSON.
 * A progress object (polled at /api/v1/progress/:id) only belongs to uploads
 * from a web address, which Gesso doesn't do.
 *
 * Every way the step-2 answer can come back is handled, in order:
 *   a. the body is the file JSON (has `id`)
 *   b. a readable Location header, or a `location` in the body → GET it
 *   c. neither readable → find the file by name in the target folder
 * A file Canvas still lists as `upload_status: "pending"` is checked again
 * until it isn't (or step 3's time runs out).
 *
 * Live result (ELMS, 2026-11-20): upload host
 * inst-fs-iad-prod.inscloudgate.net. The direct POST from the page works
 * (CORS allowed), and the 201 body is the file JSON (path a). Step 1 also
 * returns `file_param: "file"`, which is used as the field name.
 *
 * Each step is a logged, time-limited step of a run (data/steps.js), so an
 * upload can't hang: step 1 and 3 have limits, and step 2 fails when no
 * progress arrives for a while or the storage server doesn't answer after the
 * last byte. Transport is XMLHttpRequest (fetch can't report upload progress).
 * The #/debug test uses this same path, and can simulate each stall.
 */
(() => {
  const TEST_FOLDER = 'Gesso upload test';

  class UploadError extends Error {
    /** @param {string} message @param {{ stage: string, raw?: any }} info */
    constructor(message, { stage, raw }) {
      super(message);
      this.name = 'UploadError';
      this.stage = stage;
      this.raw = raw;
    }
  }

  /** SHA-256 of a Blob/ArrayBuffer as hex (crypto.subtle; the page is https). */
  async function sha256(/** @type {Blob|ArrayBuffer} */ data) {
    const buf = data instanceof Blob ? await data.arrayBuffer() : data;
    const hash = await crypto.subtle.digest('SHA-256', buf);
    return [...new Uint8Array(hash)].map((b) => b.toString(16).padStart(2, '0')).join('');
  }

  /**
   * Multipart POST with progress, cancel and stall detection (XMLHttpRequest).
   * It always ends, in one of five ways:
   *   - resolves with the answer, for any HTTP status
   *   - rejects kind 'network' on a network or CORS failure
   *   - rejects with name 'AbortError' when `signal` aborts
   *   - rejects kind 'stall' when no upload progress arrives for `stallMs`
   *     while bytes remain. If the browser never reports progress at all, the
   *     limit grows with the file (stallMs + size ÷ minBytesPerSec), so a slow
   *     but working upload isn't cut short.
   *   - rejects kind 'server' when, after the last byte, the storage server
   *     doesn't answer within `serverMs`
   * XHR's own `timeout` isn't used: it counts from the start, so a big file
   * on a slow line would hit it while still uploading fine.
   * @param {string} url @param {FormData} form
   * @param {{ withCredentials: boolean, size?: number, onProgress?: (loaded: number, total: number) => void, onSent?: () => void, signal?: AbortSignal, timing?: typeof Gesso.steps.TIMING }} o
   * @returns {Promise<{ status: number, text: string, location: string|null, finalUrl: string, redirected: boolean, sawProgress: boolean }>}
   */
  function postMultipart(url, form, { withCredentials, size = 0, onProgress, onSent, signal, timing = Gesso.steps.TIMING }) {
    return new Promise((resolve, reject) => {
      if (signal?.aborted) { reject(Object.assign(new Error('Cancelled'), { name: 'AbortError' })); return; }
      const xhr = new XMLHttpRequest();
      let ended = false;
      let timer = 0;
      let sawProgress = false;
      let lastLoaded = 0;
      let total = size;
      let sent = false;
      const finish = (/** @type {() => void} */ fn) => {
        if (ended) return;
        ended = true;
        clearTimeout(timer);
        signal?.removeEventListener('abort', onAbort);
        fn();
      };
      const pct = () => (total ? Math.round((lastLoaded / total) * 100) : 0);
      const fail = (/** @type {'stall'|'server'} */ kind, /** @type {number} */ ms) => finish(() => {
        try { xhr.abort(); } catch { /* already done */ }
        reject(Object.assign(new Error(kind === 'server'
          ? `the storage server didn’t answer within ${Gesso.steps.fmtDuration(ms)} after the last byte`
          : sawProgress ? `no progress for ${Gesso.steps.fmtDuration(ms)} (stuck at ${pct()}%)` : `no progress at all in ${Gesso.steps.fmtDuration(ms)}`), { kind, loaded: lastLoaded, total, sawProgress }));
      });
      const arm = (/** @type {number} */ ms, /** @type {'stall'|'server'} */ kind) => { clearTimeout(timer); timer = setTimeout(() => fail(kind, ms), ms); };
      const markSent = () => {
        if (sent || ended) return;
        sent = true;
        onSent?.();
        arm(timing.serverMs, 'server');
      };
      const onAbort = () => finish(() => { try { xhr.abort(); } catch { /* done */ } reject(Object.assign(new Error('Cancelled'), { name: 'AbortError' })); });

      xhr.open('POST', url);
      xhr.withCredentials = withCredentials;
      // Upload listeners make this a CORS-preflighted request; the storage server allows it (verified live with progress, 2026-11-24).
      xhr.upload.onprogress = (e) => {
        if (ended) return;
        if (e.lengthComputable && e.total) total = e.total;
        if (e.loaded > lastLoaded || !sawProgress) {
          sawProgress = sawProgress || e.loaded > 0;
          lastLoaded = Math.max(lastLoaded, e.loaded);
          if (e.lengthComputable) onProgress?.(e.loaded, e.total);
          if (total && lastLoaded >= total) { markSent(); return; }
          if (!sent) arm(timing.stallMs, 'stall'); // progress: the stall clock starts again
        }
      };
      xhr.upload.onload = markSent; // every byte is out; now the server's answer
      xhr.onload = () => finish(() => resolve({ status: xhr.status, text: xhr.responseText || '', location: xhr.getResponseHeader('Location'), finalUrl: xhr.responseURL || url, redirected: !!xhr.responseURL && xhr.responseURL !== url, sawProgress }));
      xhr.onerror = () => finish(() => reject(Object.assign(new Error('Load failed'), { kind: 'network' })));
      xhr.ontimeout = () => finish(() => reject(Object.assign(new Error('Timed out'), { kind: 'network' })));
      xhr.onabort = () => finish(() => reject(Object.assign(new Error('Cancelled'), { name: 'AbortError' })));
      signal?.addEventListener('abort', onAbort, { once: true });
      arm(timing.stallMs + Math.ceil((size / Math.max(1, timing.minBytesPerSec)) * 1000), 'stall');
      xhr.send(form);
    });
  }

  /** A promise that never settles on its own, only on abort (the #/debug stall simulations). */
  const never = (/** @type {AbortSignal} */ signal) => new Promise((_, reject) => {
    signal.addEventListener('abort', () => reject(Object.assign(new Error('Cancelled'), { name: 'AbortError' })), { once: true });
  });

  /** Canvas's file JSON says the upload isn't finished yet. */
  const isPending = (/** @type {any} */ file) => file?.upload_status === 'pending';

  /**
   * Steps 2 and 3 for a step-1 answer, as logged steps of `run`: send the
   * file (stall-checked), then confirm it with Canvas. Returns the file JSON
   * and how it was obtained.
   * @param {Gesso.steps.Run} run
   * @param {{ upload_url: string, upload_params: Record<string, string>, file_param?: string }} slot
   * @param {Blob} blob @param {string} name
   * @param {{ findByName?: (signal: AbortSignal) => Promise<any|null>, onProgress?: (loaded: number, total: number) => void, onStage?: (stage: 'sending'|'server'|'confirm') => void, onFile?: (file: any) => void, timing?: typeof Gesso.steps.TIMING, simulate?: string|null }} [opts]
   *   `onFile` hears the file JSON as soon as Canvas names the file (before
   *   any "pending" wait), so a caller can clean up a file that never finished.
   */
  async function sendAndConfirm(run, slot, blob, name, { findByName, onProgress, onStage, onFile, timing = Gesso.steps.TIMING, simulate = null } = {}) {
    if (!slot?.upload_url || typeof slot.upload_params !== 'object') {
      const viaProgress = slot && /** @type {any} */ (slot).progress?.url;
      throw new UploadError(viaProgress
        ? 'Canvas answered the upload-slot request with a progress link and no upload address. That answer is only meant for uploads from a web address, so Gesso stopped here.'
        : 'Canvas returned no upload_url / upload_params.', { stage: 'prepare', raw: slot });
    }
    const host = (() => { try { return new URL(slot.upload_url).host; } catch { return 'the storage server'; } })();
    const sameOrigin = new URL(slot.upload_url, Gesso.config.canvasOrigin).origin === Gesso.config.canvasOrigin;
    // The whole-step backstop sits above the transport's own stall/server limits.
    const ceiling = timing.stallMs + Math.ceil((blob.size / Math.max(1, timing.minBytesPerSec)) * 1000) + timing.serverMs + 5000;

    const { res, body, info } = await run.step('upload', `Send ${name} to the storage server (step 2 of 3)`, async (signal, ctx) => {
      onStage?.('sending');
      if (simulate === 'no-progress') {
        // Same limit and error as the transport's stall check (postMultipart), without sending anything.
        const ms = timing.stallMs + Math.ceil((blob.size / Math.max(1, timing.minBytesPerSec)) * 1000);
        ctx.log(`Simulation: nothing is sent; no progress arrives, so the stall check ends it after ${Gesso.steps.fmtDuration(ms)}.`);
        await Gesso.steps.sleep(ms, signal);
        throw Object.assign(new Error(`The upload of ${name} stalled: no progress at all in ${Gesso.steps.fmtDuration(ms)}.`), { kind: 'stall', transient: true });
      }
      const form = new FormData();
      for (const [k, v] of Object.entries(slot.upload_params)) form.append(k, v == null ? '' : String(v));
      form.append(slot.file_param || 'file', blob, name); // must be last
      ctx.log(`${blob.size} bytes to ${host}${sameOrigin ? ' (same origin, with the session)' : ' (no session sent)'}`);
      let r;
      try {
        // The docs: no access token on this request. Same-origin storage (rare) still gets the session cookie.
        r = await postMultipart(slot.upload_url, form, {
          withCredentials: sameOrigin, size: blob.size, signal, timing, onProgress,
          onSent: () => { onStage?.('server'); ctx.log('All bytes sent; waiting for the storage server’s answer.'); },
        });
      } catch (err) {
        const x = /** @type {any} */ (err);
        if (x?.name === 'AbortError') throw err;
        if (x?.kind === 'stall' || x?.kind === 'server') {
          throw Object.assign(new Error(x.kind === 'server' ? `${name} was sent, but ${x.message}.` : `The upload of ${name} stalled: ${x.message}.`), { kind: x.kind, transient: true });
        }
        throw new UploadError(`The browser couldn't send the file to ${host}: ${x.message}. Most likely a network problem, or the storage server doesn't allow uploads from this page (CORS).`, { stage: 'upload', raw: { transient: true } });
      }
      if (!r.sawProgress) ctx.log('The browser reported no upload progress (it finished anyway).');
      /** @type {any} */
      let parsed = null;
      try { parsed = r.text ? JSON.parse(r.text.replace(/^while\(1\);/, '')) : null; } catch { /* not JSON */ }
      const meta = { status: r.status, transport: 'XMLHttpRequest', redirected: r.redirected, finalUrl: r.finalUrl, location: r.location, body: parsed ?? (r.text ? r.text.slice(0, 300) : null) };
      if (r.status < 200 || r.status >= 300) throw new UploadError(`The storage server answered HTTP ${r.status}.`, { stage: 'upload', raw: { ...meta, transient: r.status >= 500 } });
      ctx.log(`Storage server answered HTTP ${r.status}`, meta);
      return { res: r, body: parsed, info: meta };
    }, { ms: ceiling, file: name });
    const { location } = res;

    return run.step('confirm', `Confirm ${name} with Canvas (step 3 of 3)`, async (signal, ctx) => {
      onStage?.('confirm');
      const client = Gesso.api.client;
      /** @type {any} */ let file = null;
      let via = '';
      // a. The answer is the file JSON already (a followed redirect to create_success, or a JSON 201).
      if (body && body.id != null && (body.display_name || body.filename)) {
        file = body; via = res.redirected ? 'followed redirect → file JSON' : 'response body';
      } else {
        // b. A Location we can read → confirm with the session. (The docs: a GET there marks the file available.)
        const confirmUrl = location || body?.location || null;
        if (confirmUrl) {
          const u = new URL(confirmUrl, Gesso.config.canvasOrigin);
          if (u.origin === Gesso.config.canvasOrigin) {
            try {
              file = await client.get(u.pathname + u.search, undefined, { signal });
              via = location ? 'Location header → GET' : 'body.location → GET';
            } catch (err) {
              if (/** @type {any} */ (err)?.name === 'AbortError') throw err;
              throw new UploadError(`Uploaded, but confirming at ${confirmUrl} failed: ${/** @type {any} */ (err).message}`, { stage: 'confirm', raw: info });
            }
          }
        }
        // c. Nothing readable: look for the file where it should be.
        if (!file && findByName) {
          file = await findByName(signal);
          if (file) via = 'found by name in the folder (answer unreadable)';
        }
      }
      if (!file) throw new UploadError('The upload was sent, but the answer gave no way to confirm it and the file isn’t in the folder.', { stage: 'confirm', raw: info });
      onFile?.(file);
      // Canvas creates the file "pending" at step 1; if it still says so, wait for it to finish.
      let pending = simulate === 'pending' || isPending(file);
      while (pending) {
        ctx.log(`Canvas lists ${name} as “pending”; checking again in ${(timing.pendingPollMs / 1000).toFixed(1)} s${simulate === 'pending' ? ' (simulated)' : ''}.`);
        await Gesso.steps.sleep(timing.pendingPollMs, signal);
        file = await client.get(`/api/v1/files/${encodeURIComponent(file.id)}`, undefined, { signal });
        pending = simulate === 'pending' || isPending(file);
      }
      if (file.upload_status === 'errored') throw new UploadError(`Canvas says the upload of ${name} failed (upload_status “errored”).`, { stage: 'confirm', raw: file });
      ctx.log(`Confirmed via ${via}: file id ${file.id}, ${file.size} bytes`);
      return { file, via, upload: info };
    }, {
      ms: timing.confirmMs, file: name,
      timeoutMessage: (ms) => `Canvas didn’t confirm ${name} within ${Gesso.steps.fmtDuration(ms)} (the file is still “pending” or the confirmation didn’t answer).`,
    });
  }

  /**
   * Step 1, as a logged step: ask Canvas for an upload slot.
   * @param {Gesso.steps.Run} run @param {string} path @param {any} body @param {string} name
   * @param {{ timing?: typeof Gesso.steps.TIMING, simulate?: string|null }} [opts]
   */
  function requestSlot(run, path, body, name, { timing = Gesso.steps.TIMING, simulate = null } = {}) {
    return run.step('slot', `Ask Canvas for an upload slot for ${name} (step 1 of 3)`, async (signal, ctx) => {
      if (simulate === 'slot-hang') {
        ctx.log('Simulation: nothing is sent; the slot request just never answers.');
        return never(signal);
      }
      if (simulate === 'no-progress') {
        ctx.log('Simulation: a made-up slot (nothing is sent to Canvas).');
        return { upload_url: 'https://storage.invalid/upload', upload_params: { filename: name } };
      }
      const slot = await Gesso.api.client.write('POST', path, body, { signal });
      ctx.log(`Upload slot on ${(() => { try { return new URL(slot.upload_url).host; } catch { return 'an unknown host'; } })()}`, slot);
      return slot;
    }, {
      ms: timing.slotMs, file: name,
      timeoutMessage: (ms) => `Canvas didn’t answer the upload-slot request for ${name} within ${Gesso.steps.fmtDuration(ms)}.`,
    });
  }

  /**
   * Upload `blob` to your personal Files, in `folderPath`.
   * @param {Gesso.steps.Run} run @param {Blob} blob @param {string} name
   * @param {{ folderPath?: string, timing?: typeof Gesso.steps.TIMING, simulate?: string|null, onFile?: (file: any) => void }} [opts]
   */
  async function uploadToMyFiles(run, blob, name, { folderPath = TEST_FOLDER, timing, simulate, onFile } = {}) {
    const client = Gesso.api.client;
    const slot = await requestSlot(run, '/api/v1/users/self/files', {
      name, size: blob.size, content_type: blob.type || 'application/octet-stream',
      parent_folder_path: folderPath, on_duplicate: 'rename',
    }, name, { timing, simulate });
    const findByName = async (/** @type {AbortSignal} */ signal) => {
      const folder = await folderByPath(folderPath, signal);
      if (!folder) return null;
      const files = await client.getAll(`/api/v1/folders/${encodeURIComponent(folder.id)}/files`, { search_term: name.slice(0, 50) });
      return files.find((/** @type {any} */ f) => f.display_name === name || f.filename === name) || null;
    };
    return { slot, ...(await sendAndConfirm(run, slot, blob, name, { findByName, timing, simulate, onFile })) };
  }

  /**
   * Upload one file for an assignment submission (step 1 at
   * …/assignments/:aid/submissions/self/files, File Uploads API). The file
   * isn't submitted until data/submit.js POSTs its id. Canvas keeps such
   * uploads with the user's submission files.
   * @param {Gesso.steps.Run} run @param {string} courseId @param {string} assignmentId @param {File|Blob} blob @param {string} name
   * @param {{ onProgress?: (loaded: number, total: number) => void, onStage?: (stage: 'slot'|'sending'|'server'|'confirm') => void, timing?: typeof Gesso.steps.TIMING }} [opts]
   */
  async function uploadForSubmission(run, courseId, assignmentId, blob, name, { onProgress, onStage, timing } = {}) {
    onStage?.('slot');
    const slot = await requestSlot(run, `/api/v1/courses/${encodeURIComponent(courseId)}/assignments/${encodeURIComponent(assignmentId)}/submissions/self/files`, {
      name, size: blob.size, content_type: blob.type || 'application/octet-stream',
    }, name, { timing });
    return { slot, ...(await sendAndConfirm(run, slot, blob, name, { onProgress, onStage, timing })) };
  }

  /** The folder at `path` in your personal Files (null if missing). */
  async function folderByPath(/** @type {string} */ path, /** @type {AbortSignal|undefined} */ signal = undefined) {
    try {
      if (signal?.aborted) throw Object.assign(new Error('Cancelled'), { name: 'AbortError' });
      const chain = await Gesso.api.client.getAll(`/api/v1/users/self/folders/by_path/${path.split('/').map(encodeURIComponent).join('/')}`);
      return chain[chain.length - 1] || null;
    } catch (err) {
      if (/** @type {any} */ (err)?.kind === 'not_found') return null;
      throw err;
    }
  }

  // ---------------------------------------------------------------------------
  // #/debug self-test
  // ---------------------------------------------------------------------------

  /** #/debug stall simulations. None of them sends anything, except "pending", which uploads for real and deletes the file. */
  const SIMULATIONS = /** @type {[string, string][]} */ ([
    ['', 'No, a normal upload'],
    ['slot-hang', 'Step 1 never answers (nothing is sent)'],
    ['no-progress', 'Step 2 makes no progress (nothing is sent)'],
    ['pending', 'Step 3 stays “pending” (uploads, then deletes)'],
  ]);
  /** Shorter limits for the simulations, so the timeout shows within seconds. */
  const SIM_TIMING = { slotMs: 8000, stallMs: 8000, minBytesPerSec: 1e9, serverMs: 8000, confirmMs: 10000 };

  /**
   * Upload one file to personal Files, read everything back, then delete it.
   * The upload runs through the same logged, time-limited steps as an
   * assignment submission (slot, send, confirm), so this re-checks them live.
   * @param {(steps: any[]) => void} onProgress
   * @param {{ file?: File|null, simulate?: string }} [opts]  a file the user picked (default: a small generated text file); a stall to simulate
   */
  async function selfTest(onProgress, { file = null, simulate = '' } = {}) {
    const client = Gesso.api.client;
    const timing = simulate ? { ...Gesso.steps.TIMING, ...SIM_TIMING } : Gesso.steps.TIMING;
    /** @type {{ label: string, ok: boolean|null, detail: string, raw?: any, warn?: boolean }[]} */
    const steps = [];
    const step = async (/** @type {string} */ label, /** @type {() => Promise<{ detail: string, raw?: any, warn?: boolean }>} */ fn) => {
      const s = /** @type {any} */ ({ label, ok: null, detail: 'running…' });
      steps.push(s);
      onProgress([...steps]);
      try { Object.assign(s, await fn(), { ok: true }); }
      catch (err) { Object.assign(s, { ok: false, detail: /** @type {any} */ (err).message, raw: /** @type {any} */ (err).raw }); throw err; }
      finally { onProgress([...steps]); }
    };

    const stamp = new Date().toISOString().replace(/[:.]/g, '-');
    const blob = file || new Blob([`Gesso upload test, ${new Date().toString()}\nSafe to delete.\n`], { type: 'text/plain' });
    const name = file ? `${stamp} ${file.name}` : `gesso-upload-test-${stamp}.txt`;
    const localHash = await sha256(blob);
    const run = Gesso.steps.createRun('upload-test', { title: `Upload test: ${name}${simulate ? ` (simulated: ${simulate})` : ''}`, bytes: blob.size, simulate: simulate || null });
    /** @type {any} */ let uploaded = null;
    /** @type {any} */ let folder = null;
    /** Set as soon as Canvas names the file, so a file that never finished is still cleaned up. */
    /** @type {string|null} */ let fileId = null;

    try {
      await step('Check your Files quota (GET users/self/files/quota)', async () => {
        const q = await client.get('/api/v1/users/self/files/quota');
        const free = (q.quota ?? 0) - (q.quota_used ?? 0);
        if (q.quota != null && free < blob.size) throw new Error(`Not enough space: ${free} bytes free, the file is ${blob.size}.`);
        return { detail: q.quota != null ? `${Math.round((q.quota_used || 0) / 1e6)} MB of ${Math.round(q.quota / 1e6)} MB used` : 'quota not reported', raw: q };
      });
      await step(`Upload "${name}" (${blob.size} bytes) to Files › ${TEST_FOLDER}${simulate ? ' (simulated stall)' : ''}`, async () => {
        uploaded = await uploadToMyFiles(run, blob, name, { timing, simulate: simulate || null, onFile: (f) => { fileId = String(f.id); } });
        return { detail: `file id ${uploaded.file.id}; upload host ${new URL(uploaded.slot.upload_url).host}; confirmed via: ${uploaded.via}`, raw: { step1: uploaded.slot, step2: uploaded.upload, step3: uploaded.file } };
      });
      await step('Read the file back (GET files/:id)', async () => {
        const f = await client.get(`/api/v1/files/${encodeURIComponent(uploaded.file.id)}`);
        folder = await folderByPath(TEST_FOLDER);
        const problems = [];
        if (f.size !== blob.size) problems.push(`size ${f.size}, expected ${blob.size}`);
        if (f.display_name !== name && f.filename !== name) problems.push(`name ${JSON.stringify(f.display_name)}, expected ${JSON.stringify(name)}`);
        if (folder && String(f.folder_id) !== String(folder.id)) problems.push(`folder ${f.folder_id}, expected ${folder.id} (${TEST_FOLDER})`);
        if (problems.length) throw new Error(`Canvas has a different file: ${problems.join('; ')}.`);
        return { detail: `${f.display_name}, ${f.size} bytes, ${f['content-type'] || 'no type'}, in ${TEST_FOLDER}`, raw: f };
      });
      await step('Download it and compare the bytes (SHA-256)', async () => {
        try {
          const res = await fetch(uploaded.file.url || `${Gesso.config.canvasOrigin}/files/${uploaded.file.id}/download?download_frd=1`, { credentials: 'include', cache: 'no-store' });
          if (!res.ok) throw new Error(`HTTP ${res.status}`);
          const remote = await sha256(await res.arrayBuffer());
          if (remote !== localHash) throw Object.assign(new Error(`The downloaded file differs (SHA-256 ${remote.slice(0, 12)}…, expected ${localHash.slice(0, 12)}…).`), { fatal: true });
          return { detail: `identical (SHA-256 ${localHash.slice(0, 16)}…)` };
        } catch (err) {
          if (/** @type {any} */ (err).fatal) throw err;
          // Downloads redirect to a storage host; reading it may be blocked (CORS). That isn't an upload failure.
          return { detail: `skipped: couldn't read the download (${/** @type {any} */ (err).message}). Size and name were confirmed above.`, warn: true };
        }
      });
      await step('Delete the test file and confirm it is gone', async () => {
        await client.write('DELETE', `/api/v1/files/${encodeURIComponent(uploaded.file.id)}`);
        let after = null;
        try { after = await client.get(`/api/v1/files/${encodeURIComponent(uploaded.file.id)}`); } catch (err) { if (/** @type {any} */ (err).kind !== 'not_found' && /** @type {any} */ (err).kind !== 'forbidden') throw err; }
        if (after && after.workflow_state !== 'deleted' && !after.deleted) throw new Error('Canvas still lists the file after DELETE.');
        uploaded = { ...uploaded, deleted: true };
        fileId = null;
        return { detail: after ? 'marked deleted' : 'gone (404)', raw: after };
      });
      await step(`Remove the empty "${TEST_FOLDER}" folder`, async () => {
        const f = folder || await folderByPath(TEST_FOLDER);
        if (!f) return { detail: 'no folder left' };
        try {
          await client.write('DELETE', `/api/v1/folders/${encodeURIComponent(f.id)}`);
          return { detail: 'removed' };
        } catch (err) {
          return { detail: `left in place (${/** @type {any} */ (err).message}). It's empty; delete it from Files if you like.`, warn: true };
        }
      });
      run.end('ok');
      return { ok: true, steps, runId: run.id };
    } catch (err) {
      run.end('failed', /** @type {any} */ (err)?.message || '');
      if (fileId) {
        try {
          await client.write('DELETE', `/api/v1/files/${encodeURIComponent(fileId)}`);
          steps.push({ label: 'Cleanup', ok: true, detail: 'Deleted the uploaded test file.' });
          const f = await folderByPath(TEST_FOLDER).catch(() => null);
          if (f) await client.write('DELETE', `/api/v1/folders/${encodeURIComponent(f.id)}`).catch(() => {});
        } catch { steps.push({ label: 'Cleanup', ok: false, detail: `Couldn't delete "${name}". Remove it from Files › ${TEST_FOLDER}.` }); }
        onProgress([...steps]);
      }
      return { ok: false, steps, runId: run.id };
    }
  }

  Gesso.upload = { TEST_FOLDER, SIMULATIONS, SIM_TIMING, postMultipart, sendAndConfirm, requestSlot, uploadToMyFiles, uploadForSubmission, folderByPath, selfTest, sha256, UploadError, isPending };
})();
