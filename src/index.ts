import { DurableObject, env } from "cloudflare:workers";
import participantHtml from "./pages/participant.html?raw";
import presenterHtml from "./pages/presenter.html?raw";

export const QUESTION = "What kind of skill can we build for our daily work?";
export const CATEGORIES = ["Automation", "Writing", "Data & Reports", "Meetings", "Research", "Coding", "Other"];

const COOKIE = "presenter_token";
const MAX_TEXT = 280;
const MAX_NAME = 40;

interface Env {
	ROOM: DurableObjectNamespace<Room>;
	PRESENTER_PASSWORD: string;
}
const E = env as unknown as Env;

// ---------- auth helpers ----------
async function presenterToken(password: string): Promise<string> {
	const key = await crypto.subtle.importKey(
		"raw",
		new TextEncoder().encode(password),
		{ name: "HMAC", hash: "SHA-256" },
		false,
		["sign"],
	);
	const sig = await crypto.subtle.sign("HMAC", key, new TextEncoder().encode("presenter-session-v1"));
	return [...new Uint8Array(sig)].map((b) => b.toString(16).padStart(2, "0")).join("");
}

function safeEqual(a: string, b: string): boolean {
	const ea = new TextEncoder().encode(a);
	const eb = new TextEncoder().encode(b);
	if (ea.length !== eb.length) return false;
	let diff = 0;
	for (let i = 0; i < ea.length; i++) diff |= ea[i] ^ eb[i];
	return diff === 0;
}

function getCookie(req: Request, name: string): string | null {
	const header = req.headers.get("Cookie") || "";
	for (const part of header.split(";")) {
		const [k, ...v] = part.trim().split("=");
		if (k === name) return decodeURIComponent(v.join("="));
	}
	return null;
}

async function isPresenter(req: Request): Promise<boolean> {
	const pw = E.PRESENTER_PASSWORD;
	if (!pw) return false;
	const token = getCookie(req, COOKIE);
	if (!token) return false;
	return safeEqual(token, await presenterToken(pw));
}

function json(data: unknown, status = 200, headers: Record<string, string> = {}): Response {
	return new Response(JSON.stringify(data), {
		status,
		headers: { "Content-Type": "application/json", "Cache-Control": "no-store", ...headers },
	});
}

function html(body: string): Response {
	return new Response(body, {
		headers: { "Content-Type": "text/html; charset=utf-8", "Cache-Control": "no-store" },
	});
}

function room() {
	return E.ROOM.get(E.ROOM.idFromName("main"));
}

// ---------- Worker ----------
export default {
	async fetch(req: Request): Promise<Response> {
		const url = new URL(req.url);
		const path = url.pathname.replace(/\/+$/, "") || "/";

		if (path === "/" && req.method === "GET") return html(participantHtml);
		if (path === "/presenter" && req.method === "GET") return html(presenterHtml);
		if (path === "/health") return json({ ok: true });

		if (path === "/api/config") return json({ question: QUESTION, categories: CATEGORIES });

		if (path === "/api/login" && req.method === "POST") {
			let password = "";
			try {
				password = String(((await req.json()) as { password?: string }).password || "");
			} catch {
				return json({ ok: false, error: "Bad request" }, 400);
			}
			const expected = E.PRESENTER_PASSWORD;
			if (!expected || !safeEqual(password, expected)) {
				await new Promise((r) => setTimeout(r, 400));
				return json({ ok: false, error: "Wrong password" }, 401);
			}
			const token = await presenterToken(expected);
			const secure = url.protocol === "https:" ? "; Secure" : "";
			return json({ ok: true }, 200, {
				"Set-Cookie": `${COOKIE}=${token}; Path=/; HttpOnly; SameSite=Lax; Max-Age=43200${secure}`,
			});
		}

		if (path === "/api/logout" && req.method === "POST") {
			return json({ ok: true }, 200, { "Set-Cookie": `${COOKIE}=; Path=/; HttpOnly; SameSite=Lax; Max-Age=0` });
		}

		if (path === "/api/me") {
			return (await isPresenter(req)) ? json({ ok: true }) : json({ ok: false }, 401);
		}

		if (path === "/api/export.csv") {
			if (!(await isPresenter(req))) return json({ ok: false }, 401);
			return room().fetch("https://room/export");
		}

		if (path === "/ws") {
			if (req.headers.get("Upgrade")?.toLowerCase() !== "websocket") {
				return new Response("Expected WebSocket", { status: 426 });
			}
			const role = url.searchParams.get("role") === "presenter" ? "presenter" : "participant";
			if (role === "presenter" && !(await isPresenter(req))) {
				return new Response("Unauthorized", { status: 401 });
			}
			const clientId = (url.searchParams.get("cid") || "").slice(0, 64) || crypto.randomUUID();
			const fwd = new URL("https://room/ws");
			fwd.searchParams.set("role", role);
			fwd.searchParams.set("cid", clientId);
			return room().fetch(new Request(fwd, req));
		}

		return new Response("Not found", { status: 404 });
	},
} satisfies ExportedHandler;

// ---------- Durable Object ----------
type Role = "presenter" | "participant";
interface Attachment {
	role: Role;
	cid: string;
}
interface IdeaRow {
	id: number;
	text: string;
	category: string;
	name: string;
	client_id: string;
	created_at: number;
	hidden: number;
	votes: number;
}

export class Room extends DurableObject {
	sql: SqlStorage;
	lastSubmit = new Map<string, number>();

	constructor(ctx: DurableObjectState, envArg: unknown) {
		super(ctx, envArg as never);
		this.sql = ctx.storage.sql;
		this.sql.exec(`CREATE TABLE IF NOT EXISTS ideas (
			id INTEGER PRIMARY KEY AUTOINCREMENT,
			text TEXT NOT NULL,
			category TEXT NOT NULL,
			name TEXT NOT NULL,
			client_id TEXT NOT NULL,
			created_at INTEGER NOT NULL,
			hidden INTEGER NOT NULL DEFAULT 0
		)`);
		this.sql.exec(`CREATE TABLE IF NOT EXISTS votes (
			idea_id INTEGER NOT NULL,
			client_id TEXT NOT NULL,
			PRIMARY KEY (idea_id, client_id)
		)`);
		this.sql.exec(`CREATE TABLE IF NOT EXISTS meta (key TEXT PRIMARY KEY, value TEXT NOT NULL)`);
		ctx.setWebSocketAutoResponse(new WebSocketRequestResponsePair("ping", "pong"));
	}

	getMeta(key: string, fallback: string): string {
		const rows = this.sql.exec<{ value: string }>("SELECT value FROM meta WHERE key = ?", key).toArray();
		return rows.length ? rows[0].value : fallback;
	}
	setMeta(key: string, value: string) {
		this.sql.exec("INSERT INTO meta (key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value", key, value);
	}

	ideas(): IdeaRow[] {
		return this.sql
			.exec<IdeaRow>(
				`SELECT i.id, i.text, i.category, i.name, i.client_id, i.created_at, i.hidden,
					(SELECT COUNT(*) FROM votes v WHERE v.idea_id = i.id) AS votes
				 FROM ideas i ORDER BY i.id ASC`,
			)
			.toArray();
	}

	async fetch(req: Request): Promise<Response> {
		const url = new URL(req.url);
		if (url.pathname === "/export") return this.exportCsv();

		const role = (url.searchParams.get("role") as Role) || "participant";
		const cid = url.searchParams.get("cid") || crypto.randomUUID();
		const pair = new WebSocketPair();
		const [client, server] = Object.values(pair);
		this.ctx.acceptWebSocket(server, [role]);
		server.serializeAttachment({ role, cid } satisfies Attachment);
		this.sendState(server, role, cid);
		this.broadcast();
		return new Response(null, { status: 101, webSocket: client });
	}

	exportCsv(): Response {
		const esc = (v: unknown) => `"${String(v).replace(/"/g, '""')}"`;
		const lines = [["id", "idea", "category", "name", "likes", "hidden", "submitted_at"].join(",")];
		for (const i of this.ideas()) {
			lines.push(
				[i.id, esc(i.text), esc(i.category), esc(i.name), i.votes, i.hidden ? "yes" : "no", new Date(i.created_at).toISOString()].join(","),
			);
		}
		return new Response(lines.join("\n"), {
			headers: {
				"Content-Type": "text/csv; charset=utf-8",
				"Content-Disposition": `attachment; filename="brainstorm-ideas.csv"`,
			},
		});
	}

	participantCount(exclude?: WebSocket): number {
		return this.ctx.getWebSockets("participant").filter((w) => w !== exclude && w.readyState === WebSocket.OPEN).length;
	}

	buildState(role: Role, cid: string, exclude?: WebSocket) {
		const all = this.ideas();
		const myVotes = new Set(
			this.sql.exec<{ idea_id: number }>("SELECT idea_id FROM votes WHERE client_id = ?", cid).toArray().map((r) => r.idea_id),
		);
		const visible = role === "presenter" ? all : all.filter((i) => !i.hidden);
		const spotlightId = Number(this.getMeta("spotlight", "0")) || null;
		const spotlight = spotlightId ? visible.find((i) => i.id === spotlightId && !i.hidden) || null : null;
		return {
			type: "state",
			question: QUESTION,
			locked: this.getMeta("locked", "0") === "1",
			participants: this.participantCount(exclude),
			total: all.filter((i) => !i.hidden).length,
			spotlight: spotlight ? spotlight.id : null,
			ideas: visible.map((i) => ({
				id: i.id,
				text: i.text,
				category: i.category,
				name: i.name,
				votes: i.votes,
				hidden: !!i.hidden,
				mine: i.client_id === cid,
				voted: myVotes.has(i.id),
				at: i.created_at,
			})),
		};
	}

	sendState(ws: WebSocket, role: Role, cid: string, exclude?: WebSocket) {
		try {
			ws.send(JSON.stringify(this.buildState(role, cid, exclude)));
		} catch {
			/* socket gone */
		}
	}

	broadcast(exclude?: WebSocket) {
		for (const ws of this.ctx.getWebSockets()) {
			if (ws === exclude) continue;
			const att = ws.deserializeAttachment() as Attachment | null;
			if (!att) continue;
			this.sendState(ws, att.role, att.cid, exclude);
		}
	}

	sendError(ws: WebSocket, message: string) {
		try {
			ws.send(JSON.stringify({ type: "error", message }));
		} catch {
			/* ignore */
		}
	}

	async webSocketMessage(ws: WebSocket, raw: string | ArrayBuffer) {
		if (typeof raw !== "string") return;
		const att = ws.deserializeAttachment() as Attachment | null;
		if (!att) return;
		let msg: Record<string, unknown>;
		try {
			msg = JSON.parse(raw);
		} catch {
			return;
		}
		const type = String(msg.type || "");

		// ---- participant + presenter actions ----
		if (type === "submit") {
			if (this.getMeta("locked", "0") === "1" && att.role !== "presenter") {
				return this.sendError(ws, "Submissions are closed right now.");
			}
			const text = String(msg.text || "").trim().replace(/\s+/g, " ").slice(0, MAX_TEXT);
			if (text.length < 2) return this.sendError(ws, "Please write a bit more.");
			const name = String(msg.name || "").trim().slice(0, MAX_NAME) || "Anonymous";
			const category = CATEGORIES.includes(String(msg.category)) ? String(msg.category) : "Other";
			const now = Date.now();
			const last = this.lastSubmit.get(att.cid) || 0;
			if (now - last < 1500) return this.sendError(ws, "Slow down a little 🙂");
			this.lastSubmit.set(att.cid, now);
			const dup = this.sql
				.exec("SELECT id FROM ideas WHERE client_id = ? AND lower(text) = lower(?)", att.cid, text)
				.toArray();
			if (dup.length) return this.sendError(ws, "You already submitted that idea.");
			this.sql.exec(
				"INSERT INTO ideas (text, category, name, client_id, created_at) VALUES (?, ?, ?, ?, ?)",
				text,
				category,
				name,
				att.cid,
				now,
			);
			try {
				ws.send(JSON.stringify({ type: "submitted" }));
			} catch {
				/* ignore */
			}
			return this.broadcast();
		}

		if (type === "vote") {
			const id = Number(msg.id);
			const exists = this.sql.exec("SELECT id FROM ideas WHERE id = ? AND hidden = 0", id).toArray();
			if (!exists.length) return;
			const had = this.sql.exec("SELECT 1 FROM votes WHERE idea_id = ? AND client_id = ?", id, att.cid).toArray();
			if (had.length) this.sql.exec("DELETE FROM votes WHERE idea_id = ? AND client_id = ?", id, att.cid);
			else this.sql.exec("INSERT INTO votes (idea_id, client_id) VALUES (?, ?)", id, att.cid);
			return this.broadcast();
		}

		// ---- presenter-only actions ----
		if (att.role !== "presenter") return;
		const id = Number(msg.id);
		switch (type) {
			case "hide":
				this.sql.exec("UPDATE ideas SET hidden = ? WHERE id = ?", msg.hidden ? 1 : 0, id);
				break;
			case "delete":
				this.sql.exec("DELETE FROM votes WHERE idea_id = ?", id);
				this.sql.exec("DELETE FROM ideas WHERE id = ?", id);
				break;
			case "lock":
				this.setMeta("locked", msg.locked ? "1" : "0");
				break;
			case "spotlight":
				this.setMeta("spotlight", msg.id ? String(id) : "0");
				break;
			case "clear":
				this.sql.exec("DELETE FROM votes");
				this.sql.exec("DELETE FROM ideas");
				this.setMeta("spotlight", "0");
				break;
			default:
				return;
		}
		this.broadcast();
	}

	async webSocketClose(ws: WebSocket, code: number, reason: string) {
		try {
			ws.close(code, reason);
		} catch {
			/* already closed */
		}
		this.broadcast(ws);
	}

	async webSocketError(ws: WebSocket) {
		this.broadcast(ws);
	}
}
