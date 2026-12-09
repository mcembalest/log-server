// A job record's usage, checked where it is read (Effect Schema). Measured: the tokens and cost joined from the job's
// Claude Code session. Unmeasured: no session matched, so there are no figures, only why. A record that fits neither
// is read as unmeasured, with the reason, instead of passing on fields that aren't there ("undefined tok $undefined").
import { Schema } from "effect";

export const Measured = Schema.Struct({
	tokens: Schema.Number,
	cost: Schema.Number,
	confidence: Schema.Literals(["high", "medium", "low"]),
});
export const Unmeasured = Schema.Struct({ confidence: Schema.Literal("none"), why: Schema.String });
export const Usage = Schema.Union([Measured, Unmeasured]);
export type Usage = typeof Usage.Type;

const decode = Schema.decodeUnknownExit(Usage);

// The usage field of a raw record, as a Usage (undefined when the record has none yet). Other fields pass through.
export const readUsage = (raw: unknown): Usage | undefined => {
	if (raw === undefined || raw === null) return undefined;
	const r = decode(raw);
	if (r._tag === "Success") return { ...(raw as object), ...r.value };
	return { confidence: "none", why: `usage record malformed: ${String(r.cause).split("\n")[0]}` };
};

export const showUsage = (u: Usage | undefined): string =>
	u === undefined ? "" : "tokens" in u ? `${u.tokens} tok $${u.cost} ${u.confidence}` : "unmeasured";
