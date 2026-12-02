/** Persistent picker metadata and OS-released single-process claim. */
import { randomUUID } from "node:crypto";
import { DatabaseSync } from "node:sqlite";

export type Version = 1 | 2;
export interface Row {
	id: string;
	profile: string;
	downstream: string;
	version: Version;
	cwd: string;
	title: string | null;
	updatedAt: string;
}

/** Hold a SQLite exclusive lock on a dedicated file until the owner exits. */
export function claim(path: string): DatabaseSync | undefined {
	const lock = new DatabaseSync(path);
	try {
		lock.exec("PRAGMA busy_timeout=0; BEGIN EXCLUSIVE");
		return lock;
	} catch (error) {
		lock.close();
		if (error instanceof Error && "errcode" in error && error.errcode === 5) return undefined;
		throw error;
	}
}

export class Catalog {
	private db: DatabaseSync;
	constructor(path: string) {
		this.db = new DatabaseSync(path);
		this.db.exec(`PRAGMA journal_mode=WAL; PRAGMA synchronous=FULL;
			CREATE TABLE IF NOT EXISTS routes (id TEXT PRIMARY KEY, profile TEXT NOT NULL, downstream TEXT NOT NULL,
			version INTEGER NOT NULL, cwd TEXT NOT NULL, title TEXT, updatedAt TEXT NOT NULL, UNIQUE(profile,downstream));
			CREATE INDEX IF NOT EXISTS route_page ON routes(version,id);
			CREATE TABLE IF NOT EXISTS creations (id TEXT PRIMARY KEY, profile TEXT NOT NULL, createdAt TEXT NOT NULL);`);
	}

	/** Record a create intent before a downstream call can have effects. */
	reserve(profile: string): string {
		const id = randomUUID();
		this.db.prepare("INSERT INTO creations VALUES (?, ?, ?)").run(id, profile, new Date().toISOString());
		return id;
	}

	/** Commit confirmed routing and clear its creation intent atomically. */
	confirm(ref: Omit<Row, "id">, intent?: string): Row {
		this.db.exec("BEGIN IMMEDIATE");
		try {
			this.db
				.prepare("INSERT INTO routes VALUES (?, ?, ?, ?, ?, ?, ?) ON CONFLICT(profile,downstream) DO NOTHING")
				.run(intent ?? randomUUID(), ref.profile, ref.downstream, ref.version, ref.cwd, ref.title, ref.updatedAt);
			const row = this.db
				.prepare("SELECT * FROM routes WHERE profile=? AND downstream=?")
				.get(ref.profile, ref.downstream) as unknown as Row;
			if (row.version !== ref.version || row.cwd !== ref.cwd) throw new Error("Conflicting saved session route");
			if (intent) this.db.prepare("DELETE FROM creations WHERE id=?").run(intent);
			this.db.exec("COMMIT");
			return row;
		} catch (error) {
			this.db.exec("ROLLBACK");
			throw error;
		}
	}

	get(id: string): Row | undefined {
		return this.db.prepare("SELECT * FROM routes WHERE id=?").get(id) as unknown as Row | undefined;
	}

	/** Return a stable keyset page without contacting a worker. */
	list(version: Version, cursor: string, cwd: string | null): { rows: Row[]; nextCursor?: string } {
		const rows = this.db
			.prepare("SELECT * FROM routes WHERE version=? AND id>? AND (? IS NULL OR cwd=?) ORDER BY id LIMIT 101")
			.all(version, cursor, cwd, cwd) as unknown as Row[];
		const more = rows.length > 100;
		if (more) rows.pop();
		return { rows, nextCursor: more ? rows.at(-1)?.id : undefined };
	}

	close(): void {
		this.db.close();
	}
}
