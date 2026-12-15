import { mkdirSync } from "node:fs";
import { join } from "node:path";
import { DropboxApp } from "./app";

const port = Number.parseInt(process.env.PORT ?? "3002", 10) || 3002;
const storageDir = process.env.STORAGE_DIR ?? "data/vault";
mkdirSync(storageDir, { recursive: true });

const app = new DropboxApp({
  storageDir,
  dbPath: join(storageDir, "metadata.db"),
});

const server = Bun.serve({
  port,
  fetch: (req) => app.handleRequest(req),
});

console.log(`app-dropbox listening on http://localhost:${server.port}`);
