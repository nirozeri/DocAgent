import { defineConfig } from "tsup";

export default defineConfig({
  entry: ["src/index.ts"],
  format: ["esm"],
  dts: true,
  clean: true,
  banner: { js: "#!/usr/bin/env node" },
  // The browser UI page (and the scripts it inlines) is read at runtime from next to the bundle.
  onSuccess: "cp src/ui/page.html src/ui/setup-flow.js dist/",
});
