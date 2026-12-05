// A POST that rides over a flaky first try (briefs/BRIEF-send-first-try.md): a network error or a 502/503/504 is
// tried once more after 1.5 s, with the same nonce so the server never submits it twice. Anything else (a 400, a 200)
// is the answer. The caller sees one promise: the Response, or the rejection of the second try.
const RETRY_AFTER = 1500
const GATEWAY = new Set([502, 503, 504])

export async function postOnce(url: string, payload: object, wait = RETRY_AFTER): Promise<Response> {
  const body = JSON.stringify({ ...payload, nonce: crypto.randomUUID() })
  const go = () => fetch(url, { method: "POST", body, headers: { "content-type": "application/json" } })
  try {
    const res = await go()
    if (!GATEWAY.has(res.status)) return res
  } catch {
    /* fall through to the retry */
  }
  await new Promise((r) => setTimeout(r, wait))
  return go()
}
