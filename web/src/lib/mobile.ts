// The phone layout: full screen, safe areas, the composer above the keyboard, bigger taps and nothing behind hover,
// and every modal a Drawer from the bottom. The menu bar app (panel or window) never gets it; a browser gets it on a
// touch screen or a narrow window.
import { useSyncExternalStore } from "react"

export const inApp = !!(window as { webkit?: { messageHandlers?: { log?: unknown } } }).webkit?.messageHandlers?.log
const mobileQuery = inApp ? undefined : window.matchMedia("(pointer: coarse), (max-width: 640px)")

export function useMobile() {
  return useSyncExternalStore(
    (onChange) => {
      mobileQuery?.addEventListener("change", onChange)
      return () => mobileQuery?.removeEventListener("change", onChange)
    },
    () => !!mobileQuery?.matches,
  )
}
