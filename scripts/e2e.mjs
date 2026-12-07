// Full end-to-end test for SparkBoard (rooms, all 4 question types, anonymous input, private 2-question Q&A)
// Usage: node scripts/e2e.mjs <baseUrl> <password>
const BASE = process.argv[2] || "http://localhost:8787";
const PW = process.argv[3];
if (!PW) { console.error("Usage: node scripts/e2e.mjs <baseUrl> <password>"); process.exit(1); }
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
const waitFor = (ws, pred, ms = 6000) => new Promise((res, rej) => {
	const hit = ws.msgs.slice().reverse().find(pred);
	if (hit) return res(hit);
	const t = setTimeout(() => rej(new Error("timeout waiting for state")), ms);
	ws.waiters.push({ pred, res: (m) => { clearTimeout(t); res(m); } });
});
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

// 1. Pages & public lookup
let r = await fetch(BASE + "/");
ok(r.status === 200 && (await r.text()).includes("SparkBoard"), "join page loads with SparkBoard branding");
r = await fetch(BASE + "/api/rooms/SKILLS");
ok(r.status === 200, "default SKILLS room exists");

// 2. Auth guards
ok((await fetch(BASE + "/api/me")).status === 401, "/api/me requires login");
ok((await fetch(BASE + "/api/rooms")).status === 401, "/api/rooms requires login");
let wsRejected = false;
try { const w = await open(`${WSBASE}/ws/SKILLS?role=presenter&cid=x`); w.close(); } catch { wsRejected = true; }
ok(wsRejected, "presenter websocket rejected without login");

r = await fetch(BASE + "/api/login", { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ password: PW }) });
const cookie = (r.headers.get("set-cookie") || "").split(";")[0];
ok(r.status === 200 && cookie.startsWith("presenter_token="), "presenter login succeeds");

// 3. Verify SKILLS room has revised main question + 2 revised Q&A prompts
const skillsPres = await open(`${WSBASE}/ws/SKILLS?role=presenter&cid=pres-skills`, { Cookie: cookie });
const skillsState = await waitFor(skillsPres, (m) => m.type === "state");
ok(skillsState.questions.length >= 1 && skillsState.questions[0].type === "open" && skillsState.questions[0].prompt.includes("daily work"), "SKILLS room seeded with revised free-text question");
ok(skillsState.qaPrompts.length === 2 && skillsState.qaPrompts[0].includes("AI Workspace") && skillsState.qaPrompts[1].includes("AI Workspace"), "SKILLS room has 2 revised Q&A prompts");
skillsPres.close();

// 4. Create a temporary custom-key room for full workflow testing
const testKey = "E2E" + String(Date.now()).slice(-4);
r = await fetch(BASE + "/api/rooms", { method: "POST", headers: { "Content-Type": "application/json", Cookie: cookie }, body: JSON.stringify({ title: "E2E Test Session", code: testKey }) });
ok(r.status === 200, `custom room ${testKey} created`);

const pres = await open(`${WSBASE}/ws/${testKey}?role=presenter&cid=pres`, { Cookie: cookie });
const pInit = await waitFor(pres, (m) => m.type === "state");
const qOpenId = pInit.activeId;

const alice = await open(`${WSBASE}/ws/${testKey}?role=participant&cid=alice`);
const bob = await open(`${WSBASE}/ws/${testKey}?role=participant&cid=bob`);
await waitFor(pres, (m) => m.type === "state" && m.participants >= 2);
ok(true, "presenter sees 2 anonymous participants online");

// 5. Free text response + privacy from other participants + spotlight
alice.send(JSON.stringify({ type: "respond", qid: qOpenId, value: "Automate weekly status summary decks" }));
await waitFor(alice, (m) => m.type === "ok" && m.action === "respond");
const openState = await waitFor(pres, (m) => m.type === "state" && m.results?.items?.length === 1);
ok(openState.results.items[0].text === "Automate weekly status summary decks", "free-text idea arrives live on presenter screen");
await sleep(200);
const bobOpen = bob.msgs.filter((m) => m.type === "state").at(-1);
ok(bobOpen && (bobOpen.results?.items?.length || 0) === 0, "other participants CANNOT see Alice's reply");
const rid = openState.results.items[0].id;
pres.send(JSON.stringify({ type: "spotlight", id: rid }));
await waitFor(bob, (m) => m.type === "state" && m.spotlight === rid);
ok(true, "spotlight syncs to participants");

// 6. Add & test Multiple Choice Poll
pres.send(JSON.stringify({ type: "addQuestion", activate: true, question: { type: "poll", prompt: "Best area for a skill?", options: ["Meetings", "Reports", "Research"] } }));
const pollSt = await waitFor(alice, (m) => m.type === "state" && m.question?.type === "poll");
alice.send(JSON.stringify({ type: "respond", qid: pollSt.question.id, value: 1 }));
await waitFor(pres, (m) => m.type === "state" && m.results?.kind === "poll" && m.results.counts[1] === 1);
ok(true, "multiple-choice poll works live");

// 7. Add & test Word Cloud
pres.send(JSON.stringify({ type: "addQuestion", activate: true, question: { type: "wordcloud", prompt: "One word for AI", settings: { maxPerPerson: 3 } } }));
const wcSt = await waitFor(alice, (m) => m.type === "state" && m.question?.type === "wordcloud");
alice.send(JSON.stringify({ type: "respond", qid: wcSt.question.id, value: "Speed" }));
await waitFor(pres, (m) => m.type === "state" && m.results?.kind === "wordcloud" && m.results.words.some((w) => w.word === "Speed"));
ok(true, "word cloud works live");

// 8. Add & test Rating Scale
pres.send(JSON.stringify({ type: "addQuestion", activate: true, question: { type: "scale", prompt: "Readiness?", settings: { min: 1, max: 5, lowLabel: "Low", highLabel: "High" } } }));
const scSt = await waitFor(alice, (m) => m.type === "state" && m.question?.type === "scale");
alice.send(JSON.stringify({ type: "respond", qid: scSt.question.id, value: 5 }));
await waitFor(pres, (m) => m.type === "state" && m.results?.kind === "scale" && m.results.average === 5);
ok(true, "rating scale works live");

// 9. Private Post-Session Q&A (2 questions, NEVER exposed to participants)
alice.send(JSON.stringify({ type: "submitQa", q1: "Should fail while closed", q2: "" }));
const closedErr = await waitFor(alice, (m) => m.type === "error");
ok(/not open/i.test(closedErr.message), "Q&A blocked before presenter opens it");

pres.send(JSON.stringify({ type: "settings", qaOpen: true }));
await waitFor(alice, (m) => m.type === "state" && m.qaOpen === true);
alice.send(JSON.stringify({ type: "submitQa", q1: "How to connect internal docs safely?", q2: "More templates please" }));
await waitFor(alice, (m) => m.type === "ok" && m.action === "submitQa");
const presQa = await waitFor(pres, (m) => m.type === "state" && m.qa?.length === 1);
ok(presQa.qa[0].q1.includes("internal docs") && presQa.qa[0].q2.includes("templates"), "presenter receives private 2-question Q&A");

await sleep(200);
const bobLatest = bob.msgs.filter((m) => m.type === "state").at(-1);
ok(bobLatest && !("qa" in bobLatest) && !JSON.stringify(bobLatest).includes("internal docs"), "private Q&A NEVER leaks to other participants");

// 10. CSV Export & Cleanup
r = await fetch(`${BASE}/api/rooms/${testKey}/export.csv`, { headers: { Cookie: cookie } });
const csv = await r.text();
ok(r.status === 200 && csv.includes("Automate weekly status") && csv.includes("internal docs"), "CSV export includes responses and private Q&A");

alice.close(); bob.close(); pres.close();
r = await fetch(`${BASE}/api/rooms/${testKey}`, { method: "DELETE", headers: { Cookie: cookie } });
ok(r.status === 200, `temporary room ${testKey} cleaned up`);

console.log(failures ? `\n${failures} FAILURE(S)` : "\nALL TESTS PASSED");
process.exit(failures ? 1 : 0);
