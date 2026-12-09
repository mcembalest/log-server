// Todos owned outside the organ threads: such a thread gets the todo tool back (rooms.ts NO_TODO took it) and, through
// sharedList.ownedBy, edits only its own items on the user's list, with no relay through the Todos thread.
import { restoreTodo } from "../artifacts/rooms.ts";
import { ORGAN_THREADS } from "../usage/cost-items.ts";
import { ownerId, sharedList } from "./todos.ts";

export const ownersKeepTodos = ({ root, ctx, todos }) => {
	const ownerOf = (t) => Number(ownerId(t.owner, root.id));
	sharedList.ownedBy = (id) => new Set(todos().filter((t) => t.status !== "done" && ownerOf(t) === Number(id)).map((t) => t.id));
	const given = new Set();
	return (list) => {
		const ids = [...new Set(list.filter((t) => t.status !== "done" && t.owner != null).map(ownerOf))].filter((id) => id && id !== root.id && !ORGAN_THREADS.has(id) && !given.has(id));
		if (!ids.length) return;
		for (const id of ids) given.add(id);
		root.commit(async (tx) => { for (const id of ids) await restoreTodo(tx, id); }, ctx).catch((e) => console.log(`log: todo tool for owners ${ids.join(", ")}: ${e?.message ?? e}`));
	};
};
