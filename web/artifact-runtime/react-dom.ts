// React ships CommonJS, whose names a bundle cannot see; they are listed here (from react-dom itself) so each is a real ES export.
import * as m from "react-dom"
const M = ((m as { default?: unknown }).default ?? m) as Record<string, unknown>
export default M
export const { __DOM_INTERNALS_DO_NOT_USE_OR_WARN_USERS_THEY_CANNOT_UPGRADE, browser, createPortal, flushSync, preconnect, prefetchDNS, preinit, preinitModule, preload, preloadModule, requestFormReset, unstable_batchedUpdates, useFormState, useFormStatus, version } = M as any
