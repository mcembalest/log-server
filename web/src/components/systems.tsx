// The systems, each with its icon in the top bar and its modal (lib/modals): Workers (the Sheet), Ref (the reader on
// ~/Ref), Memory (what steers log), Artifacts (the artifacts and rooms homed in the main chat), Todos (gates first) and
// Usage (cost), and UI (the UI memo and its thread, home of design work). The icon and title are the same in the top bar and in the modal's header.
import { BookOpen, Brain, Coins, LayoutGrid, ListTodo, Palette, Shapes } from "lucide-react"
import { LIBRARY, type Modal } from "@/lib/modals"

export const SYSTEMS = [
  { name: "Workers", Icon: LayoutGrid, modal: { kind: "sheet" }, hint: "Log's workers: the sheet of terminals" },
  { name: "Ref", Icon: BookOpen, modal: { kind: "file", path: LIBRARY }, hint: "papers, books and docs in ~/Ref" },
  { name: "Memory", Icon: Brain, modal: { kind: "memory" }, hint: "what steers log" },
  { name: "Artifacts", Icon: Shapes, modal: { kind: "artifacts" }, hint: "artifacts and rooms" },
  { name: "Todos", Icon: ListTodo, modal: { kind: "todos" }, hint: "log's plan and what waits on you" },
  { name: "Usage", Icon: Coins, modal: { kind: "cost" }, hint: "what log costs" },
  // UI's home base: the UI memo and its thread, where Log's design work happens.
  { name: "UI", Icon: Palette, modal: { kind: "artifact", id: 25243 }, hint: "Log's design: the UI memo and its thread" },
] as const satisfies readonly { name: string; Icon: unknown; modal: Modal; hint: string }[]

export type System = (typeof SYSTEMS)[number]["name"]
export const system = (name: System) => SYSTEMS.find((s) => s.name === name)!
export function SystemIcon({ name }: { name: System }) {
  const { Icon } = system(name)
  return <Icon className="size-4" />
}
