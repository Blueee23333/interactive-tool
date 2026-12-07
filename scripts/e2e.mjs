// End-to-end smoke test. Usage: node e2e.mjs <baseUrl> <password>
const BASE = process.argv[2] || "http://localhost:8787";
const PW = process.argv[3];
const WSBASE = BASE.replace(/^http/, "ws");
let failures = 0;
const ok = (cond, label) => { console.log(`${cond ? "PASS" : "FAIL"}  ${label}`); if (!cond) failures++; };

function open(url, headers) {
	return new Promise((resolve, reject) => {
		const ws = new WebSocket(url, headers ? { headers } : undefined);
		ws.msgs = [];
		ws.waiters = [];
		ws.onmessage = (e) => {
			if (e.data === "pong") return;
			const m = JSON.parse(e.data);
			ws.msgs.push(m);
			ws.waiters = ws.waiters.filter((w) => !(w.pred(m) && (w.res(m), true)));
		};
		ws.onopen = () => resolve(ws);
		ws.onerror = (e) => reject(new Error("ws error " + (e.message || "")));
	});
}
const waitFor = (ws, pred, ms = 5000) => new Promise((res, rej) => {
	const hit = ws.msgs.slice().reverse().find(pred);
	if (hit) return res(hit);
	const t = setTimeout(() => rej(new Error("timeout")), ms);
	ws.waiters.push({ pred, res: (m) => { clearTimeout(t); res(m); } });
});
const lastState = (ws) => ws.msgs.filter((m) => m.type === "state").at(-1);
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

// pages
let r = await fetch(BASE + "/");
ok(r.status === 200 && (await r.text()).includes("Submit idea"), "participant page loads");
r = await fetch(BASE + "/presenter");
ok(r.status === 200 && (await r.text()).includes("Presenter login"), "presenter page loads");

// auth
r = await fetch(BASE + "/api/me");
ok(r.status === 401, "presenter /api/me is 401 without cookie");
r = await fetch(BASE + "/api/login", { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ password: "nope" }) });
ok(r.status === 401, "wrong password rejected");
r = await fetch(BASE + "/api/export.csv");
ok(r.status === 401, "export requires login");
let rejected = false;
try { const w = await open(`${WSBASE}/ws?role=presenter&cid=x`); w.close(); } catch { rejected = true; }
ok(rejected, "presenter websocket rejected without login");

r = await fetch(BASE + "/api/login", { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ password: PW }) });
const cookie = (r.headers.get("set-cookie") || "").split(";")[0];
ok(r.status === 200 && cookie.startsWith("presenter_token="), "correct password sets cookie");
r = await fetch(BASE + "/api/me", { headers: { Cookie: cookie } });
ok(r.status === 200, "/api/me OK with cookie");

// realtime
const pres = await open(`${WSBASE}/ws?role=presenter&cid=pres-test`, { Cookie: cookie });
await waitFor(pres, (m) => m.type === "state");
pres.send(JSON.stringify({ type: "clear" }));
pres.send(JSON.stringify({ type: "lock", locked: false }));
await sleep(300);

const a = await open(`${WSBASE}/ws?role=participant&cid=alice-${Date.now()}`);
const b = await open(`${WSBASE}/ws?role=participant&cid=bob-${Date.now()}`);
await waitFor(pres, (m) => m.type === "state" && m.participants >= 2);
ok(true, "presenter sees 2 participants online");

a.send(JSON.stringify({ type: "submit", text: "Auto-summarise meeting notes into action items", category: "Meetings", name: "Alice" }));
await waitFor(a, (m) => m.type === "submitted");
const ps = await waitFor(pres, (m) => m.type === "state" && m.ideas.some((i) => i.text.startsWith("Auto-summarise")));
ok(ps.ideas[0].name === "Alice" && ps.ideas[0].category === "Meetings", "presenter receives idea live");
const bs = await waitFor(b, (m) => m.type === "state" && m.ideas.length === 1);
ok(bs.ideas[0].mine === false, "other participant receives idea live");

a.send(JSON.stringify({ type: "submit", text: "Auto-summarise meeting notes into action items", category: "Meetings", name: "Alice" }));
await sleep(1600);
a.send(JSON.stringify({ type: "submit", text: "Auto-summarise meeting notes into action items", category: "Meetings", name: "Alice" }));
const dupErr = await waitFor(a, (m) => m.type === "error");
ok(!!dupErr, "duplicate / rapid submissions blocked: " + dupErr.message);

const id = bs.ideas[0].id;
b.send(JSON.stringify({ type: "vote", id }));
const voted = await waitFor(pres, (m) => m.type === "state" && m.ideas.find((i) => i.id === id)?.votes === 1);
ok(!!voted, "like counted");
b.send(JSON.stringify({ type: "vote", id }));
await waitFor(pres, (m) => m.type === "state" && m.ideas.find((i) => i.id === id)?.votes === 0);
ok(true, "like toggles off");

// participant cannot moderate
b.send(JSON.stringify({ type: "delete", id }));
await sleep(400);
ok(lastState(pres).ideas.length === 1, "participant cannot delete ideas");

// presenter controls
pres.send(JSON.stringify({ type: "hide", id, hidden: true }));
await waitFor(b, (m) => m.type === "state" && m.ideas.length === 0);
const hiddenState = await waitFor(pres, (m) => m.type === "state" && m.ideas[0]?.hidden === true);
ok(!!hiddenState, "hide removes idea from participants, presenter still sees it");
pres.send(JSON.stringify({ type: "hide", id, hidden: false }));
pres.send(JSON.stringify({ type: "spotlight", id }));
await waitFor(b, (m) => m.type === "state" && m.spotlight === id);
ok(true, "spotlight shown to participants");
pres.send(JSON.stringify({ type: "lock", locked: true }));
await waitFor(b, (m) => m.type === "state" && m.locked);
b.send(JSON.stringify({ type: "submit", text: "Should be blocked", category: "Other" }));
const lockErr = await waitFor(b, (m) => m.type === "error");
ok(/closed/i.test(lockErr.message), "locked room blocks submissions");
pres.send(JSON.stringify({ type: "lock", locked: false }));

r = await fetch(BASE + "/api/export.csv", { headers: { Cookie: cookie } });
const csv = await r.text();
ok(r.status === 200 && csv.includes("Auto-summarise"), "CSV export works");

pres.send(JSON.stringify({ type: "clear" }));
await waitFor(b, (m) => m.type === "state" && m.ideas.length === 0 && !m.spotlight);
ok(true, "clear all works");

a.close(); b.close(); pres.close();
console.log(failures ? `\n${failures} FAILURE(S)` : "\nALL TESTS PASSED");
process.exit(failures ? 1 : 0);
