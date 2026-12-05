// Send-once for retried POSTs (briefs/BRIEF-send-first-try.md). The client retries a send that failed in transit
// with the same nonce; a repeat seen within 10 minutes is answered without submitting again. In memory only: after a
// restart, a retry of a message that had already committed is a real but rare duplicate.
const WINDOW = 10 * 60 * 1000;
const seen = new Map();

// True when `nonce` is a repeat within the window (submit nothing). A new nonce is remembered and false. No nonce
// (or a non-string, or over 64 characters) is never a repeat.
export function repeated(nonce, now = Date.now(), map = seen) {
	for (const [k, at] of map) if (now - at >= WINDOW) map.delete(k);
	if (typeof nonce !== "string" || !nonce || nonce.length > 64) return false;
	if (map.has(nonce)) return true;
	map.set(nonce, now);
	return false;
}
