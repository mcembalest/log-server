import { createCn } from "cn/config"

// log's own sizes (text-meta, text-note, text-chat in index.css) are font sizes, not colours.
export const cn = createCn({ extend: { classGroups: { "font-size": [{ text: ["meta", "note", "chat"] }] } } })
