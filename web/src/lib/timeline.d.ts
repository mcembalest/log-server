// Types for timeline.js (plain JS, shared with the share build).
export function mountTimeline(host: HTMLElement): { destroy(): void }
export function mountAll(root: ParentNode): void
export function parseDate(s: string): { start: number; end: number; approx: boolean } | null
export function shortName(s: string): string
export function readTable(table: HTMLTableElement): unknown[]
