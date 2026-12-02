/** Reframe JSONL as text WebSocket messages without loading either ACP binding in the connector. */
import { on, once } from "node:events";
import { WebSocket } from "ws";
import { maxPayload } from "./local.ts";

/** Relay complete frames without changing any ACP payload or retrying requests. */
export async function relay(endpoint: { port: number; token: string }): Promise<void> {
	const socket = new WebSocket(`ws://127.0.0.1:${endpoint.port}/acp`, {
		handshakeTimeout: 2000,
		headers: { Authorization: `Bearer ${endpoint.token}` },
		maxPayload,
	});
	const incoming = on(socket, "message", { close: ["close"], highWaterMark: 8, lowWaterMark: 1 });
	try {
		await once(socket, "open");
		await Promise.race([send(socket), receive(incoming)]);
	} finally {
		await incoming.return?.();
		process.stdin.destroy();
		socket.close();
	}
}

async function send(socket: WebSocket): Promise<void> {
	const fragments: Buffer[] = [];
	let size = 0;
	for await (const chunk of process.stdin as AsyncIterable<Buffer>) {
		let start = 0;
		while (start < chunk.length) {
			const end = chunk.indexOf(10, start);
			const part = chunk.subarray(start, end === -1 ? chunk.length : end);
			size += part.length;
			if (size > maxPayload) throw new Error("ACP frame exceeds the connector limit");
			if (part.length) fragments.push(part);
			if (end === -1) break;
			if (size) {
				const frame = Buffer.concat(fragments, size);
				if (frame.toString("utf8").trim())
					await new Promise<void>((ok, fail) =>
						socket.send(frame, { binary: false }, (err) => (err ? fail(err) : ok())),
					);
			}
			fragments.length = 0;
			size = 0;
			start = end + 1;
		}
	}
}

async function receive(incoming: AsyncIterable<unknown[]>): Promise<void> {
	for await (const [frame, binary] of incoming) {
		if (binary || !Buffer.isBuffer(frame)) throw new Error("Expected a text ACP frame");
		const output = Buffer.concat([frame, Buffer.from("\n")]);
		await new Promise<void>((ok, fail) => process.stdout.write(output, (err) => (err ? fail(err) : ok())));
	}
}
