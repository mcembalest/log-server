// The weekly review gate's answer (briefs/BRIEF-todo-design.md pick 6): one message for every item it asks about,
// "[todo <gate id>] <id>: keep; <id>: someday; <id>: drop", in the gate's order. The todo tool's description names the
// same format. Plain TypeScript (no imports), so node can import it with its type stripping.
export const REVIEW = ["keep", "someday", "drop"] as const
export type ReviewPick = (typeof REVIEW)[number]

export function reviewAnswer(gate: string, ids: string[], picks: Record<string, ReviewPick | undefined>): string {
  return `[todo ${gate}] ${ids.map((id) => `${id}: ${picks[id] ?? "keep"}`).join("; ")}`
}
