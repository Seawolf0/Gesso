// @ts-check
/**
 * Course-navigation tools: which courses have Panopto
 * (lecture recordings), and the Canvas URLs that open it.
 *
 * Detection, without hard-coded ids:
 *   1. Each course's navigation tabs come with the course list
 *      (`include[]=tabs`, normalized to `course.navTools`).
 *   2. The course's tool list (`external_tools?include_parents=true`) gives
 *      each tool's name and domain. It's fetched on demand, at most once a day
 *      per course, and kept as the resource `navtools:<courseId>`. Tools
 *      installed for the whole school have the same id in every course, so one
 *      course's list usually identifies the tabs of the others too.
 *   3. A tab is Panopto when its tool's host is a Panopto host. Until the host
 *      is known (or when Canvas gives none), the tool's name or the tab's
 *      label decides. A known non-Panopto host wins over the name: ELMS has a
 *      "Panopto Captioning" tool that runs on another host.
 *
 * Opening it: Gesso frames Canvas's own tool page (`/courses/:id/external_tools/:toolId`)
 * and hides Canvas's navigation inside that frame, so the launch is exactly
 * Canvas's (see ui/views/course-recordings.js). "Open in a new tab" uses the
 * same page with `display=borderless`, where Canvas launches the tool in the
 * whole window instead of a frame (first-party cookies, so it works whatever
 * the browser blocks in frames). Both were checked live.
 */
(() => {
  /** Panopto hosts: umd.hosted.panopto.com, *.cloud.panopto.eu, *.ap.panopto.com… */
  const PANOPTO_HOST = /(^|\.)panopto\.(com|eu|ca|com\.au)$/i;
  const PANOPTO_NAME = /\bpanopto\b/i;
  const DIRECTORY_TTL = 24 * 60 * 60_000;
  const KEY_PREFIX = 'navtools:';

  /**
   * @typedef {{ id: string, name: string, host: string|null }} ToolInfo
   * @typedef {{ toolId: string, label: string, host: string|null }} Recordings
   */

  const isPanoptoHost = (/** @type {string|null|undefined} */ host) => !!host && PANOPTO_HOST.test(host);

  /**
   * Merge tool lists into one lookup by tool id.
   * @param {(ToolInfo[]|null|undefined)[]} lists
   * @returns {Map<string, ToolInfo>}
   */
  function directoryFrom(lists) {
    /** @type {Map<string, ToolInfo>} */
    const dir = new Map();
    for (const list of lists) {
      for (const t of list || []) {
        if (!t?.id) continue;
        const prev = dir.get(t.id);
        if (!prev || (!prev.host && t.host)) dir.set(t.id, t);
      }
    }
    return dir;
  }

  /**
   * The course's Panopto tab, or null. Pure.
   * @param {{ navTools?: { toolId: string, label: string, position: number }[]|null }|null|undefined} course
   * @param {Map<string, ToolInfo>} dir
   * @returns {Recordings|null}
   */
  function recordings(course, dir) {
    const tabs = [...(course?.navTools || [])].sort((a, b) => a.position - b.position);
    for (const t of tabs) {
      const info = dir.get(t.toolId);
      const yes = info?.host
        ? isPanoptoHost(info.host)
        : PANOPTO_NAME.test(info?.name || '') || PANOPTO_NAME.test(t.label);
      if (yes) return { toolId: t.toolId, label: t.label, host: info?.host || null };
    }
    return null;
  }

  /**
   * Canvas paths for a course tool. Pure.
   * @param {string} courseId @param {string} toolId
   */
  function paths(courseId, toolId) {
    const tool = `/courses/${encodeURIComponent(courseId)}/external_tools/${encodeURIComponent(toolId)}`;
    return { tool, newTab: `${tool}?display=borderless` };
  }

  // ---------------------------------------------------------------------------
  // With the store (not pure)
  // ---------------------------------------------------------------------------

  /** Every tool list loaded so far, merged. */
  function directory() {
    const res = Gesso.store.get().resources || {};
    return directoryFrom(Object.keys(res).filter((k) => k.startsWith(KEY_PREFIX)).map((k) => res[k]?.data));
  }

  /**
   * Make sure this course's tool list is loaded (or loading). Safe during
   * render. Courses without tool tabs never fetch.
   * @param {any} course
   */
  function ensureFor(course) {
    if (!course?.navTools?.length) return null;
    const key = KEY_PREFIX + course.id;
    return Gesso.resources.ensure(key,
      () => Gesso.api.canvas.getCourseNavTools(course.id).then((list) => list.map(Gesso.normalize.externalTool)),
      { ttl: DIRECTORY_TTL });
  }

  /**
   * What the Recordings tab should show for a course:
   *   { status: 'available', tool }  it has Panopto
   *   { status: 'checking' }         not known yet (tabs not synced, or a tool tab
   *                                  whose host is still loading could be Panopto)
   *   { status: 'none' }             no Panopto tab
   * @param {any} course
   * @param {{ ensure?: boolean }} [opts]  ensure: start loading the course's tool list
   */
  function forCourse(course, { ensure = false } = {}) {
    if (!course) return { status: 'none' };
    if (course.navTools == null) return { status: 'checking' };
    const res = ensure ? ensureFor(course) : Gesso.resources.entry(KEY_PREFIX + course.id);
    const tool = recordings(course, directory());
    if (tool) return { status: 'available', tool };
    const dir = directory();
    const unresolved = course.navTools.some((/** @type {any} */ t) => !dir.get(t.toolId)?.host);
    if (unresolved && res && !res.data && !res.error) return { status: 'checking' };
    return { status: 'none' };
  }

  /** Course ids (of these courses) known to have Panopto right now. */
  function coursesWithRecordings(/** @type {any[]} */ courses) {
    const dir = directory();
    return new Set((courses || []).filter((c) => recordings(c, dir)).map((c) => c.id));
  }

  Gesso.tools = { PANOPTO_HOST, isPanoptoHost, directoryFrom, recordings, paths, directory, ensureFor, forCourse, coursesWithRecordings };
})();
