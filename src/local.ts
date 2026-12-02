/** Shared private daemon addressing and frame bounds. */
import { createHash } from "node:crypto";
import { homedir } from "node:os";
import { join } from "node:path";

export const maxPayload = 16 * 1024 * 1024;

/** Derive one per-user catalog location from the resolved configuration path. */
export function statePaths(config: string): { directory: string; readiness: string } {
	const location =
		process.platform === "win32" ? join(homedir(), "AppData", "Local") : join(homedir(), ".local", "state");
	const digest = createHash("sha256")
		.update(process.platform === "win32" ? config.toLowerCase() : config)
		.digest("hex")
		.slice(0, 32);
	// Keep the pre-rename ownership key so existing configs reopen the same catalog.
	const directory = join(location, "pi-acp-hub", digest);
	return { directory, readiness: join(directory, "endpoint.json") };
}
