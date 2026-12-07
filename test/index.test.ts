import { SELF } from "cloudflare:test";
import { expect, it } from "vite-plus/test";

it("serves the participant page", async () => {
	const res = await SELF.fetch("https://example.com/");
	expect(res.status).toBe(200);
	expect(await res.text()).toContain("Submit idea");
});

it("serves the presenter login page", async () => {
	const res = await SELF.fetch("https://example.com/presenter");
	expect(res.status).toBe(200);
	expect(await res.text()).toContain("Presenter login");
});

it("protects presenter APIs", async () => {
	expect((await SELF.fetch("https://example.com/api/me")).status).toBe(401);
	expect((await SELF.fetch("https://example.com/api/export.csv")).status).toBe(401);
	const res = await SELF.fetch("https://example.com/api/login", {
		method: "POST",
		headers: { "Content-Type": "application/json" },
		body: JSON.stringify({ password: "definitely-wrong" }),
	});
	expect(res.status).toBe(401);
});
