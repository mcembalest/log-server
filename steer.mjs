// Steering at once. Pi Durable places a steer only after the current tool round, and aborting the run's generation
// task ends the run, so log interrupts just the step in progress instead:
// - a running tool call is aborted as its own task; the model sees an aborted result and the round ends at once;
// - a streaming answer is cut: the stream ends early and is handed back as a finished answer of what had streamed
//   (text only), so the run's final boundary places the steer and the next run starts with it.

// Wrap models.streamSimple so the current generation can be cut. Pi's completeSimple (compaction summaries) also goes
// through streamSimple, so it is pointed at the unwrapped one: a steer must never cut a summary. Returns cut().
export const cuttable = (models) => {
	const streams = new Set();
	const streamSimple = models.streamSimple.bind(models);
	models.completeSimple = (model, context, options) => streamSimple(model, context, options).result(); // summaries are never cut (a cut truncated summary 18529)
	models.streamSimple = (model, context, options) => {
		const cut = new AbortController();
		const signal = options?.signal ? AbortSignal.any([options.signal, cut.signal]) : cut.signal;
		const events = streamSimple(model, context, { ...options, signal });
		streams.add(cut);
		return {
			[Symbol.asyncIterator]: () => events[Symbol.asyncIterator](),
			result: async () => {
				try {
					const message = await events.result();
					// Only a cut (not a Stop or a close, which abort the task's own signal) becomes an answer.
					if (!cut.signal.aborted || options?.signal?.aborted || message.stopReason !== "aborted") return message;
					const { errorMessage, ...rest } = message;
					return { ...rest, stopReason: "stop", content: message.content.filter((c) => c.type === "text") };
				} finally {
					streams.delete(cut);
				}
			},
		};
	};
	return () => {
		for (const cut of streams) cut.abort();
		return streams.size > 0;
	};
};

// Interrupt the current step of the run in `live` (the pi.live doc): abort its running tool calls, or cut its
// generation. Returns what it interrupted.
export const interrupt = async (harness, live, cut, ctx) => {
	const tools = (live?.tools ?? []).filter((slot) => slot.taskId !== undefined && slot.status !== "done");
	if (tools.length > 0) {
		await Promise.all(tools.map((slot) => harness.abortTask(slot.taskId, ctx)));
		return "tools";
	}
	if (live?.run !== undefined && cut()) return "generation";
	return undefined;
};
