// The Services tab: the background services as ELK draws them (./graphs.ts "services-in", "services-up"), then each
// one's last day, live (components/services/Day.tsx).
import { Diagram } from "./Diagram"
import { Surface } from "./kit"
import { ServicesDay, useServices } from "@/components/services/Day"

export default function ServicesLesson() {
  const d = useServices()
  return (
    <Surface tab="services">
      <Diagram id="services-in" />
      <Diagram id="services-up" />
      {d ? <ServicesDay d={d} /> : <div className="h-40 animate-pulse rounded-md bg-muted/40" />}
    </Surface>
  )
}
