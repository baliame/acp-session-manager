/** One same-version ACP client connection to a configured subprocess. */
import { type ChildProcessWithoutNullStreams, spawn } from "node:child_process";
import { Readable, Writable } from "node:stream";
import * as v1 from "@agentclientprotocol/sdk";
import * as v2 from "@agentclientprotocol/sdk/experimental/v2";
import { type Fields, fields, type Profile } from "./config.ts";

export const idleCapability = "org.pi-acp.worker/idle-exit";
const idleMethod = "_org.pi-acp.worker/prepare_idle_exit";

interface Hooks {
	update(params: unknown): Promise<void>;
	interaction(method: string, params: unknown, signal: AbortSignal): Promise<unknown>;
	exit(): void;
}

export class Worker {
	readonly process: ChildProcessWithoutNullStreams;
	readonly ready: Promise<Fields>;
	readonly exited: Promise<void>;
	private downstream: v1.ClientConnection | v2.ClientConnection;
	private rpc: {
		request(
			method: `_${string}`,
			params: Fields,
			options?: { cancellationSignal: AbortSignal; stopWaitingOnCancel: true },
		): Promise<unknown>;
	};
	private exitedAlready = false;

	constructor(profile: Profile, hooks: Hooks) {
		const child = spawn(profile.command, profile.args, {
			cwd: profile.cwd,
			stdio: "pipe",
			shell: false,
			windowsHide: true,
		});
		this.process = child;
		// stdout belongs to ACP. Do not mix downstream diagnostics with the connector's protocol stream.
		child.stderr.resume();
		child.stdin.on("error", () => {});
		const stream = v1.ndJsonStream(Writable.toWeb(child.stdin), Readable.toWeb(child.stdout));
		const v = profile.version;
		this.downstream =
			v === 1
				? v1
						.client()
						.onNotification("session/update", ({ params }) => hooks.update(params))
						.onRequest(
							"session/request_permission",
							async ({ params, signal }) =>
								(await hooks.interaction(
									"session/request_permission",
									params,
									signal,
								)) as v1.RequestPermissionResponse,
						)
						.onRequest("*", ({ method, params, signal }) => hooks.interaction(method, params, signal))
						.connect(stream)
				: v2
						.client()
						.onNotification("session/update", ({ params }) => hooks.update(params))
						.onRequest(
							"session/request_permission",
							async ({ params, signal }) =>
								(await hooks.interaction(
									"session/request_permission",
									params,
									signal,
								)) as v2.RequestPermissionResponse,
						)
						.onRequest(
							"elicitation/create",
							async ({ params, signal }) =>
								(await hooks.interaction("elicitation/create", params, signal)) as v2.CreateElicitationResponse,
						)
						.connect(stream);
		this.rpc = this.downstream.agent;
		this.exited = new Promise((resolve) =>
			child.once("close", () => {
				this.exitedAlready = true;
				this.downstream.close();
				try {
					hooks.exit();
				} finally {
					resolve();
				}
			}),
		);
		child.on("error", (error) => this.downstream.close(error));
		this.ready = this.initialize(v);
	}

	/** Forward a method selected by the hub's finite routing matrix. */
	async request(method: string, params: Fields, signal?: AbortSignal): Promise<Fields> {
		// The SDK dispatches by the actual method at runtime; the alias selects its dynamic overload.
		return fields(
			await this.rpc.request(
				method as `_${string}`,
				params,
				signal ? { cancellationSignal: signal, stopWaitingOnCancel: true } : undefined,
			),
		);
	}

	/** Forward explicit cancellation separately from transport teardown. */
	cancel(params: { sessionId: string }): Promise<void> {
		return this.downstream.agent.notify("session/cancel", params);
	}

	/** Close stdin only after a positive reservation from a compatible worker. */
	async retire(): Promise<boolean> {
		const caps = await this.ready;
		const idle = caps._meta && fields(caps._meta)[idleCapability];
		if (!idle || fields(idle).version !== 1) return false;
		const reply = await this.request(idleMethod, {}, AbortSignal.timeout(2000));
		if (reply.accepted !== true) return false;
		this.process.stdin.end();
		await this.exited;
		return true;
	}

	get alive(): boolean {
		return !this.exitedAlready;
	}

	private async initialize(version: 1 | 2): Promise<Fields> {
		const info = { name: "acp-session-manager", version: "0.1.0" };
		const options = { cancellationSignal: AbortSignal.timeout(6000), stopWaitingOnCancel: true } as const;
		const params =
			version === 1
				? { protocolVersion: 1, clientInfo: info, clientCapabilities: { elicitation: { form: {} } } }
				: { protocolVersion: 2, info, capabilities: { elicitation: { form: {} } } };
		try {
			const result = fields(await this.rpc.request("initialize" as `_${string}`, params, options));
			if (result.protocolVersion !== version)
				throw v1.RequestError.invalidParams(undefined, "ACP version mismatch; hub does not translate");
			return fields((version === 1 ? result.agentCapabilities : result.capabilities) ?? {});
		} catch (error) {
			this.downstream.close(error);
			this.process.stdin.end();
			throw error;
		}
	}
}
