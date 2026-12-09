// The Usage tab: every call counted where it is made. From the code at HEAD:
// - Every thread's model call leaves its tokens, and cost if metered, on its pi.assistant entry, and a span in
//   telemetry.sqlite (telemetry.mjs openTelemetry, RETENTION_MS: 90 days).
// - Claude Code's own session logs are indexed into log_state cc-call (claudecode.mjs).
// - What the user opens and taps goes to log_state use, never their words (usage/use-api.ts handleUse).
// - Usage (components/CostExplorer.tsx CostModal) reads them. Cost pills and the todo's Still worth it? gate (cost-items.mjs)
//   read job records and Claude Code's session files, which this picture doesn't draw, so they live in parts, not here.
//
// Drawn by ELK from ./graphs.ts (the "usage" graph); see ./Diagram.tsx.
import { Diagram } from "./Diagram"
import { Surface } from "./kit"

function UsagePicture() {
  return <Diagram id="usage" />
}

export default function UsageLesson() {
  return (
    <Surface tab="usage">
      <UsagePicture />
    </Surface>
  )
}
