/** Run the private catalog daemon in its own process. */
import { randomBytes, timingSafeEqual } from "node:crypto";
import { mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { join } from "node:path";
import { createNodeWebSocketUpgradeHandler } from "@agentclientprotocol/sdk/experimental/node";
import { AcpServer } from "@agentclientprotocol/sdk/experimental/server";
import { WebSocketServer } from "ws";
import { Catalog, claim } from "./catalog.ts";
import { fields, readProfiles, text } from "./config.ts";
import { Hub } from "./hub.ts";
import { maxPayload, statePaths } from "./local.ts";
import { router } from "./protocol.ts";

try {
	await serve(text(process.argv[2]));
} catch (error) {
	console.error(error instanceof Error ? error.message : String(error));
	process.exitCode = 1;
}

async function serve(config: string): Promise<void> {
	const { directory, readiness } = statePaths(config);
	mkdirSync(directory, { recursive: true, mode: 0o700 });
	const lock = claim(join(directory, "owner.sqlite"));
	if (!lock) return;
	const catalog = new Catalog(join(directory, "catalog.sqlite"));
	const profiles = readProfiles(config);
	const hub = new Hub(catalog, profiles);
	const token = randomBytes(32).toString("base64url");
	const acp = new AcpServer({ createAgent: () => router(hub) });
	const sockets = new WebSocketServer({ noServer: true, maxPayload });
	const upgrade = createNodeWebSocketUpgradeHandler(acp, sockets);
	const server = createServer(async (req, res) => {
		if (!admitted(req.headers.host, req.headers.origin, (server.address() as AddressInfo).port))
			return void res.writeHead(403).end();
		if (req.method === "GET" && req.url === "/ready" && match(req.headers.authorization, token)) {
			res.writeHead(204, { "x-pi-acp-hub": "1" }).end();
			return;
		}
		if (req.method !== "POST" || req.url !== "/register") return void res.writeHead(403).end();
		try {
			let raw = "";
			req.setEncoding("utf8");
			for await (const chunk of req) {
				raw += chunk;
				if (raw.length > 4096) throw new Error("Registration too large");
			}
			const data = fields(JSON.parse(raw));
			if (Object.keys(data).some((key) => key !== "profile" && key !== "sessionId"))
				throw new Error("Unexpected registration field");
			const id = text(data.profile);
			const file = profiles.get(id)?.registrationTokenFile;
			const grant = file && readFileSync(file, "utf8").trim();
			if (!grant || grant.length < 24 || !match(req.headers.authorization, grant))
				return void res.writeHead(403).end();
			const row = await hub.register(id, text(data.sessionId));
			res.writeHead(200, { "content-type": "application/json" }).end(JSON.stringify({ sessionId: row.id }));
		} catch {
			res.writeHead(400).end("Existing session could not be verified");
		}
	});
	server.on("upgrade", (req, socket, head) => {
		if (
			req.url !== "/acp" ||
			!admitted(req.headers.host, req.headers.origin, (server.address() as AddressInfo).port) ||
			!match(req.headers.authorization, token)
		) {
			socket.end("HTTP/1.1 403 Forbidden\r\nConnection: close\r\n\r\n");
			return;
		}
		upgrade(req, socket, head);
	});
	await new Promise<void>((ok, fail) => {
		server.once("error", fail);
		server.listen(0, "127.0.0.1", ok);
	});
	const pending = `${readiness}.${process.pid}.tmp`;
	writeFileSync(pending, JSON.stringify({ port: (server.address() as AddressInfo).port, token, pid: process.pid }), {
		mode: 0o600,
	});
	renameSync(pending, readiness);
	const stop = () => {
		for (const socket of sockets.clients) socket.terminate();
		server.close(() => {
			catalog.close();
			lock.close();
		});
	};
	process.once("SIGINT", stop);
	process.once("SIGTERM", stop);
}

function admitted(host: string | undefined, origin: string | undefined, port: number): boolean {
	return origin === undefined && host === `127.0.0.1:${port}`;
}

function match(value: string | undefined, token: string): boolean {
	const candidate = Buffer.from(value ?? "");
	const expected = Buffer.from(`Bearer ${token}`);
	return expected.length === candidate.length && timingSafeEqual(expected, candidate);
}
