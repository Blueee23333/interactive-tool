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

// 1. Pages & no default room
let r = await fetch(BASE + "/");
ok(r.status === 200 && (await r.text()).includes("Notes"), "join page loads with Notes branding");
r = await fetch(BASE + "/api/rooms/SKILLS");
ok(r.status === 404, "no default SKILLS room exists");

// 2. Auth guards
ok((await fetch(BASE + "/api/me")).status === 401, "/api/me requires login");
ok((await fetch(BASE + "/api/rooms")).status === 401, "/api/rooms requires login");

r = await fetch(BASE + "/api/login", { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ password: PW }) });
const cookie = (r.headers.get("set-cookie") || "").split(";")[0];
ok(r.status === 200 && cookie.startsWith("presenter_token="), "presenter login succeeds");

// 3. Create a temporary custom-key room for full workflow testing
const testKey = "E2E" + String(Date.now()).slice(-4);
r = await fetch(BASE + "/api/rooms", { method: "POST", headers: { "Content-Type": "application/json", Cookie: cookie }, body: JSON.stringify({ title: "E2E Test Session", code: testKey }) });
ok(r.status === 200, `custom room ${testKey} created`);

let wsRejected = false;
try { const w = await open(`${WSBASE}/ws/${testKey}?role=presenter&cid=x`); w.close(); } catch { wsRejected = true; }
ok(wsRejected, "presenter websocket rejected without login");

const pres = await open(`${WSBASE}/ws/${testKey}?role=presenter&cid=pres`, { Cookie: cookie });
const pInit = await waitFor(pres, (m) => m.type === "state");
ok(pInit.questions.length === 1 && pInit.questions[0].type === "open" && pInit.questions[0].prompt.includes("daily work"), "new room starts with revised free-text question");
ok(pInit.qaConfig && pInit.qaConfig.q1Options.length >= 4 && pInit.qaConfig.r1Prompt && pInit.qaConfig.r2Prompt, "new room starts with 4-part Q&A config (options + two 1-5 ratings + comments)");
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

// 6b. Add & test Quiz MC (with answer, explanation, reveal, score, name & icon)
pres.send(JSON.stringify({ type: "settings", requireName: true }));
await waitFor(alice, (m) => m.type === "state" && m.requireName === true);
alice.send(JSON.stringify({ type: "profile", name: "Alice", avatar: "fox" }));
bob.send(JSON.stringify({ type: "profile", name: "Bob", avatar: "bunny" }));
await waitFor(alice, (m) => m.type === "ok" && m.action === "profile");
const avRes = await fetch(BASE + "/static/avatars/bunny.jpg");
ok(avRes.status === 200 && (avRes.headers.get("content-type") || "").includes("image/jpeg"), "uploaded avatar images served cleanly");
ok(true, "participant name & icon profile saved");

pres.send(JSON.stringify({
	type: "addQuestion",
	activate: true,
	question: {
		type: "quiz",
		prompt: "Which feature runs on a weekly timer?",
		options: ["Prompt", "Skill", "Schedule"],
		settings: { correctIndex: 2, explanation: "Schedule runs recurring tasks automatically at set times." },
	},
}));
const quizSt = await waitFor(alice, (m) => m.type === "state" && m.question?.type === "quiz");
ok(!("correctIndex" in (quizSt.question.settings || {})) && quizSt.results?.revealed === false, "quiz answer & explanation hidden before Show answer");
alice.send(JSON.stringify({ type: "respond", qid: quizSt.question.id, value: 2 }));
bob.send(JSON.stringify({ type: "respond", qid: quizSt.question.id, value: 0 }));
await waitFor(pres, (m) => m.type === "state" && m.results?.kind === "quiz" && m.results.count === 2);

pres.send(JSON.stringify({ type: "revealAnswer", id: quizSt.question.id, revealed: true }));
const aliceRev = await waitFor(alice, (m) => m.type === "state" && m.results?.revealed === true);
const bobRev = await waitFor(bob, (m) => m.type === "state" && m.results?.revealed === true);
ok(aliceRev.results.isCorrect === true && aliceRev.myScore?.score === 1 && aliceRev.results.explanation.includes("recurring"), "correct participant sees +1 score & explanation");
ok(bobRev.results.isCorrect === false && bobRev.myScore?.score === 0, "incorrect participant sees 0 score");
const presLb = await waitFor(pres, (m) => m.type === "state" && m.leaderboard?.length >= 2);
ok(presLb.leaderboard[0].name === "Alice" && presLb.leaderboard[0].avatar === "fox" && presLb.leaderboard[0].score === 1, "presenter scoreboard ranks Alice #1 with icon & score");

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
alice.send(JSON.stringify({ type: "submitQa", q1Choices: ["Prompting tips and best practices"], q1Other: "How to connect internal docs safely?", r1: 5, r2: 4, q2: "More templates please" }));
await waitFor(alice, (m) => m.type === "ok" && m.action === "submitQa");
const presQa = await waitFor(pres, (m) => m.type === "state" && m.qa?.length === 1);
ok(presQa.qa[0].q1.includes("Prompting tips") && presQa.qa[0].q1.includes("Other: How to connect internal docs") && presQa.qa[0].r1 === 5 && presQa.qa[0].r2 === 4 && presQa.qa[0].q2.includes("templates"), "presenter receives 4-part private Q&A (options + Other + two 1-5 scores + comments)");

await sleep(200);
const bobLatest = bob.msgs.filter((m) => m.type === "state").at(-1);
ok(bobLatest && !("qa" in bobLatest) && !JSON.stringify(bobLatest).includes("internal docs"), "private Q&A NEVER leaks to other participants");

// 10. Host-only Analytics API + CSV Export & Cleanup
ok((await fetch(BASE + "/api/analytics")).status === 401, "/api/analytics requires host login");
r = await fetch(`${BASE}/api/analytics?codes=${testKey}`, { headers: { Cookie: cookie } });
const an = await r.json();
ok(r.status === 200 && an.sessions?.length === 1 && an.sessions[0].qa?.length === 1, "analytics API returns single-session snapshot");
r = await fetch(`${BASE}/api/analytics/export.csv?codes=${testKey}`, { headers: { Cookie: cookie } });
const mcsv = await r.text();
ok(r.status === 200 && mcsv.includes(testKey) && mcsv.includes("Automate weekly status"), "merged analytics CSV export works");

r = await fetch(`${BASE}/api/rooms/${testKey}/export.csv`, { headers: { Cookie: cookie } });
const csv = await r.text();
ok(r.status === 200 && csv.includes("Automate weekly status") && csv.includes("internal docs"), "CSV export includes responses and private Q&A");

alice.close(); bob.close(); pres.close();
r = await fetch(`${BASE}/api/rooms/${testKey}`, { method: "DELETE", headers: { Cookie: cookie } });
ok(r.status === 200, `temporary room ${testKey} cleaned up`);

console.log(failures ? `\n${failures} FAILURE(S)` : "\nALL TESTS PASSED");
process.exit(failures ? 1 : 0);
