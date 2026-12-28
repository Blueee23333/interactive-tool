import { DurableObject, env } from "cloudflare:workers";
import joinHtml from "./pages/join.html?raw";
import roomHtml from "./pages/room.html?raw";
import hostHtml from "./pages/host.html?raw";
import consoleHtml from "./pages/console.html?raw";
import analyticsHtml from "./pages/analytics.html?raw";
import appCss from "./pages/app.css.txt?raw";
import uiJs from "./pages/ui.js.txt?raw";
import { AVATAR_IMAGES } from "./pages/avatars.ts";

const COOKIE = "presenter_token";

export const APP_NAME = "Notes";
export const DEFAULT_MAIN_QUESTION = "What skills or workflows could we build to make our daily work easier?";
export const DEFAULT_QA_CONFIG = {
	r1Prompt: "How relevant was today’s training to your daily work?",
	r2Prompt: "How confident do you feel about using AI in your daily tasks after today?",
	q1Prompt: "Which topics would you like to explore in future sessions?",
	q1Options: [
		"Prompting techniques & best practices (getting more accurate, reliable outputs)",
		"Role-specific daily work use cases (real examples from teams like mine)",
		"Building custom skills & automated workflows (turning repetitive tasks into reusable tools)",
		"Integrating AI with our existing tools (e.g., Excel, PowerPoint, email)",
		"Data privacy, security & safe usage (what can and cannot be shared)",
	],
	q2Prompt: "What is one thing we could improve for future sessions? (Optional)",
};

interface Env {
	ROOM: DurableObjectNamespace<Room>;
	REGISTRY: DurableObjectNamespace<Registry>;
	PRESENTER_PASSWORD: string;
}
const E = env as unknown as Env;

// ---------------------------------------------------------------- helpers
async function presenterToken(password: string): Promise<string> {
	const key = await crypto.subtle.importKey("raw", new TextEncoder().encode(password), { name: "HMAC", hash: "SHA-256" }, false, ["sign"]);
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
	for (const part of (req.headers.get("Cookie") || "").split(";")) {
		const [k, ...v] = part.trim().split("=");
		if (k === name) return decodeURIComponent(v.join("="));
	}
	return null;
}
async function isPresenter(req: Request): Promise<boolean> {
	const pw = E.PRESENTER_PASSWORD;
	const token = getCookie(req, COOKIE);
	if (!pw || !token) return false;
	return safeEqual(token, await presenterToken(pw));
}
function json(data: unknown, status = 200, headers: Record<string, string> = {}): Response {
	return new Response(JSON.stringify(data), { status, headers: { "Content-Type": "application/json", "Cache-Control": "no-store", ...headers } });
}
function asset(body: string, type: string, cache = "no-store"): Response {
	return new Response(body, { headers: { "Content-Type": type, "Cache-Control": cache } });
}
export function normalizeCode(raw: string): string {
	return String(raw || "").toUpperCase().replace(/[^A-Z0-9-]/g, "").slice(0, 12);
}
function randomCode(): string {
	const alphabet = "ABCDEFGHJKLMNPQRSTUVWXYZ23456789";
	const bytes = crypto.getRandomValues(new Uint8Array(6));
	return [...bytes].map((b) => alphabet[b % alphabet.length]).join("");
}
const registry = () => E.REGISTRY.get(E.REGISTRY.idFromName("global"));
const roomStub = (code: string) => E.ROOM.get(E.ROOM.idFromName("room:" + code));

// ---------------------------------------------------------------- worker
export default {
	async fetch(req: Request): Promise<Response> {
		const url = new URL(req.url);
		const path = url.pathname.replace(/\/+$/, "") || "/";
		const method = req.method;

		// pages & assets
		if (method === "GET") {
			if (path === "/") return asset(joinHtml, "text/html; charset=utf-8");
			if (/^\/r\/[A-Za-z0-9-]{1,12}$/.test(path)) return asset(roomHtml, "text/html; charset=utf-8");
			if (path === "/host") return asset(hostHtml, "text/html; charset=utf-8");
			if (path === "/host/analytics") return asset(analyticsHtml, "text/html; charset=utf-8");
			if (/^\/host\/[A-Za-z0-9-]{1,12}$/.test(path)) return asset(consoleHtml, "text/html; charset=utf-8");
			if (path === "/presenter") return Response.redirect(url.origin + "/host", 302);
			if (path === "/static/app.css") return asset(appCss, "text/css; charset=utf-8", "public, max-age=60");
			if (path === "/static/ui.js") return asset(uiJs, "text/javascript; charset=utf-8", "public, max-age=60");
			const avMatch = path.match(/^\/static\/avatars\/([a-z0-9_-]+)\.jpg$/);
			if (avMatch && AVATAR_IMAGES[avMatch[1]]) {
				const bin = Uint8Array.from(atob(AVATAR_IMAGES[avMatch[1]]), (c) => c.charCodeAt(0));
				return new Response(bin, { headers: { "Content-Type": "image/jpeg", "Cache-Control": "public, max-age=86400" } });
			}
			if (path === "/health") return json({ ok: true, app: APP_NAME });
		}

		// auth
		if (path === "/api/login" && method === "POST") {
			let password = "";
			try {
				password = String(((await req.json()) as { password?: string }).password || "");
			} catch {
				return json({ ok: false, error: "Bad request" }, 400);
			}
			const expected = E.PRESENTER_PASSWORD;
			if (!expected || !safeEqual(password, expected)) {
				await new Promise((r) => setTimeout(r, 400));
				return json({ ok: false, error: "Incorrect password. Please try again." }, 401);
			}
			const secure = url.protocol === "https:" ? "; Secure" : "";
			return json({ ok: true }, 200, { "Set-Cookie": `${COOKIE}=${await presenterToken(expected)}; Path=/; HttpOnly; SameSite=Lax; Max-Age=43200${secure}` });
		}
		if (path === "/api/logout" && method === "POST") {
			return json({ ok: true }, 200, { "Set-Cookie": `${COOKIE}=; Path=/; HttpOnly; SameSite=Lax; Max-Age=0` });
		}
		if (path === "/api/me") return (await isPresenter(req)) ? json({ ok: true }) : json({ ok: false }, 401);

		// host analytics (single or merged sessions)
		if (path === "/api/analytics" && method === "GET") {
			if (!(await isPresenter(req))) return json({ ok: false }, 401);
			const allRooms = await registry().list();
			const rawCodes = (url.searchParams.get("codes") || "")
				.split(",")
				.map(normalizeCode)
				.filter(Boolean);
			const validSet = new Set(allRooms.map((r) => r.code));
			const targetCodes = rawCodes.length ? rawCodes.filter((c) => validSet.has(c)) : allRooms.map((r) => r.code);
			const sessions = await Promise.all(targetCodes.map((c) => roomStub(c).snapshot()));
			return json({ ok: true, rooms: allRooms, sessions });
		}
		if (path === "/api/analytics/export.csv" && method === "GET") {
			if (!(await isPresenter(req))) return json({ ok: false }, 401);
			const allRooms = await registry().list();
			const rawCodes = (url.searchParams.get("codes") || "")
				.split(",")
				.map(normalizeCode)
				.filter(Boolean);
			const validSet = new Set(allRooms.map((r) => r.code));
			const targetCodes = rawCodes.length ? rawCodes.filter((c) => validSet.has(c)) : allRooms.map((r) => r.code);
			const sessions = await Promise.all(targetCodes.map((c) => roomStub(c).snapshot()));
			const esc = (v: unknown) => `"${String(v ?? "").replace(/"/g, '""')}"`;
			const lines = [["room_key", "session_title", "section", "question", "type", "response", "score_useful", "score_confident", "comments", "time"].join(",")];
			for (const s of sessions) {
				for (const q of s.questions) {
					for (const r of q.responses) {
						if (r.hidden) continue;
						const val = q.type === "poll" || q.type === "quiz" ? (q.options[Number(r.value)] ?? r.value) : r.value;
						lines.push([esc(s.room.code), esc(s.room.title), "response", esc(q.prompt), q.type, esc(val), "", "", "", new Date(r.at).toISOString()].join(","));
					}
				}
				for (const a of s.qa) {
					lines.push([esc(s.room.code), esc(s.room.title), "post_qa", esc(s.qaConfig.q1Prompt), "qa_form", esc(a.q1), a.r1 ?? "", a.r2 ?? "", esc(a.q2), new Date(a.created_at).toISOString()].join(","));
				}
			}
			const fname = targetCodes.length === 1 ? `notes-${targetCodes[0]}-analytics.csv` : `notes-merged-analytics.csv`;
			return new Response(lines.join("\n"), {
				headers: { "Content-Type": "text/csv; charset=utf-8", "Content-Disposition": `attachment; filename="${fname}"` },
			});
		}

		// public room lookup
		let m = path.match(/^\/api\/rooms\/([A-Za-z0-9-]{1,12})$/);
		if (m && method === "GET") {
			const room = await registry().get(normalizeCode(m[1]));
			return room ? json({ ok: true, room }) : json({ ok: false, error: "No room found with that key." }, 404);
		}

		// host room management
		if (path === "/api/rooms") {
			if (!(await isPresenter(req))) return json({ ok: false }, 401);
			if (method === "GET") return json({ ok: true, rooms: await registry().list() });
			if (method === "POST") {
				let body: { code?: string; title?: string; requireName?: boolean } = {};
				try {
					body = await req.json();
				} catch {
					/* empty */
				}
				const title = String(body.title || "").trim().slice(0, 80) || "Untitled Session";
				const code = normalizeCode(body.code || "") || randomCode();
				if (code.length < 3) return json({ ok: false, error: "Room keys must have at least 3 letters or numbers." }, 400);
				const created = await registry().create(code, title);
				if (!created) return json({ ok: false, error: `The room key ${code} is already in use.` }, 409);
				await roomStub(code).init(code, title, false, !!body.requireName);
				return json({ ok: true, room: created });
			}
		}
		if (m && method === "DELETE") {
			if (!(await isPresenter(req))) return json({ ok: false }, 401);
			const code = normalizeCode(m[1]);
			await roomStub(code).destroy();
			await registry().remove(code);
			return json({ ok: true });
		}
		m = path.match(/^\/api\/rooms\/([A-Za-z0-9-]{1,12})\/export\.csv$/);
		if (m) {
			if (!(await isPresenter(req))) return json({ ok: false }, 401);
			const code = normalizeCode(m[1]);
			const csv = await roomStub(code).exportCsv();
			return new Response(csv, {
				headers: { "Content-Type": "text/csv; charset=utf-8", "Content-Disposition": `attachment; filename="notes-${code}.csv"` },
			});
		}

		// websocket
		m = path.match(/^\/ws\/([A-Za-z0-9-]{1,12})$/);
		if (m) {
			if (req.headers.get("Upgrade")?.toLowerCase() !== "websocket") return new Response("Expected WebSocket", { status: 426 });
			const code = normalizeCode(m[1]);
			if (!(await registry().get(code))) return new Response("Room not found", { status: 404 });
			const role = url.searchParams.get("role") === "presenter" ? "presenter" : "participant";
			if (role === "presenter" && !(await isPresenter(req))) return new Response("Unauthorized", { status: 401 });
			const fwd = new URL("https://room/ws");
			fwd.searchParams.set("role", role);
			fwd.searchParams.set("cid", (url.searchParams.get("cid") || "").slice(0, 64) || crypto.randomUUID());
			return roomStub(code).fetch(new Request(fwd, req));
		}

		return new Response("Not found", { status: 404 });
	},
} satisfies ExportedHandler;

// ---------------------------------------------------------------- registry
export interface RoomInfo {
	code: string;
	title: string;
	created_at: number;
}

export class Registry extends DurableObject {
	sql: SqlStorage;
	constructor(ctx: DurableObjectState, envArg: unknown) {
		super(ctx, envArg as never);
		this.sql = ctx.storage.sql;
		this.sql.exec("CREATE TABLE IF NOT EXISTS rooms (code TEXT PRIMARY KEY, title TEXT NOT NULL, created_at INTEGER NOT NULL)");
		this.sql.exec("CREATE TABLE IF NOT EXISTS meta (key TEXT PRIMARY KEY, value TEXT)");
	}
	async list(): Promise<RoomInfo[]> {
		return this.sql.exec<RoomInfo>("SELECT code, title, created_at FROM rooms ORDER BY created_at DESC").toArray();
	}
	async get(code: string): Promise<RoomInfo | null> {
		const rows = this.sql.exec<RoomInfo>("SELECT code, title, created_at FROM rooms WHERE code = ?", code).toArray();
		return rows[0] || null;
	}
	async create(code: string, title: string): Promise<RoomInfo | null> {
		if (this.sql.exec("SELECT 1 FROM rooms WHERE code = ?", code).toArray().length) return null;
		const room = { code, title, created_at: Date.now() };
		this.sql.exec("INSERT INTO rooms (code, title, created_at) VALUES (?, ?, ?)", code, title, room.created_at);
		return room;
	}
	async rename(code: string, title: string) {
		this.sql.exec("UPDATE rooms SET title = ? WHERE code = ?", title, code);
	}
	async remove(code: string) {
		this.sql.exec("DELETE FROM rooms WHERE code = ?", code);
	}
}

// ---------------------------------------------------------------- room
type Role = "presenter" | "participant";
type QType = "open" | "poll" | "quiz" | "wordcloud" | "scale";
const QTYPES: QType[] = ["open", "poll", "quiz", "wordcloud", "scale"];
const AVATARS = ["bunny", "hedgehog", "fox", "raccoon", "bear", "otter", "koala", "deer", "lamb", "puppy", "badger", "seal"];
interface ParticipantRow {
	client_id: string;
	name: string;
	avatar: string;
	updated_at: number;
}
interface Attachment {
	role: Role;
	cid: string;
}
interface QuestionRow {
	id: number;
	pos: number;
	type: QType;
	prompt: string;
	options: string;
	settings: string;
}
interface Question {
	id: number;
	pos: number;
	type: QType;
	prompt: string;
	options: string[];
	settings: Record<string, unknown>;
}
interface ResponseRow {
	id: number;
	qid: number;
	client_id: string;
	value: string;
	hidden: number;
	created_at: number;
}
interface QaRow {
	id: number;
	client_id: string;
	q1: string;
	q2: string;
	r1: number | null;
	r2: number | null;
	status: string;
	created_at: number;
}

const SEED_QUESTIONS: Array<Omit<Question, "id" | "pos">> = [
	{ type: "open", prompt: DEFAULT_MAIN_QUESTION, options: [], settings: {} },
];

function cleanQuestion(input: unknown): Omit<Question, "id" | "pos"> | string {
	const q = (input || {}) as Record<string, unknown>;
	const type = String(q.type) as QType;
	if (!QTYPES.includes(type)) return "Choose a valid question type.";
	const prompt = String(q.prompt || "").trim().replace(/\s+/g, " ").slice(0, 220);
	if (prompt.length < 3) return "Write a question with at least 3 characters.";
	let options: string[] = [];
	const settings: Record<string, unknown> = {};
	if (type === "poll" || type === "quiz") {
		options = (Array.isArray(q.options) ? q.options : [])
			.map((o) => String(o || "").trim().slice(0, 80))
			.filter(Boolean)
			.slice(0, 8);
		if (options.length < 2) return "A multiple choice question needs at least 2 options.";
	}
	const s = (q.settings || {}) as Record<string, unknown>;
	if (type === "quiz") {
		const ci = Math.round(Number(s.correctIndex ?? 0));
		if (!(ci >= 0 && ci < options.length)) return "Select which option is the correct answer.";
		settings.correctIndex = ci;
		settings.explanation = String(s.explanation || "").trim().slice(0, 400);
	}
	if (type === "scale") {
		const min = Math.max(0, Math.min(1, Math.round(Number(s.min ?? 1))));
		const max = Math.max(3, Math.min(10, Math.round(Number(s.max ?? 5))));
		settings.min = min;
		settings.max = max;
		settings.lowLabel = String(s.lowLabel || "").slice(0, 30);
		settings.highLabel = String(s.highLabel || "").slice(0, 30);
	}
	if (type === "wordcloud") settings.maxPerPerson = Math.max(1, Math.min(5, Math.round(Number(s.maxPerPerson ?? 3))));
	return { type, prompt, options, settings };
}

export class Room extends DurableObject {
	sql: SqlStorage;
	lastAction = new Map<string, number>();

	constructor(ctx: DurableObjectState, envArg: unknown) {
		super(ctx, envArg as never);
		this.sql = ctx.storage.sql;
		this.sql.exec(`CREATE TABLE IF NOT EXISTS meta (key TEXT PRIMARY KEY, value TEXT NOT NULL)`);
		this.sql.exec(`CREATE TABLE IF NOT EXISTS questions (id INTEGER PRIMARY KEY AUTOINCREMENT, pos INTEGER NOT NULL, type TEXT NOT NULL, prompt TEXT NOT NULL, options TEXT NOT NULL DEFAULT '[]', settings TEXT NOT NULL DEFAULT '{}')`);
		this.sql.exec(`CREATE TABLE IF NOT EXISTS responses (id INTEGER PRIMARY KEY AUTOINCREMENT, qid INTEGER NOT NULL, client_id TEXT NOT NULL, value TEXT NOT NULL, hidden INTEGER NOT NULL DEFAULT 0, created_at INTEGER NOT NULL)`);
		this.sql.exec(`CREATE INDEX IF NOT EXISTS responses_qid ON responses (qid)`);
		this.sql.exec(`CREATE TABLE IF NOT EXISTS votes (rid INTEGER NOT NULL, client_id TEXT NOT NULL, PRIMARY KEY (rid, client_id))`);
		this.sql.exec(`CREATE TABLE IF NOT EXISTS qa_entries (id INTEGER PRIMARY KEY AUTOINCREMENT, client_id TEXT NOT NULL, q1 TEXT NOT NULL DEFAULT '', q2 TEXT NOT NULL DEFAULT '', r1 INTEGER, r2 INTEGER, status TEXT NOT NULL DEFAULT 'new', created_at INTEGER NOT NULL)`);
		this.sql.exec(`CREATE TABLE IF NOT EXISTS participants (client_id TEXT PRIMARY KEY, name TEXT NOT NULL DEFAULT '', avatar TEXT NOT NULL DEFAULT 'fox', updated_at INTEGER NOT NULL)`);
		try { this.sql.exec("ALTER TABLE qa_entries ADD COLUMN r1 INTEGER"); } catch { /* already exists */ }
		try { this.sql.exec("ALTER TABLE qa_entries ADD COLUMN r2 INTEGER"); } catch { /* already exists */ }
		ctx.setWebSocketAutoResponse(new WebSocketRequestResponsePair("ping", "pong"));
	}

	getMeta(key: string, fallback = ""): string {
		const rows = this.sql.exec<{ value: string }>("SELECT value FROM meta WHERE key = ?", key).toArray();
		return rows.length ? rows[0].value : fallback;
	}
	setMeta(key: string, value: string) {
		this.sql.exec("INSERT INTO meta (key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value", key, value);
	}

	async init(code: string, title: string, seed: boolean, requireName = false) {
		if (this.getMeta("code")) return;
		this.setMeta("code", code);
		this.setMeta("title", title);
		this.setMeta("locked", "0");
		this.setMeta("qaOpen", "0");
		this.setMeta("showResults", "1");
		this.setMeta("requireName", requireName ? "1" : "0");
		this.setMeta("showRanking", "0");
		this.setMeta("revealedIds", "[]");
		this.setMeta("qaConfig", JSON.stringify(DEFAULT_QA_CONFIG));
		this.setMeta("active", "0");
		const questions = seed ? SEED_QUESTIONS : [{ type: "open" as QType, prompt: DEFAULT_MAIN_QUESTION, options: [], settings: {} }];
		questions.forEach((q, i) => this.insertQuestion(q, i));
		const first = this.sql.exec<{ id: number }>("SELECT id FROM questions ORDER BY pos LIMIT 1").toArray()[0];
		if (first) this.setMeta("active", String(first.id));
	}

	async destroy() {
		for (const ws of this.ctx.getWebSockets()) {
			try {
				ws.send(JSON.stringify({ type: "closed" }));
				ws.close(4000, "Room deleted");
			} catch {
				/* ignore */
			}
		}
		await this.ctx.storage.deleteAll();
	}

	async snapshot() {
		const questions = this.questions().map((q) => {
			const rows = this.sql.exec<ResponseRow>("SELECT id, value, hidden, created_at FROM responses WHERE qid = ? ORDER BY id", q.id).toArray();
			return {
				id: q.id,
				type: q.type,
				prompt: q.prompt,
				options: q.options,
				settings: q.settings,
				responses: rows.map((r) => ({ id: r.id, value: r.value, hidden: !!r.hidden, at: r.created_at })),
			};
		});
		const qa = this.sql.exec<QaRow>("SELECT id, q1, q2, r1, r2, status, created_at FROM qa_entries ORDER BY id DESC").toArray();
		return {
			room: this.roomInfo(),
			qaConfig: this.qaConfig(),
			questions,
			qa,
		};
	}

	async exportCsv(): Promise<string> {
		const esc = (v: unknown) => `"${String(v ?? "").replace(/"/g, '""')}"`;
		const lines: string[] = [];
		lines.push(["section", "question", "type", "response", "extra", "likes", "status", "time"].join(","));
		for (const q of this.questions()) {
			const res = this.sql.exec<ResponseRow>("SELECT * FROM responses WHERE qid = ? ORDER BY id", q.id).toArray();
			const votes = this.voteCounts(q.id);
			for (const r of res) {
				let value = r.value;
				let extra = "";
				if (q.type === "poll" || q.type === "quiz") value = q.options[Number(r.value)] ?? r.value;
				if (q.type === "quiz") extra = Number(r.value) === Number(q.settings.correctIndex) ? "correct" : "incorrect";
				lines.push(["response", esc(q.prompt), q.type, esc(value), esc(extra), votes.get(r.id) || 0, r.hidden ? "hidden" : "visible", new Date(r.created_at).toISOString()].join(","));
			}
		}
		const cfg = this.qaConfig();
		for (const a of this.sql.exec<QaRow>("SELECT * FROM qa_entries ORDER BY id").toArray()) {
			const extra = [`${cfg.r1Prompt}: ${a.r1 ?? ""}`, `${cfg.r2Prompt}: ${a.r2 ?? ""}`, a.q2 ? `Comments: ${a.q2}` : ""].filter(Boolean).join(" | ");
			lines.push(["private_qa", esc(cfg.q1Prompt), "qa_form", esc(a.q1), esc(extra), "", a.status, new Date(a.created_at).toISOString()].join(","));
		}
		return lines.join("\n");
	}

	insertQuestion(q: Omit<Question, "id" | "pos">, pos?: number) {
		const p = pos ?? (this.sql.exec<{ m: number | null }>("SELECT MAX(pos) AS m FROM questions").toArray()[0]?.m ?? -1) + 1;
		this.sql.exec("INSERT INTO questions (pos, type, prompt, options, settings) VALUES (?, ?, ?, ?, ?)", p, q.type, q.prompt, JSON.stringify(q.options), JSON.stringify(q.settings));
	}
	questions(): Question[] {
		return this.sql
			.exec<QuestionRow>("SELECT * FROM questions ORDER BY pos, id")
			.toArray()
			.map((r) => ({ ...r, options: JSON.parse(r.options), settings: JSON.parse(r.settings) }));
	}
	question(id: number): Question | undefined {
		return this.questions().find((q) => q.id === id);
	}
	voteCounts(qid: number): Map<number, number> {
		const rows = this.sql.exec<{ rid: number; n: number }>("SELECT v.rid, COUNT(*) AS n FROM votes v JOIN responses r ON r.id = v.rid WHERE r.qid = ? GROUP BY v.rid", qid).toArray();
		return new Map(rows.map((r) => [r.rid, r.n]));
	}

	results(q: Question, forPresenter: boolean) {
		const rows = this.sql.exec<ResponseRow>("SELECT * FROM responses WHERE qid = ? ORDER BY id", q.id).toArray();
		const visible = forPresenter ? rows : rows.filter((r) => !r.hidden);
		const respondents = new Set(rows.map((r) => r.client_id)).size;
		if (q.type === "open") {
			const votes = this.voteCounts(q.id);
			const voters = new Map<number, Set<string>>();
			for (const v of this.sql.exec<{ rid: number; client_id: string }>("SELECT v.rid, v.client_id FROM votes v JOIN responses r ON r.id = v.rid WHERE r.qid = ?", q.id).toArray()) {
				if (!voters.has(v.rid)) voters.set(v.rid, new Set());
				voters.get(v.rid)!.add(v.client_id);
			}
			return {
				kind: "open",
				respondents,
				count: rows.filter((r) => !r.hidden).length,
				items: visible.map((r) => ({ id: r.id, text: r.value, votes: votes.get(r.id) || 0, hidden: !!r.hidden, at: r.created_at, _cid: r.client_id, _voters: voters.get(r.id) })),
			};
		}
		if (q.type === "poll" || q.type === "quiz") {
			const counts = q.options.map(() => 0);
			for (const r of rows) {
				const i = Number(r.value);
				if (counts[i] !== undefined) counts[i]++;
			}
			const baseRes = { kind: q.type, respondents, count: rows.length, options: q.options, counts, _byClient: new Map(rows.map((r) => [r.client_id, Number(r.value)])) };
			if (q.type === "quiz") {
				return {
					...baseRes,
					revealed: this.revealedSet().has(q.id),
					correctIndex: Number(q.settings.correctIndex ?? 0),
					explanation: String(q.settings.explanation || ""),
				};
			}
			return baseRes;
		}
		if (q.type === "wordcloud") {
			const freq = new Map<string, { word: string; n: number; hidden: boolean; ids: number[] }>();
			for (const r of visible) {
				const key = r.value.toLowerCase();
				const e = freq.get(key) || { word: r.value, n: 0, hidden: !!r.hidden, ids: [] };
				e.n++;
				e.ids.push(r.id);
				freq.set(key, e);
			}
			const mine = new Map<string, string[]>();
			for (const r of rows) {
				if (!mine.has(r.client_id)) mine.set(r.client_id, []);
				mine.get(r.client_id)!.push(r.value);
			}
			return {
				kind: "wordcloud",
				respondents,
				count: rows.filter((r) => !r.hidden).length,
				words: [...freq.values()].sort((a, b) => b.n - a.n).slice(0, 80),
				_byClient: mine,
			};
		}
		const min = Number(q.settings.min ?? 1);
		const max = Number(q.settings.max ?? 5);
		const dist = Array.from({ length: max - min + 1 }, () => 0);
		let sum = 0;
		for (const r of rows) {
			const v = Number(r.value);
			if (v >= min && v <= max) {
				dist[v - min]++;
				sum += v;
			}
		}
		return { kind: "scale", respondents, count: rows.length, min, max, dist, average: rows.length ? sum / rows.length : null, _byClient: new Map(rows.map((r) => [r.client_id, Number(r.value)])) };
	}

	roomInfo() {
		return { code: this.getMeta("code"), title: this.getMeta("title") };
	}
	qaConfig() {
		const raw = this.getMeta("qaConfig", "");
		if (raw) {
			try {
				const parsed = JSON.parse(raw);
				return {
					q1Prompt: String(parsed.q1Prompt || DEFAULT_QA_CONFIG.q1Prompt),
					q1Options: Array.isArray(parsed.q1Options) && parsed.q1Options.length ? parsed.q1Options.map(String) : DEFAULT_QA_CONFIG.q1Options,
					r1Prompt: String(parsed.r1Prompt || DEFAULT_QA_CONFIG.r1Prompt),
					r2Prompt: String(parsed.r2Prompt || DEFAULT_QA_CONFIG.r2Prompt),
					q2Prompt: String(parsed.q2Prompt || DEFAULT_QA_CONFIG.q2Prompt),
				};
			} catch { /* fallback */ }
		}
		return DEFAULT_QA_CONFIG;
	}
	revealedSet(): Set<number> {
		try {
			const arr = JSON.parse(this.getMeta("revealedIds", "[]"));
			return new Set(Array.isArray(arr) ? arr.map(Number) : []);
		} catch {
			return new Set();
		}
	}
	saveRevealed(set: Set<number>) {
		this.setMeta("revealedIds", JSON.stringify([...set]));
	}
	profilesMap(): Map<string, ParticipantRow> {
		const rows = this.sql.exec<ParticipantRow>("SELECT client_id, name, avatar, updated_at FROM participants").toArray();
		return new Map(rows.map((r) => [r.client_id, r]));
	}
	computeScores(questions: Question[]) {
		const revealed = this.revealedSet();
		const quizQs = questions.filter((q) => q.type === "quiz");
		const revealedQuizQs = quizQs.filter((q) => revealed.has(q.id));
		const byClient = new Map<string, { score: number; answered: number; lastAt: number }>();
		for (const q of revealedQuizQs) {
			const correct = Number(q.settings.correctIndex ?? 0);
			const rows = this.sql.exec<ResponseRow>("SELECT client_id, value, created_at FROM responses WHERE qid = ?", q.id).toArray();
			for (const r of rows) {
				const cur = byClient.get(r.client_id) || { score: 0, answered: 0, lastAt: 0 };
				cur.answered++;
				if (Number(r.value) === correct) cur.score++;
				cur.lastAt = Math.max(cur.lastAt, r.created_at);
				byClient.set(r.client_id, cur);
			}
		}
		const profiles = this.profilesMap();
		const leaderboard = [...byClient.entries()]
			.map(([cid, st]) => {
				const p = profiles.get(cid);
				const av = p?.avatar && AVATARS.includes(p.avatar) ? p.avatar : "bunny";
				return { cid, name: p?.name || "Anonymous", avatar: av, score: st.score, answered: st.answered, lastAt: st.lastAt };
			})
			.sort((a, b) => b.score - a.score || a.lastAt - b.lastAt)
			.slice(0, 20)
			.map(({ name, avatar, score, answered }) => ({ name, avatar, score, answered }));
		return { totalQuiz: quizQs.length, totalRevealed: revealedQuizQs.length, byClient, leaderboard, profiles };
	}
	flags() {
		return {
			locked: this.getMeta("locked") === "1",
			qaOpen: this.getMeta("qaOpen") === "1",
			showResults: this.getMeta("showResults", "1") === "1",
			requireName: this.getMeta("requireName", "0") === "1",
			showRanking: this.getMeta("showRanking", "0") === "1",
			spotlight: Number(this.getMeta("spotlight", "0")) || null,
		};
	}
	participantCount(exclude?: WebSocket) {
		return this.ctx.getWebSockets("participant").filter((w) => w !== exclude && w.readyState === WebSocket.OPEN).length;
	}

	presenterState(exclude?: WebSocket) {
		const questions = this.questions();
		const counts = new Map(
			this.sql.exec<{ qid: number; n: number }>("SELECT qid, COUNT(DISTINCT client_id) AS n FROM responses GROUP BY qid").toArray().map((r) => [r.qid, r.n]),
		);
		const activeId = Number(this.getMeta("active", "0")) || null;
		const active = activeId ? questions.find((q) => q.id === activeId) : undefined;
		let results: unknown = null;
		if (active) results = stripPrivate(this.results(active, true) as Record<string, unknown>);
		const qa = this.sql.exec<QaRow>("SELECT id, q1, q2, r1, r2, status, created_at FROM qa_entries ORDER BY id DESC").toArray();
		const scores = this.computeScores(questions);
		const joinedPlayers = this.sql
			.exec<ParticipantRow>("SELECT client_id, name, avatar, updated_at FROM participants ORDER BY updated_at DESC")
			.toArray()
			.map((p) => ({ name: p.name || "Anonymous", avatar: AVATARS.includes(p.avatar) ? p.avatar : "bunny" }));
		return {
			type: "state",
			role: "presenter",
			appName: APP_NAME,
			room: this.roomInfo(),
			...this.flags(),
			qaConfig: this.qaConfig(),
			participants: this.participantCount(exclude),
			joinedPlayers,
			activeId: active ? active.id : null,
			questions: questions.map((q) => ({ ...q, respondents: counts.get(q.id) || 0 })),
			results,
			leaderboard: scores.leaderboard,
			totalQuiz: scores.totalQuiz,
			totalRevealedQuiz: scores.totalRevealed,
			qa,
		};
	}

	participantBase(exclude?: WebSocket) {
		const questions = this.questions();
		const activeId = Number(this.getMeta("active", "0")) || null;
		const index = questions.findIndex((q) => q.id === activeId);
		const active = index >= 0 ? questions[index] : undefined;
		return {
			active,
			index,
			total: questions.length,
			results: active ? (this.results(active, false) as Record<string, unknown>) : null,
			scores: this.computeScores(questions),
			flags: this.flags(),
			qaConfig: this.qaConfig(),
			participants: this.participantCount(exclude),
			room: this.roomInfo(),
		};
	}

	participantState(base: ReturnType<Room["participantBase"]>, cid: string) {
		const { active, results, flags, scores } = base;
		let mine: unknown = null;
		let shared: unknown = null;
		let safeSettings: Record<string, unknown> = active ? { ...active.settings } : {};
		if (active && results) {
			if (active.type === "open") {
				const mineItems = (results.items as Array<Record<string, unknown>>)
					.filter((i) => i._cid === cid)
					.map((i) => ({ id: i.id, text: i.text, at: i.at, mine: true }));
				mine = { count: mineItems.length };
				shared = { kind: "open", count: mineItems.length, items: mineItems };
			} else if (active.type === "quiz") {
				// Never leak correctIndex or explanation until presenter clicks Show answer
				delete safeSettings.correctIndex;
				delete safeSettings.explanation;
				const byClient = results._byClient as Map<string, number>;
				mine = byClient.get(cid) ?? null;
				const revealed = !!results.revealed;
				if (revealed) {
					const ci = Number(results.correctIndex);
					shared = {
						kind: "quiz",
						revealed: true,
						count: results.count,
						respondents: results.respondents,
						options: results.options,
						counts: results.counts,
						correctIndex: ci,
						explanation: String(results.explanation || ""),
						isCorrect: mine !== null && Number(mine) === ci,
					};
				} else {
					shared = { kind: "quiz", revealed: false, count: results.count, respondents: results.respondents };
				}
			} else {
				const byClient = results._byClient as Map<string, unknown>;
				mine = byClient.get(cid) ?? null;
				shared = { kind: results.kind, count: results.count, respondents: results.respondents, hiddenResults: true };
			}
		}
		const myQaCount = this.sql.exec<{ n: number }>("SELECT COUNT(*) AS n FROM qa_entries WHERE client_id = ?", cid).toArray()[0]?.n || 0;
		const prof = scores.profiles.get(cid);
		const safeProfAv = prof?.avatar && AVATARS.includes(prof.avatar) ? prof.avatar : "bunny";
		const mySc = scores.byClient.get(cid);
		return {
			type: "state",
			role: "participant",
			appName: APP_NAME,
			room: base.room,
			...flags,
			qaConfig: base.qaConfig,
			participants: base.participants,
			profile: prof ? { name: prof.name, avatar: safeProfAv } : null,
			myScore: { score: mySc?.score || 0, answered: mySc?.answered || 0, totalRevealed: scores.totalRevealed, totalQuiz: scores.totalQuiz },
			question: active ? { id: active.id, type: active.type, prompt: active.prompt, options: active.options, settings: safeSettings, index: base.index, total: base.total } : null,
			results: shared,
			mine,
			myQaSubmitted: myQaCount > 0,
		};
	}

	broadcast(exclude?: WebSocket) {
		const sockets = this.ctx.getWebSockets().filter((w) => w !== exclude);
		let presenterMsg: string | null = null;
		let base: ReturnType<Room["participantBase"]> | null = null;
		for (const ws of sockets) {
			const att = ws.deserializeAttachment() as Attachment | null;
			if (!att) continue;
			try {
				if (att.role === "presenter") {
					presenterMsg ??= JSON.stringify(this.presenterState(exclude));
					ws.send(presenterMsg);
				} else {
					base ??= this.participantBase(exclude);
					ws.send(JSON.stringify(this.participantState(base, att.cid)));
				}
			} catch {
				/* socket gone */
			}
		}
	}

	async fetch(req: Request): Promise<Response> {
		const url = new URL(req.url);
		if (!this.getMeta("code")) return new Response("Room not found", { status: 404 });
		const role = (url.searchParams.get("role") as Role) || "participant";
		const cid = url.searchParams.get("cid") || crypto.randomUUID();
		const [client, server] = Object.values(new WebSocketPair());
		this.ctx.acceptWebSocket(server, [role]);
		server.serializeAttachment({ role, cid } satisfies Attachment);
		this.broadcast();
		return new Response(null, { status: 101, webSocket: client });
	}

	reply(ws: WebSocket, msg: Record<string, unknown>) {
		try {
			ws.send(JSON.stringify(msg));
		} catch {
			/* ignore */
		}
	}
	tooFast(cid: string, ms: number): boolean {
		const now = Date.now();
		if (now - (this.lastAction.get(cid) || 0) < ms) return true;
		this.lastAction.set(cid, now);
		return false;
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
		const err = (message: string) => this.reply(ws, { type: "error", message });
		const isHost = att.role === "presenter";

		if (type === "profile") {
			const name = String(msg.name || "").trim().replace(/\s+/g, " ").slice(0, 30);
			const avatar = AVATARS.includes(String(msg.avatar)) ? String(msg.avatar) : "bunny";
			if (this.flags().requireName && name.length < 1) return err("Please enter your name to join.");
			this.sql.exec(
				"INSERT INTO participants (client_id, name, avatar, updated_at) VALUES (?, ?, ?, ?) ON CONFLICT(client_id) DO UPDATE SET name = excluded.name, avatar = excluded.avatar, updated_at = excluded.updated_at",
				att.cid,
				name,
				avatar,
				Date.now(),
			);
			this.reply(ws, { type: "ok", action: "profile" });
			return this.broadcast();
		}

		if (type === "respond") {
			const activeId = Number(this.getMeta("active", "0"));
			const q = this.question(Number(msg.qid));
			if (!q || q.id !== activeId) return err("This question is no longer active. Your view will refresh.");
			if (this.flags().locked && !isHost) return err("Responses are currently paused by the presenter.");
			if (q.type === "open") {
				const text = String(msg.value || "").trim().replace(/\s+/g, " ").slice(0, 280);
				if (text.length < 2) return err("Please write at least 2 characters.");
				if (this.tooFast(`${q.id}:${att.cid}`, 1200)) return err("Please wait a moment before sending another idea.");
				if (this.sql.exec("SELECT 1 FROM responses WHERE qid = ? AND client_id = ? AND lower(value) = lower(?)", q.id, att.cid, text).toArray().length)
					return err("You have already submitted that idea.");
				this.sql.exec("INSERT INTO responses (qid, client_id, value, created_at) VALUES (?, ?, ?, ?)", q.id, att.cid, text, Date.now());
			} else if (q.type === "poll" || q.type === "quiz") {
				if (q.type === "quiz" && this.revealedSet().has(q.id) && !isHost) return err("The answer has already been revealed.");
				if (msg.value === null) {
					this.sql.exec("DELETE FROM responses WHERE qid = ? AND client_id = ?", q.id, att.cid);
				} else {
					const i = Math.round(Number(msg.value));
					if (!(i >= 0 && i < q.options.length)) return err("Please select one of the options.");
					this.sql.exec("DELETE FROM responses WHERE qid = ? AND client_id = ?", q.id, att.cid);
					this.sql.exec("INSERT INTO responses (qid, client_id, value, created_at) VALUES (?, ?, ?, ?)", q.id, att.cid, String(i), Date.now());
				}
			} else if (q.type === "wordcloud") {
				const word = String(msg.value || "").trim().replace(/\s+/g, " ").slice(0, 25);
				if (word.length < 1) return err("Please enter a word first.");
				const limit = Number(q.settings.maxPerPerson ?? 3);
				const existing = this.sql.exec<{ value: string }>("SELECT value FROM responses WHERE qid = ? AND client_id = ?", q.id, att.cid).toArray();
				if (existing.some((e) => e.value.toLowerCase() === word.toLowerCase())) return err("You already added that word.");
				if (existing.length >= limit) return err(`You can add up to ${limit} words.`);
				if (this.tooFast(`${q.id}:${att.cid}`, 500)) return err("Please wait a moment before adding another word.");
				this.sql.exec("INSERT INTO responses (qid, client_id, value, created_at) VALUES (?, ?, ?, ?)", q.id, att.cid, word, Date.now());
			} else if (q.type === "scale") {
				const v = Math.round(Number(msg.value));
				const min = Number(q.settings.min ?? 1);
				const max = Number(q.settings.max ?? 5);
				if (!(v >= min && v <= max)) return err(`Please pick a rating from ${min} to ${max}.`);
				this.sql.exec("DELETE FROM responses WHERE qid = ? AND client_id = ?", q.id, att.cid);
				this.sql.exec("INSERT INTO responses (qid, client_id, value, created_at) VALUES (?, ?, ?, ?)", q.id, att.cid, String(v), Date.now());
			}
			this.reply(ws, { type: "ok", action: "respond", qtype: q.type });
			return this.broadcast();
		}

		if (type === "vote") {
			const rid = Number(msg.rid);
			const activeId = Number(this.getMeta("active", "0"));
			const ok = this.sql.exec("SELECT 1 FROM responses WHERE id = ? AND qid = ? AND hidden = 0", rid, activeId).toArray();
			if (!ok.length) return;
			if (this.sql.exec("SELECT 1 FROM votes WHERE rid = ? AND client_id = ?", rid, att.cid).toArray().length)
				this.sql.exec("DELETE FROM votes WHERE rid = ? AND client_id = ?", rid, att.cid);
			else this.sql.exec("INSERT INTO votes (rid, client_id) VALUES (?, ?)", rid, att.cid);
			return this.broadcast();
		}

		if (type === "submitQa") {
			if (!this.flags().qaOpen) return err("The Q&A form is not open yet.");
			const choices = Array.isArray(msg.q1Choices) ? msg.q1Choices.map((c) => String(c || "").trim().slice(0, 120)).filter(Boolean).slice(0, 10) : [];
			const other = String(msg.q1Other || "").trim().replace(/\s+/g, " ").slice(0, 240);
			const parts = [...choices];
			if (other) parts.push(`Other: ${other}`);
			const q1 = parts.length ? parts.join(", ") : String(msg.q1 || "").trim().replace(/\s+/g, " ").slice(0, 600);
			const q2 = String(msg.q2 || "").trim().replace(/\s+/g, " ").slice(0, 600);
			const parseScore = (v: unknown) => {
				if (v === null || v === undefined || v === "") return null;
				const n = Math.round(Number(v));
				return n >= 1 && n <= 5 ? n : null;
			};
			const r1 = parseScore(msg.r1);
			const r2 = parseScore(msg.r2);
			if (!q1 && !q2 && r1 === null && r2 === null) return err("Please answer at least one question before sending.");
			if (this.tooFast("qa:" + att.cid, 2500)) return err("Please wait a moment before sending another response.");
			this.sql.exec("INSERT INTO qa_entries (client_id, q1, q2, r1, r2, created_at) VALUES (?, ?, ?, ?, ?, ?)", att.cid, q1, q2, r1, r2, Date.now());
			this.reply(ws, { type: "ok", action: "submitQa" });
			return this.broadcast();
		}

		// ---- host only
		if (!isHost) return;
		const id = Number(msg.id);
		switch (type) {
			case "activate": {
				const q = msg.id ? this.question(id) : undefined;
				this.setMeta("active", q ? String(q.id) : "0");
				this.setMeta("spotlight", "0");
				this.setMeta("showRanking", "0");
				break;
			}
			case "addQuestion": {
				const q = cleanQuestion(msg.question);
				if (typeof q === "string") return err(q);
				this.insertQuestion(q);
				const newId = this.sql.exec<{ id: number }>("SELECT MAX(id) AS id FROM questions").toArray()[0].id;
				if (msg.activate) {
					this.setMeta("active", String(newId));
					this.setMeta("spotlight", "0");
				}
				this.reply(ws, { type: "ok", action: "addQuestion", id: newId });
				break;
			}
			case "updateQuestion": {
				const existing = this.question(id);
				if (!existing) return err("That question no longer exists.");
				const q = cleanQuestion(msg.question);
				if (typeof q === "string") return err(q);
				const structural = q.type !== existing.type || JSON.stringify(q.options) !== JSON.stringify(existing.options) || JSON.stringify(q.settings) !== JSON.stringify(existing.settings);
				if (structural) {
					this.sql.exec("DELETE FROM votes WHERE rid IN (SELECT id FROM responses WHERE qid = ?)", id);
					this.sql.exec("DELETE FROM responses WHERE qid = ?", id);
				}
				this.sql.exec("UPDATE questions SET type = ?, prompt = ?, options = ?, settings = ? WHERE id = ?", q.type, q.prompt, JSON.stringify(q.options), JSON.stringify(q.settings), id);
				this.reply(ws, { type: "ok", action: "updateQuestion", id });
				break;
			}
			case "deleteQuestion": {
				this.sql.exec("DELETE FROM votes WHERE rid IN (SELECT id FROM responses WHERE qid = ?)", id);
				this.sql.exec("DELETE FROM responses WHERE qid = ?", id);
				this.sql.exec("DELETE FROM questions WHERE id = ?", id);
				if (Number(this.getMeta("active")) === id) {
					const next = this.sql.exec<{ id: number }>("SELECT id FROM questions ORDER BY pos LIMIT 1").toArray()[0];
					this.setMeta("active", next ? String(next.id) : "0");
					this.setMeta("spotlight", "0");
				}
				break;
			}
			case "moveQuestion": {
				const list = this.questions();
				const i = list.findIndex((q) => q.id === id);
				const j = i + (Number(msg.dir) < 0 ? -1 : 1);
				if (i < 0 || j < 0 || j >= list.length) return;
				[list[i], list[j]] = [list[j], list[i]];
				list.forEach((q, k) => this.sql.exec("UPDATE questions SET pos = ? WHERE id = ?", k, q.id));
				break;
			}
			case "settings": {
				if (typeof msg.title === "string" && msg.title.trim()) {
					const title = msg.title.trim().slice(0, 80);
					this.setMeta("title", title);
					await E.REGISTRY.get(E.REGISTRY.idFromName("global")).rename(this.getMeta("code"), title);
				}
				if (msg.qaConfig && typeof msg.qaConfig === "object") {
					const c = msg.qaConfig as Record<string, unknown>;
					const prev = this.qaConfig();
					const next = {
						q1Prompt: String(c.q1Prompt || prev.q1Prompt).trim().slice(0, 220) || prev.q1Prompt,
						q1Options: Array.isArray(c.q1Options)
							? c.q1Options.map((o) => String(o || "").trim().slice(0, 100)).filter(Boolean).slice(0, 8)
							: prev.q1Options,
						r1Prompt: String(c.r1Prompt || prev.r1Prompt).trim().slice(0, 220) || prev.r1Prompt,
						r2Prompt: String(c.r2Prompt || prev.r2Prompt).trim().slice(0, 220) || prev.r2Prompt,
						q2Prompt: String(c.q2Prompt || prev.q2Prompt).trim().slice(0, 220) || prev.q2Prompt,
					};
					if (!next.q1Options.length) next.q1Options = DEFAULT_QA_CONFIG.q1Options;
					this.setMeta("qaConfig", JSON.stringify(next));
				}
				for (const k of ["locked", "qaOpen", "showResults", "requireName", "showRanking"]) if (typeof msg[k] === "boolean") this.setMeta(k, msg[k] ? "1" : "0");
				break;
			}
			case "revealAnswer": {
				const set = this.revealedSet();
				if (msg.revealed) set.add(id); else set.delete(id);
				this.saveRevealed(set);
				break;
			}
			case "spotlight":
				this.setMeta("spotlight", msg.id ? String(id) : "0");
				break;
			case "hideResponse":
				this.sql.exec("UPDATE responses SET hidden = ? WHERE id = ?", msg.hidden ? 1 : 0, id);
				break;
			case "hideWord": {
				const ids = (Array.isArray(msg.ids) ? msg.ids : []).map(Number);
				for (const rid of ids) this.sql.exec("UPDATE responses SET hidden = ? WHERE id = ?", msg.hidden ? 1 : 0, rid);
				break;
			}
			case "deleteResponse":
				this.sql.exec("DELETE FROM votes WHERE rid = ?", id);
				this.sql.exec("DELETE FROM responses WHERE id = ?", id);
				if (Number(this.getMeta("spotlight")) === id) this.setMeta("spotlight", "0");
				break;
			case "clearQuestion": {
				this.sql.exec("DELETE FROM votes WHERE rid IN (SELECT id FROM responses WHERE qid = ?)", id);
				this.sql.exec("DELETE FROM responses WHERE qid = ?", id);
				const set = this.revealedSet();
				set.delete(id);
				this.saveRevealed(set);
				this.setMeta("spotlight", "0");
				break;
			}
			case "resetRoom": {
				this.sql.exec("DELETE FROM votes");
				this.sql.exec("DELETE FROM responses");
				this.sql.exec("DELETE FROM qa_entries");
				this.sql.exec("DELETE FROM participants");
				this.setMeta("revealedIds", "[]");
				this.setMeta("spotlight", "0");
				this.setMeta("showRanking", "0");
				this.setMeta("qaOpen", "0");
				this.setMeta("active", "0");
				break;
			}
			case "qaStatus":
				if (["new", "starred", "reviewed"].includes(String(msg.status))) this.sql.exec("UPDATE qa_entries SET status = ? WHERE id = ?", String(msg.status), id);
				break;
			case "qaDelete":
				this.sql.exec("DELETE FROM qa_entries WHERE id = ?", id);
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

function stripPrivate(r: Record<string, unknown>) {
	const out: Record<string, unknown> = {};
	for (const [k, v] of Object.entries(r)) {
		if (k.startsWith("_")) continue;
		if (k === "items" && Array.isArray(v)) {
			out.items = v.map((i: Record<string, unknown>) => {
				const o: Record<string, unknown> = {};
				for (const [ik, iv] of Object.entries(i)) if (!ik.startsWith("_")) o[ik] = iv;
				return o;
			});
		} else out[k] = v;
	}
	return out;
}
