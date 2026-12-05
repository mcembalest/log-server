// iOS ignores maximum-scale for pinches, so the chat blocks them itself: WebKit's gesture events are cancelled unless
// the pinch is inside a dialog or drawer (the reader, the sheet), which keep their zoom. A zoom left over from before
// (or from tapping a small input in a card) snaps back to 1 when the app is shown again, by rewriting the viewport tag.
const inDialog = (t: EventTarget | null) => t instanceof Element && !!t.closest('[role="dialog"], [data-vaul-drawer], .mobile-sheet')

function reset() {
  const meta = document.querySelector<HTMLMetaElement>('meta[name="viewport"]')
  if (!meta || (window.visualViewport?.scale ?? 1) <= 1.01 || document.querySelector('[role="dialog"]')) return
  const c = meta.content
  meta.content = c + ", minimum-scale=1"
  requestAnimationFrame(() => (meta.content = c))
}

export function startNoZoom() {
  if (!/iPhone|iPad|iPod/.test(navigator.userAgent)) return
  for (const type of ["gesturestart", "gesturechange"])
    document.addEventListener(type, (e) => inDialog(e.target) || e.preventDefault(), { passive: false })
  document.addEventListener("visibilitychange", () => document.visibilityState === "visible" && reset())
  window.visualViewport?.addEventListener("resize", () => setTimeout(reset, 300))
  reset()
}
