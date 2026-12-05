// React ships CommonJS, whose names a bundle cannot see; they are listed here (from react/jsx-runtime itself) so each is a real ES export.
import * as m from "react/jsx-runtime"
const M = ((m as { default?: unknown }).default ?? m) as Record<string, unknown>
export default M
export const { Fragment, jsx, jsxs } = M as any
