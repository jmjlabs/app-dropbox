export type ConflictPolicy = "reject" | "branch";

export interface BlockRef {
  seq: number;
  hash: string;
  size: number;
}

export interface FileEntry {
  path: string;
  version: number;
  size: number;
  fileHash: string;
  updatedAt: number;
  deleted: boolean;
}

export interface FileRevision {
  path: string;
  version: number;
  size: number;
  fileHash: string;
  createdAt: number;
  deleted: boolean;
  blocks: BlockRef[];
}

export interface DeltaEvent {
  cursor: number;
  path: string;
  version: number;
  deleted: boolean;
  size: number;
  fileHash: string;
  blockHashes: string[];
  timestamp: number;
}

export interface CommitManifestRequest {
  path: string;
  blockHashes: string[];
  baseVersion?: number;
  conflictPolicy?: ConflictPolicy;
}

export interface StorageTelemetry {
  activeFiles: number;
  logicalBytes: number;
  uniqueBlocks: number;
  physicalBytes: number;
  deduplicationRatio: number;
  latestCursor: number;
}

export interface DropboxConfig {
  storageDir: string;
  dbPath: string;
  chunkSizeBytes: number;
  maxFileBytes: number;
}
