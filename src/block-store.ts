import { existsSync, mkdirSync, readFileSync, unlinkSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { isValidSha256Hex, sha256Hex } from "./chunker";

export class VaultError extends Error {
  public readonly statusCode: number;

  constructor(message: string, statusCode: number) {
    super(message);
    this.name = "VaultError";
    this.statusCode = statusCode;
  }
}

/**
 * Content-Addressable Block Store (CAS) organizing immutable SHA-256 verified blobs
 * in a two-level fanout directory `<storageDir>/blocks/<first2>/<sha256>`.
 */
export class ContentAddressableBlockStore {
  private readonly blocksRoot: string;

  constructor(storageDir: string) {
    this.blocksRoot = join(storageDir, "blocks");
    mkdirSync(this.blocksRoot, { recursive: true });
  }

  private blockPath(hash: string): string {
    const shard = hash.slice(0, 2);
    return join(this.blocksRoot, shard, hash);
  }

  public hasBlock(hash: string): boolean {
    if (!isValidSha256Hex(hash)) return false;
    return existsSync(this.blockPath(hash));
  }

  public findMissing(hashes: ReadonlyArray<string>): string[] {
    const missing: string[] = [];
    const seen = new Set<string>();
    for (const h of hashes) {
      if (!isValidSha256Hex(h)) {
        throw new VaultError(`Invalid SHA-256 block hash: ${h}`, 400);
      }
      if (seen.has(h)) continue;
      seen.add(h);
      if (!this.hasBlock(h)) {
        missing.push(h);
      }
    }
    return missing;
  }

  /**
   * Verifies `SHA-256(bytes) === expectedHash` and persists block idempotently.
   * Returns `{ storedNew: boolean, size: number }`.
   */
  public putBlock(expectedHash: string, bytes: Uint8Array): { storedNew: boolean; size: number } {
    const normalized = expectedHash.toLowerCase();
    if (!isValidSha256Hex(normalized)) {
      throw new VaultError("Invalid SHA-256 hash format", 400);
    }

    const actualHash = sha256Hex(bytes);
    if (actualHash !== normalized) {
      throw new VaultError(
        `Block integrity mismatch: expected ${normalized}, computed ${actualHash}`,
        400
      );
    }

    const targetPath = this.blockPath(normalized);
    if (existsSync(targetPath)) {
      return { storedNew: false, size: bytes.byteLength };
    }

    const shardDir = join(this.blocksRoot, normalized.slice(0, 2));
    mkdirSync(shardDir, { recursive: true });
    writeFileSync(targetPath, bytes);
    return { storedNew: true, size: bytes.byteLength };
  }

  public getBlock(hash: string): Uint8Array | null {
    if (!isValidSha256Hex(hash)) return null;
    const targetPath = this.blockPath(hash);
    if (!existsSync(targetPath)) return null;
    return new Uint8Array(readFileSync(targetPath));
  }

  public removeBlockFile(hash: string): boolean {
    if (!isValidSha256Hex(hash)) return false;
    const targetPath = this.blockPath(hash);
    if (!existsSync(targetPath)) return false;
    unlinkSync(targetPath);
    return true;
  }
}
