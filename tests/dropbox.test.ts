import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DropboxApp } from "../src/app";
import { sha256Hex } from "../src/chunker";
import { DeltaSyncClient } from "../src/sync-client";

let tempDir = "";
let app: DropboxApp;

beforeEach(() => {
  tempDir = mkdtempSync(join(tmpdir(), "jmjlabs-dropbox-"));
  app = new DropboxApp({
    storageDir: tempDir,
    dbPath: join(tempDir, "meta.db"),
    chunkSizeBytes: 1024, // 1 KiB chunks for multi-block deduplication testing
  });
});

afterEach(() => {
  app.close();
  rmSync(tempDir, { recursive: true, force: true });
});

describe("Content-Addressable Block Deduplication & Security Guards", () => {
  test("verifies SHA-256 block integrity and deduplicates shared blocks across versions and files", async () => {
    const chunkA = new Uint8Array(1024).fill(65); // 'A' * 1024
    const chunkB = new Uint8Array(1024).fill(66); // 'B' * 1024
    const chunkC = new Uint8Array(1024).fill(67); // 'C' * 1024

    // Corrupted upload with wrong SHA-256 -> 400 Bad Request
    const badPut = await app.handleRequest(
      new Request(`http://vault.local/api/blocks/${"0".repeat(64)}`, {
        method: "PUT",
        body: chunkA,
      })
    );
    expect(badPut.status).toBe(400);

    // Upload v1 = [A, B] (2048 bytes)
    const v1Bytes = new Uint8Array(2048);
    v1Bytes.set(chunkA, 0);
    v1Bytes.set(chunkB, 1024);

    const putV1 = await app.handleRequest(
      new Request("http://vault.local/api/files?path=/project/spec.bin", {
        method: "PUT",
        body: v1Bytes,
      })
    );
    expect(putV1.status).toBe(201);

    // Upload v2 = [A, C] (2048 bytes -> shares chunkA with v1!)
    const v2Bytes = new Uint8Array(2048);
    v2Bytes.set(chunkA, 0);
    v2Bytes.set(chunkC, 1024);

    const putV2 = await app.handleRequest(
      new Request("http://vault.local/api/files?path=/project/spec.bin", {
        method: "PUT",
        body: v2Bytes,
      })
    );
    expect(putV2.status).toBe(201);

    // Total logical revision bytes = 4096, but physical unique blocks = 3 (A, B, C = 3072 bytes)!
    const statsRes = await app.handleRequest(new Request("http://vault.local/api/telemetry"));
    const stats = (await statsRes.json()) as {
      uniqueBlocks: number;
      physicalBytes: number;
      logicalBytes: number;
      deduplicationRatio: number;
    };
    expect(stats.uniqueBlocks).toBe(3);
    expect(stats.physicalBytes).toBe(3072);
    expect(stats.logicalBytes).toBe(4096);
    expect(stats.deduplicationRatio).toBeGreaterThan(1.3);
  });

  test("rejects directory traversal paths with 400 Bad Request", async () => {
    for (const malicious of ["../../etc/passwd", "/docs/../../../secret", "a\\b.txt"]) {
      const res = await app.handleRequest(
        new Request(`http://vault.local/api/files?path=${encodeURIComponent(malicious)}`, {
          method: "PUT",
          body: new TextEncoder().encode("payload"),
        })
      );
      expect(res.status).toBe(400);
    }
  });
});

describe("Two-Client Incremental Delta Sync, Revisions & Conflict Resolution", () => {
  test("synchronizes only modified delta blocks between Client A and Client B", async () => {
    const transport = (req: Request) => app.handleRequest(req);
    const clientA = new DeltaSyncClient("http://vault.local", 1024, transport);
    const clientB = new DeltaSyncClient("http://vault.local", 1024, transport);

    // 1. Client A pushes a 3-block (3072 B) file [Block0, Block1, Block2]
    const b0 = new Uint8Array(1024).fill(10);
    const b1 = new Uint8Array(1024).fill(20);
    const b2 = new Uint8Array(1024).fill(30);
    const initialFile = new Uint8Array(3072);
    initialFile.set(b0, 0);
    initialFile.set(b1, 1024);
    initialFile.set(b2, 2048);

    const entryV1 = await clientA.pushFile("/notes/roadmap.dat", initialFile);
    expect(entryV1.version).toBe(1);
    expect(clientA.uploadedBlockCount).toBe(3);

    // 2. Client B pulls incremental delta -> downloads all 3 blocks and reconstructs exact file
    const events1 = await clientB.pullDelta();
    expect(events1).toHaveLength(1);
    expect(clientB.downloadedBlockCount).toBe(3);
    expect(sha256Hex(clientB.getLocalFile("/notes/roadmap.dat")!.bytes)).toBe(
      sha256Hex(initialFile)
    );

    // 3. Client A modifies ONLY the middle 1 KiB block (b1 -> b1Modified) and pushes v2!
    const b1Modified = new Uint8Array(1024).fill(99);
    const updatedFile = new Uint8Array(3072);
    updatedFile.set(b0, 0);
    updatedFile.set(b1Modified, 1024);
    updatedFile.set(b2, 2048);

    const entryV2 = await clientA.pushFile("/notes/roadmap.dat", updatedFile);
    expect(entryV2.version).toBe(2);
    // Only 1 new block was uploaded over the wire (3 + 1 = 4)!
    expect(clientA.uploadedBlockCount).toBe(4);

    // 4. Client B pulls incremental delta -> fetches ONLY the 1 changed middle block (3 + 1 = 4)!
    const events2 = await clientB.pullDelta();
    expect(events2).toHaveLength(1);
    expect(clientB.downloadedBlockCount).toBe(4);
    expect(sha256Hex(clientB.getLocalFile("/notes/roadmap.dat")!.bytes)).toBe(
      sha256Hex(updatedFile)
    );
  });

  test("detects stale baseVersion concurrent edit conflicts (409 reject & conflict-copy branch) and supports point-in-time rollback", async () => {
    const v1 = new TextEncoder().encode("Version 1 canonical specification");
    const v2 = new TextEncoder().encode("Version 2 peer update");
    const staleEdit = new TextEncoder().encode("Offline concurrent edit based on v1");

    await app.handleRequest(
      new Request("http://vault.local/api/files?path=/arch/adr-01.md", {
        method: "PUT",
        body: v1,
      }),
      1000
    );
    await app.handleRequest(
      new Request("http://vault.local/api/files?path=/arch/adr-01.md", {
        method: "PUT",
        body: v2,
      }),
      2000
    );

    // 1. Stale baseVersion=1 with default 'reject' policy -> 409 Conflict
    const conflictReject = await app.handleRequest(
      new Request("http://vault.local/api/files?path=/arch/adr-01.md&baseVersion=1", {
        method: "PUT",
        body: staleEdit,
      }),
      3000
    );
    expect(conflictReject.status).toBe(409);

    // 2. Stale baseVersion=1 with 'branch' policy -> preserves both by creating conflicted copy!
    const conflictBranch = await app.handleRequest(
      new Request(
        "http://vault.local/api/files?path=/arch/adr-01.md&baseVersion=1&conflictPolicy=branch",
        { method: "PUT", body: staleEdit }
      ),
      3000
    );
    expect(conflictBranch.status).toBe(201);
    const branchedEntry = (await conflictBranch.json()) as { path: string; version: number };
    expect(branchedEntry.path).toContain("conflicted-v1");

    // 3. Point-in-time rollback of /arch/adr-01.md back to v1 -> creates v3 matching v1 content
    const restoreRes = await app.handleRequest(
      new Request("http://vault.local/api/files/restore", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ path: "/arch/adr-01.md", version: 1 }),
      }),
      4000
    );
    expect(restoreRes.status).toBe(200);
    const restored = (await restoreRes.json()) as { version: number };
    expect(restored.version).toBe(3);

    const dlRes = await app.handleRequest(
      new Request("http://vault.local/api/files/content?path=/arch/adr-01.md")
    );
    expect(await dlRes.text()).toBe("Version 1 canonical specification");
  });
});
