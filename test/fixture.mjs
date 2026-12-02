/** Independent ACP fixture with stable colliding IDs and a configurable version. */
import { appendFileSync } from "node:fs";
import { createInterface } from "node:readline";

const [versionArg, cwd, marker] = process.argv.slice(2);
const version = Number(versionArg);
const send = (value) => process.stdout.write(`${JSON.stringify({ jsonrpc: "2.0", ...value })}\n`);
const sessions = new Set(["autonomous"]);
const pending = new Map();
const update = (sessionId, content) =>
	send({
		method: "session/update",
		params: {
			sessionId,
			update: {
				sessionUpdate: "agent_message_chunk",
				content: { type: "text", text: content },
				...(version === 2 ? { messageId: "fixture-msg" } : {}),
			},
		},
	});
if (marker) appendFileSync(marker, `${process.pid}\n`);
createInterface({ input: process.stdin }).on("line", (line) => {
	const { id, method, params = {}, result } = JSON.parse(line);
	const reply = (result) => send({ id, result });
	if (!method) {
		pending.get(id)?.(result);
		pending.delete(id);
		return;
	}
	switch (method) {
		case "initialize":
			return reply(
				version === 1
					? { protocolVersion: 1, agentCapabilities: { loadSession: true, sessionCapabilities: { list: {} } } }
					: {
							protocolVersion: 2,
							info: { name: "independent-fixture", version: "1" },
							capabilities: { session: {} },
						},
			);
		case "session/new":
			sessions.add("2");
			return reply({ sessionId: "2" });
		case "session/list":
			return reply({
				sessions: [...sessions].map((sessionId) => ({ sessionId, cwd, title: "Independent fixture" })),
			});
		case "session/load":
		case "session/resume":
			update(params.sessionId, "fixture history");
			return reply({});
		case "session/close":
			return reply({});
		case "session/prompt": {
			const end = (text) => {
				update(params.sessionId, text);
				if (version === 1) reply({ stopReason: "end_turn" });
				else
					send({
						method: "session/update",
						params: {
							sessionId: params.sessionId,
							update: { sessionUpdate: "state_update", state: "idle", stopReason: "end_turn" },
						},
					});
			};
			if (version === 2) reply({ messageId: "prompt-1" });
			if (!JSON.stringify(params.prompt).includes("permission")) return end("fixture reply");
			pending.set(1, (value) => end(value?.outcome?.optionId === "allow" ? "allowed" : "not allowed"));
			const call = { toolCallId: "f1", title: "Fixture" };
			send({
				id: 1,
				method: "session/request_permission",
				params: {
					sessionId: params.sessionId,
					...(version === 1
						? { toolCall: call }
						: { title: "Fixture", subject: { type: "tool_call", toolCall: call } }),
					options: [{ optionId: "allow", name: "Allow", kind: "allow_once" }],
				},
			});
			return;
		}
		case "session/cancel":
			return;
		default:
			return send({ id, error: { code: -32601, message: "Method not found" } });
	}
});
