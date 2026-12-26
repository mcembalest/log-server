// Per-block Codemode display hint parser (`// @show: both | diagram | code | none` or `// @options: {"show": ...}`).
// Controls only the initial open/closed toggle state of the code & diagram panes — never alters parsing.

export type ShowHint = { script: boolean; diagram: boolean }

export function parseShowHint(code: string): ShowHint | undefined {
  if (!code) return undefined
  for (const line of code.split("\n", 6)) {
    const trimmed = line.trim()
    if (!trimmed) continue
    if (!trimmed.startsWith("//")) break
    const m = /^\/\/\s*@show\s*:\s*(both|diagram|code|none|neither)\b/i.exec(trimmed)
    let raw = m?.[1]?.toLowerCase()
    if (!raw) {
      const om = /^\/\/\s*@options\s*:\s*(\{.*\})$/i.exec(trimmed)
      if (om) {
        try {
          const parsed = JSON.parse(om[1])
          if (typeof parsed?.show === "string") raw = parsed.show.toLowerCase()
        } catch {}
      }
    }
    if (raw === "both") return { script: true, diagram: true }
    if (raw === "diagram") return { script: false, diagram: true }
    if (raw === "code") return { script: true, diagram: false }
    if (raw === "none" || raw === "neither") return { script: false, diagram: false }
  }
  return undefined
}
