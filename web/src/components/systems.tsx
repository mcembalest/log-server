// The five top-level surfaces in the sidebar and phone tab bar (lib/modals):
// - Topos: multithread space across Files (rooms & artifacts), live Sheaf, and Explorer.
// - Todos: direct list of plans and decisions waiting on you.
// - Library: long-term disk files and reading materials in ~/Ref.
// - System: settings, global memory & context, workers and the Design Kit.
// - Usage: cost, allocation and plan usage.
import { BookOpen, Coins, ListTodo, SlidersHorizontal, Waypoints } from "lucide-react"
import { LIBRARY, type Modal } from "@/lib/modals"

export const SYSTEMS = [
  { name: "Topos", Icon: Waypoints, modal: { kind: "topos" }, hint: "Rooms, artifacts, live Sheaf and Explorer" },
  { name: "Todos", Icon: ListTodo, modal: { kind: "todos" }, hint: "Plans and decisions waiting on you" },
  { name: "Library", Icon: BookOpen, modal: { kind: "file", path: LIBRARY }, hint: "Papers, books, software docs and long-term files" },
  { name: "System", Icon: SlidersHorizontal, modal: { kind: "system" }, hint: "Settings, global memory & context, workers and Design Kit" },
  { name: "Usage", Icon: Coins, modal: { kind: "cost" }, hint: "Cost, allocation and plan usage" },
] as const satisfies readonly { name: string; Icon: unknown; modal: Modal; hint: string }[]

export type System = (typeof SYSTEMS)[number]["name"]
export const system = (name: System) => SYSTEMS.find((s) => s.name === name)!
export function SystemIcon({ name }: { name: System }) {
  const { Icon } = system(name)
  return <Icon className="size-4" />
}
