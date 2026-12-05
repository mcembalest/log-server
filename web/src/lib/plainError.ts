// A failed reply in plain words (BRIEF-fx-ui.md §A, from fx's changelog: "say what happened and what to do next").
// The server sends the model call's error text (log.mjs `failure`: the JSON message when there is one, else the first
// line). Each known failure maps to one sentence plus the next step; the raw text stays in the line's tooltip, and an
// unknown error passes through unchanged. It covers every text seen in log.sqlite on 11-21.
const RULES: [RegExp, string][] = [
  [/credits_required|usage credits are required/i, "Anthropic needs usage credits for this model. Add credits, or pick another model."],
  [/credential validation failed/i, "Anthropic is overloaded or can't check the sign-in right now. Retry in a minute."],
  [/OAuth refresh failed|token refresh/i, "The Anthropic sign-in expired and couldn't be renewed. Run `pi login`, then Retry."],
  [/credential store read failed|auth\.json/i, "Signed out of Anthropic: no saved login was found. Run `pi login`, then Retry."],
  [/^\s*5\d\d\b.*(no body|overloaded)|overloaded_error/i, "Anthropic is overloaded. Retry in a minute."],
  [/^\s*529\b/, "Anthropic is overloaded. Retry in a minute."],
  [/^\s*429\b|rate_limit/i, "Anthropic is rate-limiting requests. Retry in a minute."],
  [/prompt is too long|context.{0,20}(length|window|too (long|large))|too many tokens/i, "The conversation is too long for the model's context. It will compact; Retry after."],
  [/connection error|ECONNRESET|ETIMEDOUT|ENOTFOUND|fetch failed/i, "Couldn't reach Anthropic. Check the connection, then Retry."],
  [/^\s*terminated\s*$/i, "The connection dropped mid-reply. Retry."],
]

export const plainError = (raw: string): string => RULES.find(([re]) => re.test(raw))?.[1] ?? raw
