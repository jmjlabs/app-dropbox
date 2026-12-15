import { VaultError } from "./block-store";
import type { CommitManifestRequest, ConflictPolicy, DropboxConfig } from "./types";
import { renderVaultUi } from "./ui";
import { DropboxVault } from "./vault";

export const DEFAULT_DROPBOX_CONFIG: DropboxConfig = {
  storageDir: "data/vault",
  dbPath: "data/vault/metadata.db",
  chunkSizeBytes: 64 * 1024, // 64 KiB content-addressable chunks
  maxFileBytes: 50 * 1024 * 1024, // 50 MiB ceiling
};

function jsonResponse(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: {
      "Content-Type": "application/json; charset=utf-8",
      "Cache-Control": "no-store",
    },
  });
}

export class DropboxApp {
  public readonly vault: DropboxVault;
  public readonly config: DropboxConfig;

  constructor(overrides: Partial<DropboxConfig> = {}) {
    this.config = { ...DEFAULT_DROPBOX_CONFIG, ...overrides };
    this.vault = new DropboxVault(this.config);
  }

  public async handleRequest(req: Request, nowMs = Date.now()): Promise<Response> {
    const url = new URL(req.url);
    const pathname = url.pathname;
    const method = req.method.toUpperCase();

    try {
      if (pathname === "/health" && method === "GET") {
        return jsonResponse({ status: "ok", timestamp: nowMs });
      }

      if ((pathname === "/" || pathname === "/styles.css" || pathname === "/client.js") && method === "GET") {
        const assetName = pathname === "/" ? "index.html" : pathname.slice(1);
        const assetFile = Bun.file(`dist/site/${assetName}`);
        if (await assetFile.exists()) {
          const mime = assetName.endsWith(".css")
            ? "text/css; charset=utf-8"
            : assetName.endsWith(".js")
              ? "application/javascript; charset=utf-8"
              : "text/html; charset=utf-8";
          return new Response(assetFile, { status: 200, headers: { "Content-Type": mime } });
        }
        if (pathname === "/") {
          return new Response(renderVaultUi(), {
            status: 200,
            headers: { "Content-Type": "text/html; charset=utf-8" },
          });
        }
      }

      if (pathname === "/api/telemetry" && method === "GET") {
        return jsonResponse(this.vault.getTelemetry());
      }

      // 1. Check which SHA-256 blocks are missing prior to delta upload
      if (pathname === "/api/blocks/check" && method === "POST") {
        const body = (await req.json()) as { hashes?: unknown };
        if (!Array.isArray(body?.hashes) || !body.hashes.every((h) => typeof h === "string")) {
          return jsonResponse({ error: "Field 'hashes' (string[]) is required" }, 400);
        }
        const missing = this.vault.checkMissingBlocks(body.hashes as string[]);
        return jsonResponse({ missing });
      }

      // 2. Upload or Download a raw CAS block: PUT|GET /api/blocks/:hash
      if (pathname.startsWith("/api/blocks/")) {
        const hash = pathname.slice("/api/blocks/".length).toLowerCase();
        if (method === "PUT") {
          const bytes = new Uint8Array(await req.arrayBuffer());
          const res = this.vault.putBlock(hash, bytes, nowMs);
          return jsonResponse(res, res.storedNew ? 201 : 200);
        }
        if (method === "GET") {
          const block = this.vault.blocks.getBlock(hash);
          if (!block) {
            return jsonResponse({ error: "Block not found" }, 404);
          }
          return new Response(block, {
            status: 200,
            headers: {
              "Content-Type": "application/octet-stream",
              "Cache-Control": "public, max-age=31536000, immutable",
            },
          });
        }
      }

      // 3. Commit ordered block manifest as a file revision: POST /api/files/commit
      if (pathname === "/api/files/commit" && method === "POST") {
        const body = (await req.json()) as Partial<CommitManifestRequest>;
        if (typeof body?.path !== "string" || !Array.isArray(body?.blockHashes)) {
          return jsonResponse({ error: "Fields 'path' and 'blockHashes' are required" }, 400);
        }
        const entry = this.vault.commitManifest(
          {
            path: body.path,
            blockHashes: body.blockHashes,
            baseVersion: body.baseVersion,
            conflictPolicy: body.conflictPolicy,
          },
          nowMs
        );
        return jsonResponse(entry, 201);
      }

      // 4. Direct full-file PUT, workspace list GET, or file DELETE: /api/files
      if (pathname === "/api/files") {
        if (method === "GET") {
          const includeDeleted = url.searchParams.get("includeDeleted") === "true";
          return jsonResponse({ items: this.vault.listFiles(includeDeleted) });
        }

        const filePath = url.searchParams.get("path") ?? "";
        if (method === "PUT") {
          const bytes = new Uint8Array(await req.arrayBuffer());
          const baseVerParam = url.searchParams.get("baseVersion");
          const baseVersion = baseVerParam !== null ? Number.parseInt(baseVerParam, 10) : undefined;
          const conflictPolicy = (url.searchParams.get("conflictPolicy") as ConflictPolicy | null) ?? undefined;
          const entry = this.vault.uploadFullFile(
            filePath,
            bytes,
            { baseVersion, conflictPolicy },
            nowMs
          );
          return jsonResponse(entry, 201);
        }

        if (method === "DELETE") {
          const deleted = this.vault.deleteFile(filePath, nowMs);
          if (!deleted) {
            return jsonResponse({ error: "File not found" }, 404);
          }
          return jsonResponse(deleted, 200);
        }
      }

      // 5. Stream reconstructed file content (current or historical revision): GET /api/files/content
      if (pathname === "/api/files/content" && method === "GET") {
        const filePath = url.searchParams.get("path") ?? "";
        const verParam = url.searchParams.get("version");
        const version = verParam !== null ? Number.parseInt(verParam, 10) : undefined;
        const found = this.vault.readFileBytes(filePath, version);
        if (!found) {
          return jsonResponse({ error: "File or revision not found" }, 404);
        }
        const filename = found.entry.path.split("/").pop() ?? "download.bin";
        return new Response(found.bytes, {
          status: 200,
          headers: {
            "Content-Type": "application/octet-stream",
            "Content-Disposition": `inline; filename="${filename}"`,
            ETag: `"${found.entry.fileHash}"`,
            "X-File-Version": String(found.entry.version),
          },
        });
      }

      // 6. List revisions: GET /api/files/revisions?path=...
      if (pathname === "/api/files/revisions" && method === "GET") {
        const filePath = url.searchParams.get("path") ?? "";
        return jsonResponse({ revisions: this.vault.listRevisions(filePath) });
      }

      // 7. Point-in-time revision restore: POST /api/files/restore
      if (pathname === "/api/files/restore" && method === "POST") {
        const body = (await req.json()) as { path?: unknown; version?: unknown };
        if (typeof body?.path !== "string" || typeof body?.version !== "number") {
          return jsonResponse({ error: "Fields 'path' (string) and 'version' (number) are required" }, 400);
        }
        const restored = this.vault.restoreRevision(body.path, body.version, nowMs);
        return jsonResponse(restored, 200);
      }

      // 8. Incremental Delta Cursor Feed: GET /api/sync/delta?cursor=0
      if (pathname === "/api/sync/delta" && method === "GET") {
        const cursor = Number.parseInt(url.searchParams.get("cursor") ?? "0", 10) || 0;
        const limit = Number.parseInt(url.searchParams.get("limit") ?? "100", 10) || 100;
        return jsonResponse(this.vault.getDeltaSince(cursor, limit));
      }

      // 9. Garbage-collect unreferenced CAS blocks: POST /api/gc
      if (pathname === "/api/gc" && method === "POST") {
        return jsonResponse(this.vault.collectUnreferencedBlocks());
      }

      return jsonResponse({ error: "Route not found" }, 404);
    } catch (err) {
      if (err instanceof VaultError) {
        return jsonResponse({ error: err.message }, err.statusCode);
      }
      return jsonResponse({ error: "Internal server error" }, 500);
    }
  }

  public close(): void {
    this.vault.close();
  }
}
