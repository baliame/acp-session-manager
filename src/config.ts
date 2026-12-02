/** Validate the operator's hub configuration; ACP peers cannot supply launch commands. */
import { readFileSync } from "node:fs";
import { dirname, isAbsolute, resolve } from "node:path";
import type { Version } from "./catalog.ts";

export type Fields = Record<string, unknown>;
export interface Profile {
	id: string;
	version: Version;
	command: string;
	args: string[];
	cwd?: string;
	mode: "launch" | "attach";
	retireMs?: number;
	registrationTokenFile?: string;
	default: boolean;
}

/** Validate an object from a process or trust-boundary request. */
export function fields(value: unknown): Fields {
	if (!value || typeof value !== "object" || Array.isArray(value)) throw new Error("Expected object");
	return value as Fields;
}

/** Validate a nonempty string at an input boundary. */
export function text(value: unknown): string {
	if (typeof value !== "string" || !value || value.includes("\0")) throw new Error("Expected nonempty string");
	return value;
}

/** Load trusted commands by argv from an explicitly chosen file. */
export function readProfiles(path: string): Map<string, Profile> {
	const input: unknown = JSON.parse(readFileSync(path, "utf8"));
	const profiles = fields(input).profiles;
	if (!Array.isArray(profiles)) throw new Error("Expected profiles array");
	const result = new Map<string, Profile>();
	const defaults = new Set<number>();
	for (const value of profiles) {
		const p = fields(value);
		const id = text(p.id);
		if (!/^[\w.-]{1,64}$/.test(id) || result.has(id)) throw new Error(`Invalid or duplicate profile: ${id}`);
		if (p.version !== 1 && p.version !== 2) throw new Error(`Unsupported ACP version for ${id}`);
		if (!Array.isArray(p.args)) throw new Error(`Expected argv for ${id}`);
		const command = text(p.command);
		const mode = p.mode ?? "launch";
		if (mode !== "launch" && mode !== "attach") throw new Error(`Invalid profile mode: ${id}`);
		if (
			p.retireMs !== undefined &&
			(mode !== "launch" ||
				typeof p.retireMs !== "number" ||
				!Number.isInteger(p.retireMs) ||
				p.retireMs < 0 ||
				p.retireMs > 2_147_483_647)
		)
			throw new Error(`Invalid retireMs: ${id}`);
		if (p.default === true && (mode !== "launch" || defaults.has(p.version)))
			throw new Error(`Invalid default profile: ${id}`);
		if (p.default === true) defaults.add(p.version);
		result.set(id, {
			id,
			version: p.version,
			command: !isAbsolute(command) && /^\.{1,2}[\\/]/.test(command) ? resolve(dirname(path), command) : command,
			args: p.args.map(text),
			cwd: p.cwd === undefined ? undefined : resolve(dirname(path), text(p.cwd)),
			mode,
			retireMs: p.retireMs,
			default: p.default === true,
			registrationTokenFile:
				p.registrationTokenFile === undefined ? undefined : resolve(dirname(path), text(p.registrationTokenFile)),
		});
	}
	return result;
}
