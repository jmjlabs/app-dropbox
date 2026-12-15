import { Database } from "bun:sqlite";
import { createHash } from "node:crypto";
import { ContentAddressableBlockStore, VaultError } from "./block-store";
import {
  buildConflictBranchPath,
  isValidSha256Hex,
  normalizeVaultPath,
  splitIntoBlocks,
} from "./chunker";
import type {
  BlockRef,
  CommitManifestRequest,
  DeltaEvent,
  DropboxConfig,
  FileEntry,
  FileRevision,
  StorageTelemetry,
} from "./types";

interface FileHeadRow {
  path: string;
  version: number;
  size: number;
  file_hash: string;
  updated_at: number;
  deleted: number;
}

interface RevisionRow {
  path: string;
  version: number;
  size: number;
  file_hash: string;
  created_at: number;
  deleted: number;
}

interface BlockRow {
  hash: string;
  size: number;
}

interface DeltaRow {
  cursor: number;
  path: string;
  version: number;
  deleted: number;
  size: number;
  file_hash: string;
  timestamp: number;
}

export class DropboxVault {
  private readonly db: Database;
  public readonly blocks: ContentAddressableBlockStore;
  public readonly config: DropboxConfig;

  constructor(config: DropboxConfig) {
    this.config = config;
    this.blocks = new ContentAddressableBlockStore(config.storageDir);
    this.db = new Database(config.dbPath, { create: true });
    this.initializeSchema();
  }

  private initializeSchema(): void {
    this.db.exec("PRAGMA journal_mode = WAL;");
    this.db.exec("PRAGMA foreign_keys = ON;");
    this.db.exec(`
      CREATE TABLE IF NOT EXISTS blocks (
        hash TEXT PRIMARY KEY,
        size INTEGER NOT NULL,
        created_at INTEGER NOT NULL
      );

      CREATE TABLE IF NOT EXISTS files (
        path TEXT PRIMARY KEY,
        version INTEGER NOT NULL,
        size INTEGER NOT NULL,
        file_hash TEXT NOT NULL,
        updated_at INTEGER NOT NULL,
        deleted INTEGER NOT NULL DEFAULT 0
      );

      CREATE TABLE IF NOT EXISTS revisions (
        path TEXT NOT NULL,
        version INTEGER NOT NULL,
        size INTEGER NOT NULL,
        file_hash TEXT NOT NULL,
        created_at INTEGER NOT NULL,
        deleted INTEGER NOT NULL DEFAULT 0,
        PRIMARY KEY (path, version)
      );

      CREATE TABLE IF NOT EXISTS revision_blocks (
        path TEXT NOT NULL,
        version INTEGER NOT NULL,
        seq INTEGER NOT NULL,
        block_hash TEXT NOT NULL REFERENCES blocks(hash),
        block_size INTEGER NOT NULL,
        PRIMARY KEY (path, version, seq)
      );

      CREATE INDEX IF NOT EXISTS idx_revision_blocks_hash
        ON revision_blocks(block_hash);

      CREATE TABLE IF NOT EXISTS sync_journal (
        cursor INTEGER PRIMARY KEY AUTOINCREMENT,
        path TEXT NOT NULL,
        version INTEGER NOT NULL,
        deleted INTEGER NOT NULL,
        size INTEGER NOT NULL,
        file_hash TEXT NOT NULL,
        timestamp INTEGER NOT NULL
      );
    `);
  }

  public checkMissingBlocks(hashes: ReadonlyArray<string>): string[] {
    return this.blocks.findMissing(hashes);
  }

  public putBlock(expectedHash: string, bytes: Uint8Array, nowMs = Date.now()): { storedNew: boolean; size: number } {
    if (bytes.byteLength > this.config.chunkSizeBytes * 4) {
      throw new VaultError("Block exceeds maximum allowed chunk size", 413);
    }
    const outcome = this.blocks.putBlock(expectedHash, bytes);
    this.db
      .query("INSERT OR IGNORE INTO blocks (hash, size, created_at) VALUES (?, ?, ?)")
      .run(expectedHash.toLowerCase(), bytes.byteLength, nowMs);
    return outcome;
  }

  /**
   * Direct full-file upload helper: splits `bytes` into CAS chunks, deduplicates
   * unchanged blocks automatically, and commits a new file revision.
   */
  public uploadFullFile(
    rawPath: string,
    bytes: Uint8Array,
    options: { baseVersion?: number; conflictPolicy?: "reject" | "branch" } = {},
    nowMs = Date.now()
  ): FileEntry {
    if (bytes.byteLength > this.config.maxFileBytes) {
      throw new VaultError(
        `File exceeds maximum size of ${this.config.maxFileBytes} bytes`,
        413
      );
    }

    const { chunks } = splitIntoBlocks(bytes, this.config.chunkSizeBytes);
    const blockHashes: string[] = [];
    for (const chunk of chunks) {
      this.putBlock(chunk.hash, chunk.bytes, nowMs);
      blockHashes.push(chunk.hash);
    }

    return this.commitManifest(
      {
        path: rawPath,
        blockHashes,
        baseVersion: options.baseVersion,
        conflictPolicy: options.conflictPolicy,
      },
      nowMs
    );
  }

  /**
   * Commits an ordered list of pre-uploaded block hashes as a new file revision
   * with optimistic concurrency checking against `baseVersion`.
   */
  public commitManifest(req: CommitManifestRequest, nowMs = Date.now()): FileEntry {
    const pathCheck = normalizeVaultPath(req.path);
    if (!pathCheck.ok) {
      throw new VaultError(pathCheck.error, 400);
    }
    let targetPath = pathCheck.path;

    // Verify all referenced blocks exist in CAS & compute total size + whole-file hash
    const blockRefs: BlockRef[] = [];
    let totalSize = 0;
    const wholeHasher = createHash("sha256");

    for (let i = 0; i < req.blockHashes.length; i++) {
      const h = req.blockHashes[i]!.toLowerCase();
      if (!isValidSha256Hex(h)) {
        throw new VaultError(`Invalid block hash at index ${i}`, 400);
      }

      const blockBytes = this.blocks.getBlock(h);
      if (!blockBytes) {
        throw new VaultError(`Missing block ${h}; upload missing blocks before commit`, 400);
      }

      this.db
        .query("INSERT OR IGNORE INTO blocks (hash, size, created_at) VALUES (?, ?, ?)")
        .run(h, blockBytes.byteLength, nowMs);

      wholeHasher.update(blockBytes);
      totalSize += blockBytes.byteLength;
      blockRefs.push({ seq: i, hash: h, size: blockBytes.byteLength });
    }

    if (totalSize > this.config.maxFileBytes) {
      throw new VaultError(
        `Committed file exceeds maximum size of ${this.config.maxFileBytes} bytes`,
        413
      );
    }

    const fileHash = wholeHasher.digest("hex");

    const tx = this.db.transaction((): FileEntry => {
      let head = this.db
        .query("SELECT * FROM files WHERE path = ?")
        .get(targetPath) as FileHeadRow | null;

      const currentVersion = head ? head.version : 0;

      if (req.baseVersion !== undefined && req.baseVersion !== currentVersion) {
        if (req.conflictPolicy === "branch") {
          targetPath = buildConflictBranchPath(targetPath, req.baseVersion, nowMs);
          head = null;
        } else {
          throw new VaultError(
            `Version conflict on ${targetPath}: expected baseVersion ${req.baseVersion}, head is ${currentVersion}`,
            409
          );
        }
      }

      // No-op idempotency: if active head already has identical fileHash, return existing head without version churn
      if (head && head.deleted === 0 && head.file_hash === fileHash) {
        return this.mapHeadRow(head);
      }

      const nextVersion = (head ? head.version : 0) + 1;

      this.db
        .query(
          `INSERT INTO files (path, version, size, file_hash, updated_at, deleted)
           VALUES (?, ?, ?, ?, ?, 0)
           ON CONFLICT(path) DO UPDATE SET
             version = excluded.version,
             size = excluded.size,
             file_hash = excluded.file_hash,
             updated_at = excluded.updated_at,
             deleted = 0`
        )
        .run(targetPath, nextVersion, totalSize, fileHash, nowMs);

      this.db
        .query(
          `INSERT INTO revisions (path, version, size, file_hash, created_at, deleted)
           VALUES (?, ?, ?, ?, ?, 0)`
        )
        .run(targetPath, nextVersion, totalSize, fileHash, nowMs);

      const insertRevBlock = this.db.query(
        `INSERT INTO revision_blocks (path, version, seq, block_hash, block_size)
         VALUES (?, ?, ?, ?, ?)`
      );
      for (const b of blockRefs) {
        insertRevBlock.run(targetPath, nextVersion, b.seq, b.hash, b.size);
      }

      this.db
        .query(
          `INSERT INTO sync_journal (path, version, deleted, size, file_hash, timestamp)
           VALUES (?, ?, 0, ?, ?, ?)`
        )
        .run(targetPath, nextVersion, totalSize, fileHash, nowMs);

      return {
        path: targetPath,
        version: nextVersion,
        size: totalSize,
        fileHash,
        updatedAt: nowMs,
        deleted: false,
      };
    });

    return tx();
  }

  public readFileBytes(rawPath: string, version?: number): { entry: FileRevision; bytes: Uint8Array } | null {
    const pathCheck = normalizeVaultPath(rawPath);
    if (!pathCheck.ok) {
      throw new VaultError(pathCheck.error, 400);
    }
    const cleanPath = pathCheck.path;

    let targetVersion = version;
    if (targetVersion === undefined) {
      const head = this.db
        .query("SELECT * FROM files WHERE path = ?")
        .get(cleanPath) as FileHeadRow | null;
      if (!head || head.deleted === 1) return null;
      targetVersion = head.version;
    }

    const revRow = this.db
      .query("SELECT * FROM revisions WHERE path = ? AND version = ?")
      .get(cleanPath, targetVersion) as RevisionRow | null;

    if (!revRow || revRow.deleted === 1) {
      return null;
    }

    const blockRows = this.db
      .query(
        "SELECT seq, block_hash AS hash, block_size AS size FROM revision_blocks WHERE path = ? AND version = ? ORDER BY seq ASC"
      )
      .all(cleanPath, targetVersion) as Array<{ seq: number; hash: string; size: number }>;

    const output = new Uint8Array(revRow.size);
    let offset = 0;
    for (const br of blockRows) {
      const chunk = this.blocks.getBlock(br.hash);
      if (!chunk) {
        throw new VaultError(`Corrupted storage: missing block ${br.hash}`, 500);
      }
      output.set(chunk, offset);
      offset += chunk.byteLength;
    }

    return {
      entry: {
        path: revRow.path,
        version: revRow.version,
        size: revRow.size,
        fileHash: revRow.file_hash,
        createdAt: revRow.created_at,
        deleted: false,
        blocks: blockRows,
      },
      bytes: output,
    };
  }

  public deleteFile(rawPath: string, nowMs = Date.now()): FileEntry | null {
    const pathCheck = normalizeVaultPath(rawPath);
    if (!pathCheck.ok) {
      throw new VaultError(pathCheck.error, 400);
    }
    const cleanPath = pathCheck.path;

    const tx = this.db.transaction((): FileEntry | null => {
      const head = this.db
        .query("SELECT * FROM files WHERE path = ?")
        .get(cleanPath) as FileHeadRow | null;
      if (!head || head.deleted === 1) {
        return null;
      }

      const nextVersion = head.version + 1;
      const emptyHash = createHash("sha256").digest("hex");

      this.db
        .query(
          "UPDATE files SET version = ?, size = 0, file_hash = ?, updated_at = ?, deleted = 1 WHERE path = ?"
        )
        .run(nextVersion, emptyHash, nowMs, cleanPath);

      this.db
        .query(
          "INSERT INTO revisions (path, version, size, file_hash, created_at, deleted) VALUES (?, ?, 0, ?, ?, 1)"
        )
        .run(cleanPath, nextVersion, emptyHash, nowMs);

      this.db
        .query(
          "INSERT INTO sync_journal (path, version, deleted, size, file_hash, timestamp) VALUES (?, ?, 1, 0, ?, ?)"
        )
        .run(cleanPath, nextVersion, emptyHash, nowMs);

      return {
        path: cleanPath,
        version: nextVersion,
        size: 0,
        fileHash: emptyHash,
        updatedAt: nowMs,
        deleted: true,
      };
    });

    return tx();
  }

  /**
   * Restores a file to a historical `targetVersion` in O(B) metadata pointers
   * without duplicating or re-uploading any physical block bytes!
   */
  public restoreRevision(rawPath: string, targetVersion: number, nowMs = Date.now()): FileEntry {
    const pathCheck = normalizeVaultPath(rawPath);
    if (!pathCheck.ok) {
      throw new VaultError(pathCheck.error, 400);
    }
    const cleanPath = pathCheck.path;

    const revRow = this.db
      .query("SELECT * FROM revisions WHERE path = ? AND version = ?")
      .get(cleanPath, targetVersion) as RevisionRow | null;

    if (!revRow || revRow.deleted === 1) {
      throw new VaultError(`Revision v${targetVersion} for ${cleanPath} not found or is a tombstone`, 404);
    }

    const blockRows = this.db
      .query(
        "SELECT block_hash FROM revision_blocks WHERE path = ? AND version = ? ORDER BY seq ASC"
      )
      .all(cleanPath, targetVersion) as Array<{ block_hash: string }>;

    return this.commitManifest(
      {
        path: cleanPath,
        blockHashes: blockRows.map((b) => b.block_hash),
      },
      nowMs
    );
  }

  public listFiles(includeDeleted = false): FileEntry[] {
    const sql = includeDeleted
      ? "SELECT * FROM files ORDER BY path ASC"
      : "SELECT * FROM files WHERE deleted = 0 ORDER BY path ASC";
    const rows = this.db.query(sql).all() as FileHeadRow[];
    return rows.map((r) => this.mapHeadRow(r));
  }

  public listRevisions(rawPath: string): FileRevision[] {
    const pathCheck = normalizeVaultPath(rawPath);
    if (!pathCheck.ok) {
      throw new VaultError(pathCheck.error, 400);
    }
    const cleanPath = pathCheck.path;

    const revRows = this.db
      .query("SELECT * FROM revisions WHERE path = ? ORDER BY version DESC")
      .all(cleanPath) as RevisionRow[];

    return revRows.map((rev) => {
      const blocks = this.db
        .query(
          "SELECT seq, block_hash AS hash, block_size AS size FROM revision_blocks WHERE path = ? AND version = ? ORDER BY seq ASC"
        )
        .all(cleanPath, rev.version) as BlockRef[];

      return {
        path: rev.path,
        version: rev.version,
        size: rev.size,
        fileHash: rev.file_hash,
        createdAt: rev.created_at,
        deleted: rev.deleted === 1,
        blocks,
      };
    });
  }

  /**
   * Incremental cursor-based delta feed returning the latest state change per modified path
   * since `sinceCursor` so sync peers catch up without scanning unchanged files.
   */
  public getDeltaSince(sinceCursor = 0, limit = 100): { cursor: number; hasMore: boolean; entries: DeltaEvent[] } {
    const clampedLimit = Math.max(1, Math.min(500, Math.floor(limit)));
    const rows = this.db
      .query(
        "SELECT * FROM sync_journal WHERE cursor > ? ORDER BY cursor ASC LIMIT ?"
      )
      .all(sinceCursor, clampedLimit + 1) as DeltaRow[];

    const hasMore = rows.length > clampedLimit;
    const slice = hasMore ? rows.slice(0, clampedLimit) : rows;
    const latestCursor = slice.length > 0 ? slice[slice.length - 1]!.cursor : sinceCursor;

    // Coalesce intermediate edits within the window to the latest event per path
    const latestByPath = new Map<string, DeltaRow>();
    for (const r of slice) {
      latestByPath.set(r.path, r);
    }

    const entries: DeltaEvent[] = [];
    for (const r of latestByPath.values()) {
      const blockRows =
        r.deleted === 1
          ? []
          : (this.db
              .query(
                "SELECT block_hash FROM revision_blocks WHERE path = ? AND version = ? ORDER BY seq ASC"
              )
              .all(r.path, r.version) as Array<{ block_hash: string }>);

      entries.push({
        cursor: r.cursor,
        path: r.path,
        version: r.version,
        deleted: r.deleted === 1,
        size: r.size,
        fileHash: r.file_hash,
        blockHashes: blockRows.map((b) => b.block_hash),
        timestamp: r.timestamp,
      });
    }

    return { cursor: latestCursor, hasMore, entries };
  }

  /**
   * Garbage-collects orphan CAS blocks not referenced by any stored revision
   * (or after old revisions are pruned).
   */
  public collectUnreferencedBlocks(): { removedBlocks: number; reclaimedBytes: number } {
    const orphans = this.db
      .query(
        `SELECT b.hash, b.size
         FROM blocks b
         LEFT JOIN revision_blocks rb ON rb.block_hash = b.hash
         WHERE rb.block_hash IS NULL`
      )
      .all() as BlockRow[];

    let reclaimedBytes = 0;
    for (const orphan of orphans) {
      this.blocks.removeBlockFile(orphan.hash);
      this.db.query("DELETE FROM blocks WHERE hash = ?").run(orphan.hash);
      reclaimedBytes += orphan.size;
    }

    return { removedBlocks: orphans.length, reclaimedBytes };
  }

  public getTelemetry(): StorageTelemetry {
    const activeAgg = this.db
      .query(
        "SELECT COUNT(*) AS cnt, COALESCE(SUM(size), 0) AS logical_bytes FROM files WHERE deleted = 0"
      )
      .get() as { cnt: number; logical_bytes: number };

    // Also include historical revision logical bytes for total logical footprint comparison
    const revAgg = this.db
      .query("SELECT COALESCE(SUM(size), 0) AS total_rev_bytes FROM revisions WHERE deleted = 0")
      .get() as { total_rev_bytes: number };

    const blockAgg = this.db
      .query("SELECT COUNT(*) AS cnt, COALESCE(SUM(size), 0) AS phys_bytes FROM blocks")
      .get() as { cnt: number; phys_bytes: number };

    const cursorAgg = this.db
      .query("SELECT COALESCE(MAX(cursor), 0) AS max_cursor FROM sync_journal")
      .get() as { max_cursor: number };

    const logicalRef = Math.max(activeAgg.logical_bytes, revAgg.total_rev_bytes);
    const ratio =
      blockAgg.phys_bytes > 0 ? Number((logicalRef / blockAgg.phys_bytes).toFixed(2)) : 1.0;

    return {
      activeFiles: activeAgg.cnt,
      logicalBytes: logicalRef,
      uniqueBlocks: blockAgg.cnt,
      physicalBytes: blockAgg.phys_bytes,
      deduplicationRatio: ratio,
      latestCursor: cursorAgg.max_cursor,
    };
  }

  public close(): void {
    this.db.close();
  }

  private mapHeadRow(row: FileHeadRow): FileEntry {
    return {
      path: row.path,
      version: row.version,
      size: row.size,
      fileHash: row.file_hash,
      updatedAt: row.updated_at,
      deleted: row.deleted === 1,
    };
  }
}
