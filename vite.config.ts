// Vite config for both pages. `root` is `web/`, so each page's own directory
// becomes the top of its own build output — dist/broadcast/, dist/listen/ —
// matching the layout the Caddyfile already serves from `/srv/broadcast` and
// `/srv/listen`. That keeps this ticket's Caddyfile diff to volume paths only.
//
// web/shared/i18n.ts is not a separate entry. Both pages import it (as
// `../shared/i18n`, extensionless — Vite resolves that against the file
// system exactly the way `tsc`'s `moduleResolution: bundler` does, and finds
// the `.ts` file). Both entries importing the same module gives it one
// shared, content-hashed chunk under `dist/assets/`, referenced by a
// root-absolute `<script src>` in each page's own HTML — Rollup does NOT
// inline a second copy into each page. That is why the Caddyfile needs an
// `/assets/*` route mirrored onto both origins, the same way it already
// mirrors `/shared/*`: see the Caddyfile's own note on that route.
//
// messages.json and channels.json are fetched at RUNTIME (`fetch()`), never
// imported, so Vite's import graph never sees them. `scripts/copy-static.sh`
// places them in the build output after `vite build` finishes; see there.
// hls.js, by contrast, IS imported — dynamically, from listen.ts — so Vite
// does see it and bundles it as its own chunk, fetched only where the
// browser cannot play HLS natively.
import { defineConfig } from "vite";
import { fileURLToPath } from "node:url";

const root = fileURLToPath(new URL("./web", import.meta.url));
const outDir = fileURLToPath(new URL("./dist", import.meta.url));

export default defineConfig({
	root,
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
