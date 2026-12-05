// React ships CommonJS, whose names a bundle cannot see; they are listed here (from react-dom/client itself) so each is a real ES export.
import * as m from "react-dom/client"
const M = ((m as { default?: unknown }).default ?? m) as Record<string, unknown>
export default M
export const { createRoot, hydrateRoot, version } = M as any
