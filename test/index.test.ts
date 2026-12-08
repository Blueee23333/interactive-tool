import { SELF } from "cloudflare:test";
import { expect, it } from "vite-plus/test";

it("serves the Notes join page and assets", async () => {
	const res = await SELF.fetch("https://example.com/");
	expect(res.status).toBe(200);
	const body = await res.text();
	expect(body).toContain("Notes");
	expect(body).toContain("Room key");

	const css = await SELF.fetch("https://example.com/static/app.css");
	expect(css.status).toBe(200);
	expect(await css.text()).toContain("#D04A02");

	const js = await SELF.fetch("https://example.com/static/ui.js");
	expect(js.status).toBe(200);
	expect(await js.text()).toContain("SparkUI");
});

it("serves the host login page and redirects /presenter to /host", async () => {
	const host = await SELF.fetch("https://example.com/host");
	expect(host.status).toBe(200);
	expect(await host.text()).toContain("Presenter login");

	const redir = await SELF.fetch("https://example.com/presenter", { redirect: "manual" });
	expect(redir.status).toBe(302);
	expect(redir.headers.get("location")).toContain("/host");
});

it("returns 404 for unknown rooms and protects presenter APIs", async () => {
	const room = await SELF.fetch("https://example.com/api/rooms/NOPE99");
	expect(room.status).toBe(404);

	expect((await SELF.fetch("https://example.com/api/me")).status).toBe(401);
	expect((await SELF.fetch("https://example.com/api/rooms")).status).toBe(401);
	expect((await SELF.fetch("https://example.com/api/rooms/NOPE99/export.csv")).status).toBe(401);
	expect((await SELF.fetch("https://example.com/api/analytics")).status).toBe(401);
	expect((await SELF.fetch("https://example.com/api/analytics/export.csv")).status).toBe(401);
});
