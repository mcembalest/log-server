// How Log works, the Explorer tab. Everything: all of the user's work by thread and room, and who mails whom (components/explorer/Atlas).
// System: the whole system this week, live, and its inner movements. Drawn from real data, laid out by ELK at run time: components/explorer/Explorer. Over
// time: the same lanes as a worldline, a day or the week (components/explorer/Worldline).
// Meaning: one thread's path through meaning, zooming into regions (components/explorer/Meaning).
// Services: the background services' last day, live: calls, restarts, deploys (components/services/Day).
import { ToggleGroup, ToggleGroupItem } from "@/components/ui/toggle-group"
import { ExplorerPicture } from "@/components/explorer/Explorer"
import { Atlas } from "@/components/explorer/Atlas"
import { Meaning } from "@/components/explorer/Meaning"
import { Worldline } from "@/components/explorer/Worldline"
import { ServicesDay, useServices } from "@/components/services/Day"
import { useView } from "@/lib/view"
import { Surface } from "./kit"

function Services() {
  const d = useServices()
  return d ? <ServicesDay d={d} /> : <div className="h-64 animate-pulse rounded-md bg-muted/40" />
}

export default function ExplorerLesson() {
  const [saved, setWhen] = useView<"atlas" | "now" | "day" | "week" | "meaning" | "services">("explorer.when", "atlas")
  // A view saved under a removed choice (the globe) falls back to now.
  const when = saved === "now" || saved === "day" || saved === "week" || saved === "meaning" || saved === "services" ? saved : "atlas"
  return (
    <Surface tab="explorer">
      <ToggleGroup type="single" variant="outline" size="sm" value={when} onValueChange={(v) => v && setWhen(v as typeof when)} className="self-start flex-wrap" data-explorer-when>
        <ToggleGroupItem value="atlas">Everything</ToggleGroupItem>
        <ToggleGroupItem value="now">System</ToggleGroupItem>
        <ToggleGroupItem value="day">Day</ToggleGroupItem>
        <ToggleGroupItem value="week">Week</ToggleGroupItem>
        <ToggleGroupItem value="meaning">Meaning</ToggleGroupItem>
        <ToggleGroupItem value="services">Services</ToggleGroupItem>
      </ToggleGroup>
      {when === "atlas" ? <Atlas /> : when === "now" ? <ExplorerPicture /> : when === "meaning" ? <Meaning /> : when === "services" ? <Services /> : <Worldline span={when} />}
    </Surface>
  )
}
