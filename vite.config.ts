// Vite config for both pages. `root` is `web/`, so each page's own directory
// becomes the top of its own build output — dist/broadcast/, dist/listen/ —
// matching the layout the Caddyfile already serves from `/srv/broadcast` and
// `/srv/listen`.
//
// Both pages are React (ADR 0009), styled with Tailwind CSS through its Vite
// plugin. Code both pages import — React, web/shared/, the compiled Lingui
// catalogues in web/shared/locales/ — goes into shared, content-hashed chunks
// under `dist/assets/`, referenced by a root-absolute URL from each page's own
// HTML. Rollup does NOT inline a second copy into each page. That is why the
// Caddyfile needs an `/assets/*` route mirrored onto both origins: see the
// Caddyfile's own note on that route.
//
// The catalogues must be compiled before this runs (`bun run catalogs`, which
// `bun run build` does first); see lingui.config.ts.
//
// channels.json is fetched at RUNTIME (`fetch()`), never imported, so Vite's
// import graph never sees it. `scripts/copy-static.sh` places it in the build
// output after `vite build` finishes; see there. hls.js, by contrast, IS
// imported — dynamically, from listen-controller.ts — so Vite does see it and
// bundles it as its own chunk, fetched only where the browser cannot play HLS
// natively.
import { defineConfig } from "vite";
import react from "@vitejs/plugin-react";
import tailwindcss from "@tailwindcss/vite";
import { fileURLToPath } from "node:url";

const root = fileURLToPath(new URL("./web", import.meta.url));
const outDir = fileURLToPath(new URL("./dist", import.meta.url));

export default defineConfig({
	root,
	plugins: [react(), tailwindcss()],
	// The import alias shadcn/ui writes into its components (components.json),
	// the same as tsconfig.json's `paths`.
	resolve: { alias: { "@": root } },
	build: {
		outDir,
		emptyOutDir: true,
		rollupOptions: {
			input: {
				broadcast: fileURLToPath(new URL("./web/broadcast/index.html", import.meta.url)),
				listen: fileURLToPath(new URL("./web/listen/index.html", import.meta.url)),
			},
		},
	},
});
