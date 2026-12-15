import { createHash } from "node:crypto";

const SHA256_HEX_REGEX = /^[0-9a-f]{64}$/;

export function sha256Hex(data: Uint8Array): string {
  return createHash("sha256").update(data).digest("hex");
}

export function isValidSha256Hex(hash: string): boolean {
  return SHA256_HEX_REGEX.test(hash);
}

export interface DataChunk {
  seq: number;
  hash: string;
  size: number;
  bytes: Uint8Array;
}

/**
 * Splits a byte buffer into deterministic fixed-size blocks (`chunkSizeBytes`)
 * and computes each block's SHA-256 content address plus the overall file SHA-256.
 */
export function splitIntoBlocks(
  payload: Uint8Array,
  chunkSizeBytes: number
): { fileHash: string; chunks: DataChunk[] } {
  const step = Math.max(256, Math.floor(chunkSizeBytes));
  const fileHash = sha256Hex(payload);
  const chunks: DataChunk[] = [];

  if (payload.byteLength === 0) {
    return { fileHash, chunks };
  }

  let seq = 0;
  for (let offset = 0; offset < payload.byteLength; offset += step) {
    const slice = payload.subarray(offset, Math.min(payload.byteLength, offset + step));
    chunks.push({
      seq: seq++,
      hash: sha256Hex(slice),
      size: slice.byteLength,
      bytes: slice,
    });
  }

  return { fileHash, chunks };
}

/**
 * Normalizes and validates a logical workspace file path (e.g., `/docs/arch.md`),
 * strictly rejecting directory traversal (`..`), null bytes, backslashes, and root-only paths.
 */
export function normalizeVaultPath(
  rawPath: string
): { ok: true; path: string } | { ok: false; error: string } {
  const trimmed = rawPath.trim();
  if (!trimmed) {
    return { ok: false, error: "File path must not be empty" };
  }
  if (trimmed.includes("\0") || trimmed.includes("\\")) {
    return { ok: false, error: "File path contains forbidden control or backslash characters" };
  }

  const withLeadingSlash = trimmed.startsWith("/") ? trimmed : `/${trimmed}`;
  const collapsed = withLeadingSlash.replace(/\/+$/g, "").replace(/\/+/g, "/");

  if (!collapsed || collapsed === "/") {
    return { ok: false, error: "File path must point to a file name, not root '/'" };
  }

  const segments = collapsed.slice(1).split("/");
  for (const seg of segments) {
    if (!seg || seg === "." || seg === "..") {
      return { ok: false, error: `Invalid path segment '${seg}' (path traversal forbidden)` };
    }
    if (seg.length > 255) {
      return { ok: false, error: "Path segment exceeds 255 characters" };
    }
  }

  return { ok: true, path: collapsed };
}

export function buildConflictBranchPath(cleanPath: string, baseVersion: number, nowMs: number): string {
  const lastSlash = cleanPath.lastIndexOf("/");
  const dir = cleanPath.slice(0, lastSlash);
  const filename = cleanPath.slice(lastSlash + 1);
  const dotIdx = filename.lastIndexOf(".");

  const tag = `conflicted-v${baseVersion}-${nowMs}`;
  if (dotIdx > 0) {
    const stem = filename.slice(0, dotIdx);
    const ext = filename.slice(dotIdx);
    return `${dir}/${stem}.${tag}${ext}`;
  }
  return `${dir}/${filename}.${tag}`;
}
