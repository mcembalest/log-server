// How Log works, the Explorer tab: the whole system this week, live, and its inner movements (the user; picture approved
// at a gate). Drawn from real data, laid out by ELK at run time: components/explorer/Explorer. Over
// time: the same lanes as a worldline, a day or the week (components/explorer/Worldline).
// Meaning: one thread's path through meaning, zooming into regions (components/explorer/Meaning).
import { ToggleGroup, ToggleGroupItem } from "@/components/ui/toggle-group"
import { ExplorerPicture } from "@/components/explorer/Explorer"
import { Meaning } from "@/components/explorer/Meaning"
import { Worldline } from "@/components/explorer/Worldline"
import { useView } from "@/lib/view"
import { Surface } from "./kit"

export default function ExplorerLesson() {
  const [saved, setWhen] = useView<"now" | "day" | "week" | "meaning">("explorer.when", "now")
  // A view saved under a removed choice (the globe) falls back to now.
  const when = saved === "day" || saved === "week" || saved === "meaning" ? saved : "now"
  return (
    <Surface tab="explorer">
      <ToggleGroup type="single" variant="outline" size="sm" value={when} onValueChange={(v) => v && setWhen(v as typeof when)} className="self-start" data-explorer-when>
        <ToggleGroupItem value="now">System</ToggleGroupItem>
        <ToggleGroupItem value="day">Day</ToggleGroupItem>
        <ToggleGroupItem value="week">Week</ToggleGroupItem>
        <ToggleGroupItem value="meaning">Meaning</ToggleGroupItem>
      </ToggleGroup>
      {when === "now" ? <ExplorerPicture /> : when === "meaning" ? <Meaning /> : <Worldline span={when} />}
    </Surface>
  )
}
