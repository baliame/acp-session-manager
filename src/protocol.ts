/** ACP agent endpoint for a version-matched hub connection. */
import * as v1 from "@agentclientprotocol/sdk";
import * as v2 from "@agentclientprotocol/sdk/experimental/v2";
import { type Fields, fields } from "./config.ts";
import { supportsExtensions } from "./extension-route.ts";
import { extensionCapability, type Hub, hubCapability, type Peer } from "./hub.ts";

const info = { name: "acp-session-manager", version: "0.1.0" };
const meta = { [hubCapability]: { version: 1 }, [extensionCapability]: { version: 1 } };

/** Each ACP connection owns its authenticated attachments and callback correlation. */
export function router(hub: Hub): v2.AgentProtocolRouter {
	let first: Peer;
	let second: Peer;
	const firstLife = new AbortController();
	const secondLife = new AbortController();
	const one = v1
		.agent()
		.onRequest("initialize", ({ params, client }) => {
			first ??= peer(1, client, firstLife.signal, params.clientCapabilities);
			return {
				protocolVersion: 1,
				agentInfo: info,
				agentCapabilities: { loadSession: true, sessionCapabilities: { list: {} }, _meta: meta },
			};
		})
		.onConnect((connected) => {
			void connected.closed.then(() => {
				firstLife.abort();
				if (first) hub.detach(first);
			});
		})
		.onRequest("*", ({ method, params, signal }) => hub.request(first, method, params, signal))
		.onNotification("session/cancel", ({ params }) => hub.cancel(first, params));
	const two = v2
		.agent()
		.onRequest("initialize", ({ params, client }) => {
			second ??= peer(2, client, secondLife.signal, params.capabilities);
			return { protocolVersion: 2, info, capabilities: { session: {}, _meta: meta } };
		})
		.onConnect((connected) => {
			void connected.closed.then(() => {
				secondLife.abort();
				if (second) hub.detach(second);
			});
		})
		.onRequest("*", ({ method, params, signal }) => hub.request(second, method, params, signal))
		.onNotification("session/cancel", ({ params }) => hub.cancel(second, params));
	return v2.agentProtocolRouter().withV1(one).withV2(two);
}

interface DynamicContext {
	request(
		method: `_${string}`,
		params: Fields,
		options: { cancellationSignal: AbortSignal; stopWaitingOnCancel: true },
	): Promise<unknown>;
	notify(method: `_${string}`, params: Fields): Promise<void>;
}

function peer(version: 1 | 2, context: DynamicContext, signal: AbortSignal, capabilities?: unknown): Peer {
	const declaration = (capabilities as Fields | undefined)?.elicitation as Fields | undefined;
	return {
		version,
		signal,
		form: !!declaration?.form,
		extensions: supportsExtensions(fields(capabilities ?? {})),
		update: (params) => context.notify("session/update" as `_${string}`, params),
		ask: (method, params, signal) =>
			context.request(method as `_${string}`, params, { cancellationSignal: signal, stopWaitingOnCancel: true }),
	};
}
