// The four systems, each with its icon in the top bar and its modal (lib/modals): Workers (the Sheet), Ref (the
// reader on ~/Ref, once the Library), Artifacts (the artifacts and rooms homed in the main chat) and Todos (gates first). The icon and
// title are the same in the top bar and in the modal's header.
import { BookOpen, LayoutGrid, ListTodo, Shapes } from "lucide-react"
import { LIBRARY, type Modal } from "@/lib/modals"

export const SYSTEMS = [
  { name: "Workers", Icon: LayoutGrid, modal: { kind: "sheet" }, hint: "Log's workers: the sheet of terminals" },
  { name: "Ref", Icon: BookOpen, modal: { kind: "file", path: LIBRARY }, hint: "papers, books and docs in ~/Ref" },
  { name: "Artifacts", Icon: Shapes, modal: { kind: "artifacts" }, hint: "artifacts and rooms" },
  { name: "Todos", Icon: ListTodo, modal: { kind: "todos" }, hint: "log's plan and what waits on you" },
] as const satisfies readonly { name: string; Icon: unknown; modal: Modal; hint: string }[]

export type System = (typeof SYSTEMS)[number]["name"]
export const system = (name: System) => SYSTEMS.find((s) => s.name === name)!
export function SystemIcon({ name }: { name: System }) {
  const { Icon } = system(name)
  return <Icon className="size-4" />
}
