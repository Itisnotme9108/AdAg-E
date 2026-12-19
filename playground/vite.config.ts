import tailwindcss from "@tailwindcss/vite";
import react from "@vitejs/plugin-react";
import path from "node:path";
import { defineConfig } from "vite";

export default defineConfig({
  plugins: [react(), tailwindcss()],
  resolve: {
    alias: {
      "@yourvoice/client-sdk": path.resolve(__dirname, "../sdk/src/index.ts")
    }
  },
  server: {
    host: "127.0.0.1",
    port: 5173,
    allowedHosts: true
  }
});
