/** Independent process registers one pre-existing fixture session through the local API. */
import { readFile } from "node:fs/promises";

const [port, grant] = process.argv.slice(2);
const result = await fetch(`http://127.0.0.1:${port}/register`, {
	method: "POST",
	headers: { "content-type": "application/json", authorization: `Bearer ${(await readFile(grant, "utf8")).trim()}` },
	body: JSON.stringify({ profile: "registered", sessionId: "autonomous" }),
});
if (!result.ok) throw new Error(`Registration rejected: ${result.status}`);
console.log(await result.text());
