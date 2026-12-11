// How Log works' tab bodies, one lazy chunk: each tab's pictures and words (lib/teach has their labels).
import { type Tab, type Topic } from "@/lib/teach"
import ExplorerLesson from "./explorer"
import LogLesson from "./log"
import RefLesson from "./ref"
import MemoryLesson from "./memory"
import TodosLesson from "./todos"
import ArtifactsLesson from "./artifacts"
import WorkersLesson from "./workers"
import ServicesLesson from "./services"
import UsageLesson from "./usage"
import UiLesson from "./ui"

const BODIES: Record<Tab, () => React.ReactNode> = {
  explorer: ExplorerLesson,
  log: LogLesson,
  ref: RefLesson,
  memory: MemoryLesson,
  todos: TodosLesson,
  artifacts: ArtifactsLesson,
  workers: WorkersLesson,
  services: ServicesLesson,
  usage: UsageLesson,
  ui: UiLesson,
}

export default function Lessons({ topic }: { topic: Topic }) {
  const Lesson = BODIES[topic]
  return <Lesson />
}
