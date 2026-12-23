import path from "node:path";
import { defineConfig } from "vitest/config";

// The app's "@/…" import alias (tsconfig paths), so tests can load route
// handlers, which import through it.
export default defineConfig({
  resolve: { alias: { "@": path.resolve(__dirname, "src") } },
});
