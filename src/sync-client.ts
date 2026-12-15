import { splitIntoBlocks } from "./chunker";
import type { ConflictPolicy, DeltaEvent, FileEntry } from "./types";

export type TransportFetch = (req: Request) => Promise<Response>;

/**
 * Stateful Delta-Sync Client implementing Dropbox's RSYNC-inspired block protocol:
 * 1. `pushFile`: Chunks file locally -> asks server `/api/blocks/check` which SHA-256 blocks
 *    are missing -> uploads ONLY missing blocks -> commits manifest `/api/files/commit`.
 * 2. `pullDelta`: Polls `/api/sync/delta?cursor=N`, fetches ONLY blocks not already cached
 *    locally by the client, reconstructs updated files, and removes deleted tombstones.
 */
export class DeltaSyncClient {
  private readonly baseUrl: string;
  private readonly chunkSizeBytes: number;
  private readonly transport: TransportFetch;

  private cursor = 0;
  private readonly localFiles = new Map<string, { version: number; bytes: Uint8Array }>();
  private readonly localBlockCache = new Map<string, Uint8Array>();

  public uploadedBlockCount = 0;
  public downloadedBlockCount = 0;

  constructor(
    baseUrl: string,
    chunkSizeBytes: number,
    transport: TransportFetch = (req) => fetch(req)
  ) {
    this.baseUrl = baseUrl.replace(/\/+$/, "");
    this.chunkSizeBytes = chunkSizeBytes;
    this.transport = transport;
  }

  public getLocalFile(path: string): { version: number; bytes: Uint8Array } | undefined {
    return this.localFiles.get(path);
  }

  public getCursor(): number {
    return this.cursor;
  }

  public async pushFile(
    path: string,
    bytes: Uint8Array,
    conflictPolicy: ConflictPolicy = "reject"
  ): Promise<FileEntry> {
    const { chunks } = splitIntoBlocks(bytes, this.chunkSizeBytes);
    for (const c of chunks) {
      this.localBlockCache.set(c.hash, new Uint8Array(c.bytes));
    }

    const hashes = chunks.map((c) => c.hash);
    let missingSet = new Set<string>();

    if (hashes.length > 0) {
      const checkRes = await this.transport(
        new Request(`${this.baseUrl}/api/blocks/check`, {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ hashes }),
        })
      );
      if (!checkRes.ok) {
        throw new Error(`Block check failed with HTTP ${checkRes.status}`);
      }
      const checkData = (await checkRes.json()) as { missing: string[] };
      missingSet = new Set(checkData.missing);
    }

    for (const chunk of chunks) {
      if (!missingSet.has(chunk.hash)) continue;
      const putRes = await this.transport(
        new Request(`${this.baseUrl}/api/blocks/${chunk.hash}`, {
          method: "PUT",
          headers: { "Content-Type": "application/octet-stream" },
          body: chunk.bytes,
        })
      );
      if (!putRes.ok) {
        throw new Error(`Block upload failed for ${chunk.hash}: HTTP ${putRes.status}`);
      }
      this.uploadedBlockCount += 1;
    }

    const existing = this.localFiles.get(path);
    const commitRes = await this.transport(
      new Request(`${this.baseUrl}/api/files/commit`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          path,
          blockHashes: hashes,
          baseVersion: existing?.version,
          conflictPolicy,
        }),
      })
    );

    if (!commitRes.ok) {
      const errBody = (await commitRes.json()) as { error?: string };
      throw new Error(errBody.error ?? `Commit failed with HTTP ${commitRes.status}`);
    }

    const committed = (await commitRes.json()) as FileEntry;
    this.localFiles.set(committed.path, {
      version: committed.version,
      bytes: new Uint8Array(bytes),
    });
    return committed;
  }

  public async pullDelta(): Promise<DeltaEvent[]> {
    const applied: DeltaEvent[] = [];

    while (true) {
      const res = await this.transport(
        new Request(`${this.baseUrl}/api/sync/delta?cursor=${this.cursor}`)
      );
      if (!res.ok) {
        throw new Error(`Delta sync failed with HTTP ${res.status}`);
      }

      const payload = (await res.json()) as {
        cursor: number;
        hasMore: boolean;
        entries: DeltaEvent[];
      };

      for (const ev of payload.entries) {
        applied.push(ev);
        if (ev.deleted) {
          this.localFiles.delete(ev.path);
          continue;
        }

        const parts: Uint8Array[] = [];
        let totalLen = 0;

        for (const h of ev.blockHashes) {
          let block = this.localBlockCache.get(h);
          if (!block) {
            const bRes = await this.transport(
              new Request(`${this.baseUrl}/api/blocks/${h}`)
            );
            if (!bRes.ok) {
              throw new Error(`Failed to fetch block ${h}: HTTP ${bRes.status}`);
            }
            block = new Uint8Array(await bRes.arrayBuffer());
            this.localBlockCache.set(h, block);
            this.downloadedBlockCount += 1;
          }
          parts.push(block);
          totalLen += block.byteLength;
        }

        const assembled = new Uint8Array(totalLen);
        let offset = 0;
        for (const p of parts) {
          assembled.set(p, offset);
          offset += p.byteLength;
        }

        this.localFiles.set(ev.path, { version: ev.version, bytes: assembled });
      }

      this.cursor = payload.cursor;
      if (!payload.hasMore) break;
    }

    return applied;
  }
}
