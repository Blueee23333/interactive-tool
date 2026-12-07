import { SELF } from "cloudflare:test";
import { expect, it } from "vite-plus/test";

it("serves the SparkBoard join page and assets", async () => {
	const res = await SELF.fetch("https://example.com/");
	expect(res.status).toBe(200);
	const body = await res.text();
	expect(body).toContain("SparkBoard");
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

it("seeds the SKILLS room publicly and protects presenter APIs", async () => {
	const room = await SELF.fetch("https://example.com/api/rooms/SKILLS");
	expect(room.status).toBe(200);
	const data = (await room.json()) as { ok: boolean; room: { code: string } };
	expect(data.ok).toBe(true);
	expect(data.room.code).toBe("SKILLS");

	expect((await SELF.fetch("https://example.com/api/me")).status).toBe(401);
	expect((await SELF.fetch("https://example.com/api/rooms")).status).toBe(401);
	expect((await SELF.fetch("https://example.com/api/rooms/SKILLS/export.csv")).status).toBe(401);
});
