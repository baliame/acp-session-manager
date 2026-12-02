/** Validate the finite extension-manager envelope at the catalog boundary. */
import { RequestError } from "@agentclientprotocol/sdk";
import { type Fields, fields } from "./config.ts";

export const manager = "org.pi-acp.extensions/manage";
export const manifest = "_org.pi-acp.extensions/manifest";
export const artifact = "_org.pi-acp.extensions/read_artifact";

/** Read only the negotiated management capability. */
export function supportsExtensions(capabilities: Fields): boolean {
	const meta = capabilities._meta;
	if (!meta) return false;
	const value = fields(meta)[manager];
	return !!value && fields(value).version === 1;
}

/** Validate the active subset before reserving a route or attaching to a session. */
export function extensionMetadata(params: Fields, offer: Fields, profile: string): Fields {
	const binding = fields(fields(params._meta ?? {})[manager] ?? {});
	const { enabled } = binding;
	if (
		binding.profile !== profile ||
		binding.offer !== offer.offer ||
		!Array.isArray(enabled) ||
		enabled.length > 64 ||
		!Array.isArray(offer.packages) ||
		typeof offer.offer !== "string"
	)
		throw RequestError.invalidParams(undefined, "Extension offer changed; connect again to the selected profile");
	const keys = new Map(
		offer.packages.map((value) => {
			const entry = fields(value);
			return [entry.id, entry];
		}),
	);
	const subset = enabled.map((value) => {
		const { id, version, digest } = fields(value);
		const match = keys.get(id);
		if (!match || match.version !== version || match.digest !== digest) throw RequestError.invalidParams();
		keys.delete(id);
		return { id, version, digest };
	});
	return { [manager]: { offer: offer.offer, enabled: subset } };
}
