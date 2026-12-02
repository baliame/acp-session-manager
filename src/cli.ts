#!/usr/bin/env node
/** Activate the local session manager and relay ACP stdio to its private transport. */
import { spawn } from "node:child_process";
import { once } from "node:events";
import { readFileSync } from "node:fs";
import { request } from "node:http";
import { resolve } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { fileURLToPath } from "node:url";
import { parseArgs } from "node:util";
import { fields, text } from "./config.ts";
import { statePaths } from "./local.ts";
import { relay } from "./relay.ts";

interface Endpoint {
	port: number;
	token: string;
}

const daemon = fileURLToPath(new URL("./daemon.js", import.meta.url));
const { positionals, values } = parseArgs({
	allowPositionals: true,
	options: {
		config: { type: "string" },
		profile: { type: "string" },
		session: { type: "string" },
		"grant-file": { type: "string" },
		help: { type: "boolean" },
	},
});

try {
	const [mode = "connect"] = positionals;
	if (values.help)
		console.log(
			"acp-session-manager connect|serve --config <file>\nacp-session-manager register --config <file> --profile <id> --session <id> --grant-file <file>",
		);
	else {
		if (positionals.length > 1 || !["connect", "serve", "register"].includes(mode) || !values.config)
			throw new Error("Use --help; explicit --config required");
		const config = resolve(values.config);
		if (mode === "serve") await foreground(config);
		else {
			const endpoint = await activate(statePaths(config).readiness, config);
			if (mode === "connect") await relay(endpoint);
			else {
				if (!(values.profile && values.session && values["grant-file"]))
					throw new Error("Register needs --profile, --session and --grant-file");
				const result = await fetch(`http://127.0.0.1:${endpoint.port}/register`, {
					method: "POST",
					headers: {
						"content-type": "application/json",
						Authorization: `Bearer ${readFileSync(values["grant-file"], "utf8").trim()}`,
					},
					body: JSON.stringify({ profile: values.profile, sessionId: values.session }),
					signal: AbortSignal.timeout(10_000),
				});
				const body = await result.text();
				if (!result.ok) throw new Error(`Registration rejected (${result.status}): ${body}`);
				console.log(body);
			}
		}
	}
} catch (error) {
	console.error(error instanceof Error ? error.message : String(error));
	process.exitCode = 1;
}

async function foreground(config: string): Promise<void> {
	const child = spawn(process.execPath, [daemon, config], { stdio: "inherit" });
	const interrupt = () => child.kill("SIGINT");
	const terminate = () => child.kill("SIGTERM");
	process.once("SIGINT", interrupt);
	process.once("SIGTERM", terminate);
	try {
		const [code] = await once(child, "exit");
		process.exitCode = code ?? 1;
	} finally {
		process.off("SIGINT", interrupt);
		process.off("SIGTERM", terminate);
	}
}

async function activate(path: string, config: string): Promise<Endpoint> {
	const current = await ready(path);
	if (current) return current;
	const child = spawn(process.execPath, [daemon, config], { detached: true, stdio: "ignore", windowsHide: true });
	child.on("error", () => {});
	child.unref();
	const deadline = Date.now() + 5000;
	while (Date.now() < deadline) {
		const endpoint = await ready(path);
		if (endpoint) return endpoint;
		await delay(15);
	}
	throw new Error("ACP Session Manager did not become ready; verify the profile or run 'serve' to see diagnostics");
}

async function ready(path: string): Promise<Endpoint | undefined> {
	try {
		const data = fields(JSON.parse(readFileSync(path, "utf8")));
		if (typeof data.port !== "number" || !Number.isInteger(data.port) || data.port < 1 || data.port > 65535) return;
		const token = text(data.token);
		if (!/^[\w-]{43}$/.test(token)) return;
		const { port } = data;
		return await new Promise<Endpoint | undefined>((resolve) => {
			const probe = request(
				{
					host: "127.0.0.1",
					port,
					path: "/ready",
					agent: false,
					headers: { Authorization: `Bearer ${token}` },
					signal: AbortSignal.timeout(200),
				},
				(response) => {
					response.resume();
					resolve(
						response.statusCode === 204 && response.headers["x-pi-acp-hub"] === "1" ? { port, token } : undefined,
					);
				},
			);
			probe.on("error", () => resolve(undefined));
			probe.end();
		});
	} catch {
		/* Missing or stale readiness is not ownership evidence. */
	}
}
