import react from "@vitejs/plugin-react";
import { defineConfig } from "vite";

// `bun run dev:web` serves this page from example/web on port 5173. It reads
// VITE_CONVEX_URL from the repository root's .env.local (`bunx convex dev`
// writes it there).
export default defineConfig({
  plugins: [react()],
  envDir: "../..",
  server: { port: 5173, strictPort: true },
});
