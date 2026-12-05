// Which threads mention a file (GET /api/mentions, mentions.mjs), cached a minute per path.
export type Mention = { thread: number; title: string; count: number; lastId: number }
const got = new Map<string, Promise<Mention[]>>()
export const mentionsOf = (path: string): Promise<Mention[]> => {
  if (!got.has(path)) {
    const p = fetch(`/api/mentions?path=${encodeURIComponent(path)}`).then((r) => (r.ok ? r.json() : []), () => [])
    got.set(path, p)
    setTimeout(() => got.delete(path), 60_000)
  }
  return got.get(path)!
}
