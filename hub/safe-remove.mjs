/**
 * safe-remove.mjs — deletes a folder tree WITHOUT ever following links.
 *
 * Account folders contain directory junctions to the main ~/.zcode (agents,
 * skills, mcp, cli/agents, cli/plugins). A naive recursive delete that walks
 * into a junction would wipe the user's real subagents and skills. This walker
 * lstat()s every entry and only unlinks links (junctions and symlinks), never
 * descending into them.
 */
import { lstatSync, readdirSync, rmdirSync, unlinkSync } from "node:fs";
import path from "node:path";

export function removeTreeNoFollow(target) {
	let st;
	try {
		st = lstatSync(target);
	} catch {
		return; // already gone
	}
	if (st.isSymbolicLink()) {
		// Junctions report as symbolic links in lstat on Windows.
		try {
			unlinkSync(target);
		} catch {
			rmdirSync(target); // some junctions only go away through rmdir
		}
		return;
	}
	if (st.isDirectory()) {
		for (const name of readdirSync(target)) removeTreeNoFollow(path.join(target, name));
		rmdirSync(target);
		return;
	}
	unlinkSync(target);
}
