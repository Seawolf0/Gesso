// @ts-check
/**
 * Content-script entry point (last file in manifest content_scripts).
 * Runs at document_start on every top-level Canvas page.
 *
 *   Dashboard route + Gesso mode → stop Canvas, mount the Gesso app.
 *   Anything else                 → leave Canvas alone, add the launcher.
 */
(() => {
  const bootAt = performance.now();

  if (window.top !== window.self) return; // never inside iframes
  if (location.origin !== Gesso.config.canvasOrigin) return;

  if (Gesso.takeover.shouldTakeOver()) {
    /** @type {{ host: HTMLElement, shadow: ShadowRoot }} */
    let mounted;
    try {
      mounted = Gesso.takeover.mount();
    } catch (err) {
      // Couldn't even build the document — fall back to classic for this load.
      Gesso.log.error('Takeover failed', err);
      location.replace(`${Gesso.config.canvasOrigin}/?gesso=classic`);
      return;
    }
    Gesso.app.start(mounted, { bootAt }).catch((/** @type {any} */ err) => Gesso.app.renderFatal(mounted.shadow, err));
    // Never blank: if this copy hasn't painted 10 s after mounting, reload once,
    // then the startup error screen. Not in a hidden tab, not when another copy is
    // showing Gesso, never over unsaved work (health.js).
    Gesso.health.startupWatchdog(mounted, { onFatal: (err) => Gesso.app.renderFatal(mounted.shadow, err) });
    return;
  }

  // Native Canvas page (or the classic dashboard).
  const onDashboard = Gesso.takeover.isDashboardRoute();
  Gesso.nativeDark.applyEarly(); // synchronous: before Canvas paints
  Gesso.settings.load().then((settings) => {
    // The localStorage mirror can be missing/stale (e.g. cleared site data).
    if (onDashboard && !Gesso.takeover.isBypassed() && settings.mode === 'gesso') {
      Gesso.settings.writeModeMirror('gesso');
      location.reload();
      return;
    }
    Gesso.settings.writeModeMirror(settings.mode);
    Gesso.settings.writeMirror('theme', settings.theme);
    Gesso.nativeDark.start(settings);
    if (settings.showLauncher) Gesso.launcher.mountWhenReady({ onDashboard });
    // Settings → "Gesso button on Canvas pages" applies to open tabs right away.
    Gesso.settings.onChange((s) => (s.showLauncher ? Gesso.launcher.mountWhenReady({ onDashboard }) : Gesso.launcher.unmount()));
  });
})();
