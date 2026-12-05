// incident: a script-only tool that records a compaction incident as an entry of the calling conversation.
// Incidents are log.sqlite entries, never markdown or JSON files (a file is no system of record): one entry of kind log.incident,
// data { what, entries, at }, where `entries` are the ids of the entries involved. A later view reads them.
// `callers: ["tools"]`: codemode scripts call `await tools.incident({ what, entries })`; the model is never offered it.
// The entry goes in as a write submission: placed at once when the thread is idle, else at its next boundary.
import { defineTool } from "@earendil-works/pi-durable";

export const INCIDENT = "log.incident";

// The entry's data, or throws: `what` must say something, `entries` must be a list of entry ids.
export const incidentData = (args, at = Date.now()) => {
	const what = typeof args?.what === "string" ? args.what.trim() : "";
	if (!what) throw new Error("incident: say what happened in `what`");
	if (!Array.isArray(args?.entries)) throw new Error("incident: give `entries`, the ids of the entries involved");
	const entries = args.entries.map(Number);
	if (entries.some((id) => !Number.isInteger(id) || id <= 0)) throw new Error("incident: `entries` must be entry ids (positive integers)");
	return { what, entries, at };
};

// harness: () => Harness (log's, once open).
export const incidentTool = ({ harness }) =>
	defineTool({
		name: "incident",
		callers: ["tools"],
		description:
			"Record a compaction incident in this conversation: after a compaction you asked the user something already answered, redid " +
			"finished work, or broke a standing ask. `what`: what happened, in a sentence; `entries`: the ids of the entries involved " +
			"(tools.history finds them). Commits one log.incident entry { what, entries, at }.",
		parameters: {
			type: "object",
			properties: {
				what: { type: "string", description: "What happened" },
				entries: { type: "array", items: { type: "number" }, description: "Ids of the entries involved" },
			},
			required: ["what", "entries"],
			additionalProperties: false,
		},
		execute: async (args, api, context) => {
			const data = incidentData(args);
			const conv = await harness().conversation(api.conversationId, context);
			if (!conv) throw new Error("incident: no such conversation");
			await conv.submit({ type: "write", entry: { kind: INCIDENT, data } }, context);
			return { output: [{ type: "text", text: `recorded: ${data.what} (entries ${data.entries.join(", ") || "none"})` }] };
		},
	});
