import { defineExtension, wrapSection, wrapTool } from "@earendil-works/pi-durable";

// Code mode: the model may write one JavaScript script that calls these same tools (await tools.bash({ command }), ...)
// in a QuickJS sandbox, so a fan-out over many cels or files returns a few lines instead of every output. Scripts
// survive a restart: each result a script got is journaled and replayed, and its unfinished calls follow their own
// replay policy. read and write may rerun after a crash (reading again, or writing the same content again, is
// harmless); bash and edit may not (a command could act twice, an edit apply twice), so an interrupted one is reported
// to the script, or the model, as interrupted. todo is replay-safe already.
export const replaySafe = defineExtension({ name: "replay", wraps: ["read", "write"].map((name) => wrapTool({ name }, (tool) => ({ ...tool, replay: "safe" }))) });

// The codemode section lists full declarations only within a small budget (the cheapest tools: read, write, bash, edit),
// then every other callable tool by name; scripts get any declaration with describeTool() (the
// default 3k budget would repeat declarations the model already has as tools).
export const CODEMODE_BUDGET = 700;

export const codemodeNames = defineExtension({
	name: "codemode-names",
	wraps: [
		wrapSection("codemode", (s) => ({
			...s,
			render: async (input, context) => {
				const text = await s.render(input, context);
				if (text === undefined) return text;
				const rest = input.agent.callable
					.filter((t) => !t.name.startsWith("pi.codemode.") && t.deferred !== true && !text.includes(`### \`${t.name}\``))
					.map((t) => t.name);
				return rest.length ? `${text}\n\nAlso callable, declarations not listed (get one with \`await describeTool(name)\`): ${rest.join(", ")}.` : text;
			},
		})),
	],
});
