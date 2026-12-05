// One line saying what a turn's tool calls did (BRIEF-fx-ui.md §B, from fx: "tool group headers say what the group
// did, such as Edited a file, ran commands, instead of a tool-call count").
//   "Edited UI.md · ran 3 commands · told 2 threads · read 4 files"
// Verbs: Edited, Wrote, Read, Ran, Told, Flagged, Updated todos, Ran a script. A count only where there is more than
// one; a file is named when exactly one distinct file was touched. Anything else reads "Used <name>".
type Call = { name: string; summary: string; artifact?: { action?: string } }

type Kind = { verb: string; one: string; many: string; file?: boolean }
const KINDS: Record<string, Kind> = {
  edit: { verb: "edited", one: "a file", many: "files", file: true },
  write: { verb: "wrote", one: "a file", many: "files", file: true },
  read: { verb: "read", one: "a file", many: "files", file: true },
  bash: { verb: "ran", one: "a command", many: "commands" },
  codemode: { verb: "ran", one: "a script", many: "scripts" },
  tell: { verb: "told", one: "a thread", many: "threads" },
  flag: { verb: "flagged", one: "one thing for the user", many: "things for the user" },
  artifact: { verb: "updated", one: "an artifact", many: "artifacts" },
}

const kindOf = (t: Call): string => (t.name === "artifact" && (t.artifact?.action === "tell" || t.artifact?.action === "flag") ? t.artifact.action : t.name)

export function stepGroupLine(tools: Call[]): string {
  const groups = new Map<string, { n: number; files: Set<string> }>()
  for (const t of tools) {
    const k = kindOf(t)
    const g = groups.get(k) ?? { n: 0, files: new Set<string>() }
    g.n++
    if (KINDS[k]?.file && t.summary) g.files.add(t.summary)
    groups.set(k, g)
  }
  const parts = [...groups].map(([k, g]) => {
    if (k === "todo") return "updated todos"
    const kind = KINDS[k]
    if (!kind) return g.n > 1 ? `used ${k} ${g.n} times` : `used ${k}`
    if (kind.file && g.files.size === 1) return `${kind.verb} ${[...g.files][0].split("/").pop()}`
    const what = kind.file ? g.files.size || g.n : g.n
    return `${kind.verb} ${what > 1 ? `${what} ${kind.many}` : kind.one}`
  })
  const line = parts.join(" · ")
  return line.charAt(0).toUpperCase() + line.slice(1)
}
