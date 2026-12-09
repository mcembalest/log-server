// How Log works as a modal (components/Modal, wide) at #teach/<topic> (/#about is the Log tab): stock shadcn Tabs, one
// per organ, each tab one picture and its words. In the main bundle; the tab bodies are a lazy chunk (./lessons).
// Choosing a tab, or following a link inside one, replaces the top of the modal stack (lib/modals openTeach), so the
// address always names the tab and Back leaves How Log works.
import { lazy, Suspense, useEffect, useRef, useState } from "react"
import { Modal } from "@/components/Modal"
import { Skeleton } from "@/components/ui/skeleton"
import { Tabs, TabsList, TabsTrigger } from "@/components/ui/tabs"
import { openTeach } from "@/lib/modals"
import { LESSONS, tabOf, type Topic } from "@/lib/teach"

const Lessons = lazy(() => import("./lessons"))

// The eight tabs (the whole and seven organs) in one row that scrolls sideways when it doesn't fit (a phone), the chosen one kept in view, with a soft
// fade at the right edge only while more tabs are hidden there.
function TabRow({ tab }: { tab: string }) {
  const box = useRef<HTMLDivElement>(null)
  const [more, setMore] = useState(false)
  useEffect(() => {
    const list = box.current?.firstElementChild as HTMLElement | null
    if (!list) return
    const measure = () => setMore(list.scrollLeft + list.clientWidth < list.scrollWidth - 1)
    list.querySelector('[data-state="active"]')?.scrollIntoView({ inline: "nearest", block: "nearest" })
    measure()
    list.addEventListener("scroll", measure, { passive: true })
    const ro = new ResizeObserver(measure)
    ro.observe(list)
    return () => {
      list.removeEventListener("scroll", measure)
      ro.disconnect()
    }
  }, [tab])
  return (
    <div ref={box} className="relative">
      <TabsList
        variant="line"
        aria-label="Organs"
        className="-mb-2 w-full justify-start gap-1 overflow-x-auto pb-2 [mask-image:linear-gradient(to_right,black_85%,transparent)] [scrollbar-width:none] group-data-horizontal/tabs:h-auto sm:[mask-image:none] [&::-webkit-scrollbar]:hidden"
      >
        {LESSONS.map((t) => (
          <TabsTrigger key={t.topic} value={t.topic} className="flex-none px-2 py-1" data-teach-tab={t.topic}>
            {t.short}
          </TabsTrigger>
        ))}
      </TabsList>
      <div aria-hidden className={`pointer-events-none absolute inset-y-0 right-0 w-10 bg-linear-to-l from-(--panel) to-transparent transition-opacity ${more ? "opacity-100" : "opacity-0"}`} />
    </div>
  )
}

export function Lesson({ topic, onClose }: { topic: Topic; onClose: () => void }) {
  const tab = tabOf(topic)
  return (
    <Modal wide title="How Log works" icon={<img src="/log.svg" alt="" className="size-6 rounded-full ring-1 ring-black/5 dark:ring-white/10" />} onClose={onClose} data-modal="teach">
      {/* --panel: the modal's own background (Modal.tsx: bg-background, and bg-card in a dark Drawer), for the
          diagrams' label halos (kit Label). */}
      <div className="px-5 pt-4 pb-10 [--panel:var(--background)] sm:px-12 sm:pt-6 dark:in-data-[vaul-drawer-direction]:[--panel:var(--card)]">
        <Tabs value={tab} onValueChange={(t) => openTeach(t as Topic)} className="mb-6 gap-4">
          <TabRow tab={tab} />
        </Tabs>
        <Suspense fallback={<Skeleton className="h-96 w-full rounded-lg bg-muted/50" />}>
          <Lessons topic={topic} />
        </Suspense>
      </div>
    </Modal>
  )
}
