/** Route matched ACP connections without owning conversation history. */
import { RequestError } from "@agentclientprotocol/sdk";
import type { Catalog, Row, Version } from "./catalog.ts";
import { type Fields, fields, type Profile, text } from "./config.ts";
import { artifact, extensionMetadata, manager, manifest, supportsExtensions } from "./extension-route.ts";
import { Worker } from "./worker.ts";

export const hubCapability = "org.pi-acp.hub/profiles";
export const extensionCapability = manager;
const profileField = "org.pi-acp.hub/profile";
export interface Peer {
	version: Version;
	signal: AbortSignal;
	form: boolean;
	extensions: boolean;
	update(params: Fields): Promise<void>;
	ask(method: string, params: Fields, signal: AbortSignal): Promise<unknown>;
}
interface Attachment {
	peer: Peer;
	signal: AbortController;
}
interface Slot {
	worker?: Worker;
	retiring?: Promise<void>;
	timer?: NodeJS.Timeout;
	using: number;
	attachments: Map<string, Attachment>;
	waiters: Set<() => void>;
	initial?: { buffers: Map<string, Fields[]>; count: number };
}

export class Hub {
	private catalog: Catalog;
	private profiles: ReadonlyMap<string, Profile>;
	private slots = new Map<string, Slot>();
	private extensionRoutes = new WeakMap<Peer, { profile: Profile; offer: unknown; expires: number }>();
	constructor(catalog: Catalog, profiles: ReadonlyMap<string, Profile>) {
		this.catalog = catalog;
		this.profiles = profiles;
	}

	/** Serve only reviewed core operations and the version-matched profile list. */
	async request(peer: Peer, method: string, raw: unknown, signal: AbortSignal): Promise<unknown> {
		const params = fields(raw ?? {});
		switch (method) {
			case "_org.pi-acp.hub/list_profiles":
				return {
					profiles: [...this.profiles.values()]
						.filter((item) => item.version === peer.version && item.mode === "launch")
						.map(({ id, default: selected }) => ({ id, default: selected })),
				};
			case manifest:
				return this.extensionManifest(peer, params, signal);
			case artifact:
				return this.extensionArtifact(peer, params, signal);
			case "session/list":
				return this.list(peer.version, params);
			case "session/new":
				return this.create(peer, params);
			case "session/resume":
			case "session/load": {
				if (method !== (peer.version === 1 ? "session/load" : "session/resume")) break;
				const { row, profile } = this.route(peer, params);
				if (params.cwd !== row.cwd) throw RequestError.invalidParams(undefined, "Use the saved session workspace");
				return this.resume(peer, profile, row, method, params);
			}
			case "session/prompt":
			case "session/set_config_option":
			case "session/close": {
				if (method === "session/close" && peer.version !== 2) break;
				if (method === "session/prompt" && Object.hasOwn(params, "delivery"))
					throw RequestError.invalidParams(undefined, "Experimental prompt delivery unavailable");
				const { row, profile } = this.route(peer, params);
				const attachment = this.slot(profile).attachments.get(row.downstream);
				if (!attachment || attachment.peer !== peer || attachment.signal.signal.aborted) inactive();
				return this.use(profile, async (worker) => {
					if (attachment.signal.signal.aborted) inactive();
					const result = await worker.request(method, forwarded(params, row.downstream));
					if (method === "session/close") this.release(profile, row.downstream, attachment);
					return result;
				});
			}
		}
		throw new RequestError(-32601, "Method not found");
	}

	/** Deliver explicit cancellation only to the same attached session. */
	async cancel(peer: Peer, raw: unknown): Promise<void> {
		const { row, profile } = this.route(peer, fields(raw));
		const slot = this.slot(profile);
		if (slot.attachments.get(row.downstream)?.peer === peer) await slot.worker?.cancel({ sessionId: row.downstream });
	}

	/** Detach interactive ownership without interrupting downstream work. */
	detach(peer: Peer): void {
		this.extensionRoutes.delete(peer);
		for (const [id, slot] of this.slots)
			for (const [downstream, owner] of slot.attachments)
				if (owner.peer === peer) this.release(this.profiles.get(id)!, downstream, owner);
	}

	/** Register only an existing ID found through an authorized downstream ACP list. */
	register(id: string, downstream: string): Promise<Row> {
		const profile = this.profiles.get(id);
		if (!profile || !profile.registrationTokenFile) throw new Error("Unavailable registration profile");
		return this.use(profile, async (worker, caps) => {
			if (profile.version === 1 && !(caps.sessionCapabilities && fields(caps.sessionCapabilities).list))
				throw new Error("Downstream session listing unavailable");
			let cursor: string | undefined;
			const seen = new Set<string>();
			do {
				const page = await worker.request("session/list", cursor ? { cursor } : {});
				if (!Array.isArray(page.sessions)) throw new Error("Invalid downstream session list");
				const found = page.sessions.map(fields).find((candidate) => candidate.sessionId === downstream);
				if (found)
					return this.catalog.confirm({
						profile: id,
						downstream,
						version: profile.version,
						cwd: text(found.cwd),
						title: typeof found.title === "string" ? found.title : null,
						updatedAt: typeof found.updatedAt === "string" ? found.updatedAt : new Date().toISOString(),
					});
				cursor = page.nextCursor == null ? undefined : text(page.nextCursor);
				if (cursor && seen.has(cursor)) throw new Error("Repeated downstream cursor");
				if (cursor) seen.add(cursor);
			} while (cursor && seen.size < 1000);
			throw new Error("Existing session could not be verified");
		});
	}

	private list(version: Version, params: Fields): unknown {
		const page = this.catalog.list(
			version,
			params.cursor == null ? "" : text(params.cursor),
			params.cwd == null ? null : text(params.cwd),
		);
		return {
			nextCursor: page.nextCursor,
			sessions: page.rows.map((row) => ({
				sessionId: row.id,
				cwd: row.cwd,
				updatedAt: row.updatedAt,
				title: row.title ?? undefined,
				_meta: { [profileField]: row.profile },
			})),
		};
	}

	private async extensionManifest(peer: Peer, params: Fields, signal: AbortSignal): Promise<unknown> {
		if (!peer.extensions || (params.sessionId === undefined) === (params.profile === undefined))
			throw RequestError.invalidParams(undefined, "Select one extension profile or retained route");
		const profile =
			params.sessionId === undefined ? this.launchProfile(peer, params.profile) : this.route(peer, params).profile;
		this.extensionRoutes.delete(peer);
		return this.use(profile, async (worker, caps) => {
			signal.throwIfAborted();
			if (!supportsExtensions(caps)) return { profile: profile.id, supported: false };
			const offer = await worker.request(manifest, {}, signal);
			signal.throwIfAborted();
			this.extensionRoutes.set(peer, { profile, offer: offer.offer, expires: Date.now() + 300_000 });
			return { ...offer, profile: profile.id, supported: true };
		});
	}

	private async extensionArtifact(peer: Peer, params: Fields, signal: AbortSignal): Promise<unknown> {
		const route = this.extensionRoutes.get(peer);
		if (!route || route.expires <= Date.now() || route.offer !== params.offer)
			throw RequestError.invalidParams(undefined, "No matching selected extension offer");
		const { offer, id, digest, offset } = params;
		return this.use(route.profile, async (worker, caps) => {
			signal.throwIfAborted();
			if (this.extensionRoutes.get(peer) !== route || !supportsExtensions(caps))
				throw RequestError.invalidParams(undefined, "Extension route changed");
			return worker.request(artifact, { offer, id, digest, offset }, signal);
		});
	}

	private async extensionAdmission(
		peer: Peer,
		params: Fields,
		profile: Profile,
		worker: Worker,
		caps: Fields,
	): Promise<Fields | undefined> {
		if (!peer.extensions) return undefined;
		const bound = fields(params._meta ?? {})[manager];
		if (!supportsExtensions(caps)) {
			if (bound !== undefined)
				throw RequestError.invalidParams(undefined, "Selected extension manager no longer available");
			return undefined;
		}
		const offer = await worker.request(manifest, {}, AbortSignal.any([peer.signal, AbortSignal.timeout(6000)]));
		return extensionMetadata(params, offer, profile.id);
	}

	private launchProfile(peer: Peer, selected: unknown): Profile {
		const profile =
			selected === undefined
				? [...this.profiles.values()].find((item) => item.version === peer.version && item.default)
				: this.profiles.get(text(selected));
		if (!profile || profile.version !== peer.version || profile.mode !== "launch")
			throw RequestError.invalidParams(undefined, "Choose a compatible launch profile");
		return profile;
	}

	private create(peer: Peer, params: Fields): Promise<unknown> {
		const cwd = text(params.cwd);
		const profile = this.launchProfile(peer, fields(params._meta ?? {})[profileField]);
		return this.use(profile, async (worker, caps) => {
			const extension = await this.extensionAdmission(peer, params, profile, worker, caps);
			peer.signal.throwIfAborted();
			const slot = this.slot(profile);
			if (slot.initial) throw new RequestError(-32600, "A session creation is already in progress");
			const intent = this.catalog.reserve(profile.id);
			const initial = { buffers: new Map<string, Fields[]>(), count: 0 };
			slot.initial = initial;
			try {
				const result = await worker.request("session/new", forwarded(params, undefined, extension));
				const downstream = text(result.sessionId);
				const row = this.catalog.confirm(
					{
						profile: profile.id,
						downstream,
						version: profile.version,
						cwd,
						title: null,
						updatedAt: new Date().toISOString(),
					},
					intent,
				);
				if (!peer.signal.aborted) {
					this.attach(profile, row, peer);
					for (const update of initial.buffers.get(downstream) ?? [])
						await peer.update({ ...update, sessionId: row.id });
				}
				return { ...result, sessionId: row.id };
			} catch (error) {
				console.error(`Creation ${intent} did not complete locally; inspect downstream before retrying`);
				throw error;
			} finally {
				slot.initial = undefined;
			}
		});
	}

	private resume(peer: Peer, profile: Profile, row: Row, method: string, params: Fields): Promise<unknown> {
		return this.use(profile, async (worker, caps) => {
			peer.signal.throwIfAborted();
			if (profile.version === 1 && caps.loadSession !== true) throw new Error("Downstream session load unavailable");
			if (profile.version === 2 && !caps.session) throw new Error("Downstream session resume unavailable");
			const extension = await this.extensionAdmission(peer, params, profile, worker, caps);
			peer.signal.throwIfAborted();
			const owner = this.attach(profile, row, peer);
			try {
				const result = await worker.request(
					method,
					forwarded({ ...params, cwd: row.cwd }, row.downstream, extension),
				);
				return result.sessionId === undefined ? result : { ...result, sessionId: row.id };
			} catch (error) {
				this.release(profile, row.downstream, owner);
				throw error;
			}
		});
	}

	private publicIds = new WeakMap<Attachment, string>();
	private attach(profile: Profile, row: Row, peer: Peer): Attachment {
		const slot = this.slot(profile);
		const prior = slot.attachments.get(row.downstream);
		if (prior && prior.peer !== peer && !prior.peer.signal.aborted)
			throw new RequestError(-32600, "Session already attached", { reason: "session_busy" });
		prior?.signal.abort();
		const now = { peer, signal: new AbortController() };
		slot.attachments.set(row.downstream, now);
		this.publicIds.set(now, row.id);
		for (const wake of slot.waiters) wake();
		return now;
	}

	private release(profile: Profile, id: string, owner: Attachment): void {
		const slot = this.slot(profile);
		if (slot.attachments.get(id) !== owner) return;
		slot.attachments.delete(id);
		owner.signal.abort();
		this.schedule(profile, slot);
	}

	private route(peer: Peer, params: Fields): { row: Row; profile: Profile } {
		const row = this.catalog.get(text(params.sessionId));
		if (!row) inactive();
		const profile = this.profiles.get(row.profile);
		if (!profile || profile.version !== row.version || peer.version !== row.version)
			throw RequestError.invalidParams(undefined, "Saved profile or ACP version unavailable");
		return { row, profile };
	}

	private async use<T>(profile: Profile, task: (worker: Worker, capabilities: Fields) => Promise<T>): Promise<T> {
		const slot = this.slot(profile);
		slot.using++;
		clearTimeout(slot.timer);
		slot.timer = undefined;
		try {
			if (slot.retiring) await slot.retiring;
			const worker = slot.worker ?? this.launch(profile, slot);
			return await task(worker, await worker.ready);
		} finally {
			slot.using--;
			this.schedule(profile, slot);
		}
	}

	private launch(profile: Profile, slot: Slot): Worker {
		const worker = new Worker(profile, {
			update: async (raw) => {
				const params = fields(raw);
				const id = text(params.sessionId);
				const owner = slot.attachments.get(id);
				if (owner && !owner.peer.signal.aborted && !owner.signal.signal.aborted) {
					await owner.peer
						.update({ ...params, sessionId: this.publicIds.get(owner)! })
						.catch(() => this.release(profile, id, owner));
				} else if (slot.initial && slot.initial.count < 64) {
					const updates = slot.initial.buffers.get(id) ?? [];
					updates.push(params);
					slot.initial.buffers.set(id, updates);
					slot.initial.count++;
				}
			},
			interaction: (method, raw, signal) => this.interact(profile, slot, method, raw, signal),
			exit: () => {
				if (slot.worker !== worker) return;
				slot.worker = undefined;
				for (const [id, owner] of slot.attachments) this.release(profile, id, owner);
			},
		});
		slot.worker = worker;
		return worker;
	}

	private async interact(
		profile: Profile,
		slot: Slot,
		method: string,
		raw: unknown,
		signal: AbortSignal,
	): Promise<unknown> {
		if (!["session/request_permission", "elicitation/create"].includes(method))
			throw new RequestError(-32601, "Method not found");
		const params = fields(raw);
		const id = text(params.sessionId);
		slot.using++;
		try {
			for (;;) {
				const owner = await waitForOwner(slot, id, signal);
				if (method === "elicitation/create" && (params.mode !== "form" || !owner.peer.form))
					return { action: "cancel" };
				const attempt = AbortSignal.any([signal, owner.peer.signal, owner.signal.signal]);
				try {
					const result = await owner.peer.ask(
						method,
						{ ...params, sessionId: this.publicIds.get(owner)! },
						attempt,
					);
					if (!attempt.aborted && slot.attachments.get(id) === owner) return result;
				} catch (error) {
					if (!attempt.aborted || signal.aborted) throw error;
				}
			}
		} finally {
			slot.using--;
			this.schedule(profile, slot);
		}
	}

	private schedule(profile: Profile, slot: Slot): void {
		if (
			!slot.worker?.alive ||
			profile.mode !== "launch" ||
			profile.retireMs === undefined ||
			slot.using ||
			slot.attachments.size ||
			slot.timer ||
			slot.retiring
		)
			return;
		slot.timer = setTimeout(
			() => {
				slot.timer = undefined;
				const worker = slot.worker;
				if (!worker || slot.using || slot.attachments.size) return;
				slot.retiring = worker
					.retire()
					.then(() => {})
					.catch(() => {})
					.finally(() => {
						slot.retiring = undefined;
						this.schedule(profile, slot);
					});
			},
			Math.max(profile.retireMs, 100),
		);
		slot.timer.unref();
	}

	private slot(profile: Profile): Slot {
		let slot = this.slots.get(profile.id);
		if (!slot) {
			slot = { using: 0, attachments: new Map(), waiters: new Set() };
			this.slots.set(profile.id, slot);
		}
		return slot;
	}
}

function waitForOwner(slot: Slot, id: string, signal: AbortSignal): Promise<Attachment> {
	return new Promise((resolve, reject) => {
		const check = () => {
			const owner = slot.attachments.get(id);
			if (!signal.aborted && (!owner || owner.peer.signal.aborted)) return;
			slot.waiters.delete(check);
			signal.removeEventListener("abort", check);
			if (signal.aborted) reject(RequestError.requestCancelled());
			else resolve(owner!);
		};
		slot.waiters.add(check);
		signal.addEventListener("abort", check, { once: true });
		check();
	});
}

function forwarded(params: Fields, id?: string, extension?: Fields): Fields {
	const { _meta, ...request } = params;
	if (extension) request._meta = extension;
	if (id !== undefined) request.sessionId = id;
	return request;
}

function inactive(): never {
	throw new RequestError(-32002, "Unknown or inactive session");
}
