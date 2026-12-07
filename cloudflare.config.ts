import { bindings, defineConfig, exports } from "cf/config";
import * as entrypoint from "./src/index.ts" with { type: "cf-worker" };

export default defineConfig({
	worker: {
		name: "sparkboard",
		compatibilityDate: "2026-12-03",
		entrypoint,
		exports: {
			Room: exports.durableObject({ storage: "sqlite" }),
			Registry: exports.durableObject({ storage: "sqlite" }),
		},
		env: {
			ROOM: bindings.durableObject({ worker: "sparkboard", exportName: "Room" }),
			REGISTRY: bindings.durableObject({ worker: "sparkboard", exportName: "Registry" }),
			PRESENTER_PASSWORD: bindings.secret(),
		},
	},
});
