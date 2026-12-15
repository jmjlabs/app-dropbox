interface ClientFileEntry {
  path: string;
  version: number;
  size: number;
  fileHash: string;
  updatedAt: number;
  deleted: boolean;
}

interface ClientRevision {
  path: string;
  version: number;
  size: number;
  fileHash: string;
  createdAt: number;
  deleted: boolean;
  blockHashes: string[];
}

interface ClientTelemetry {
  activeFiles: number;
  logicalBytes: number;
  uniqueBlocks: number;
  physicalBytes: number;
  deduplicationRatio: number;
}

const CHUNK_SIZE = 64 * 1024;
const DB_NAME = "jmjlabs_app_dropbox_cas";

async function sha256Hex(bytes: Uint8Array): Promise<string> {
  const digest = await crypto.subtle.digest("SHA-256", bytes);
  return Array.from(new Uint8Array(digest))
    .map((b) => b.toString(16).padStart(2, "0"))
    .join("");
}

/**
 * Browser-native IndexedDB Content-Addressable Block Vault for GitHub Pages static mode.
 * Deduplicates 64 KiB SHA-256 blocks across files and point-in-time revisions identically to the Bun backend.
 */
class BrowserIndexedDbCasVault {
  private dbPromise: Promise<IDBDatabase>;

  constructor() {
    this.dbPromise = new Promise((resolve, reject) => {
      const req = indexedDB.open(DB_NAME, 1);
      req.onupgradeneeded = () => {
        const db = req.result;
        if (!db.objectStoreNames.contains("blocks")) {
          db.createObjectStore("blocks");
        }
        if (!db.objectStoreNames.contains("revisions")) {
          db.createObjectStore("revisions", { keyPath: "id" });
        }
      };
      req.onsuccess = () => resolve(req.result);
      req.onerror = () => reject(req.error);
    });
  }

  private async putBlock(hash: string, bytes: Uint8Array): Promise<void> {
    const db = await this.dbPromise;
    await new Promise<void>((resolve, reject) => {
      const tx = db.transaction("blocks", "readwrite");
      tx.objectStore("blocks").put(bytes, hash);
      tx.oncomplete = () => resolve();
      tx.onerror = () => reject(tx.error);
    });
  }

  private async getBlock(hash: string): Promise<Uint8Array> {
    const db = await this.dbPromise;
    return new Promise((resolve, reject) => {
      const tx = db.transaction("blocks", "readonly");
      const req = tx.objectStore("blocks").get(hash);
      req.onsuccess = () => resolve(new Uint8Array(req.result as ArrayBuffer));
      req.onerror = () => reject(req.error);
    });
  }

  private async getAllRevisions(): Promise<ClientRevision[]> {
    const db = await this.dbPromise;
    return new Promise((resolve, reject) => {
      const tx = db.transaction("revisions", "readonly");
      const req = tx.objectStore("revisions").getAll();
      req.onsuccess = () => resolve((req.result as ClientRevision[]) ?? []);
      req.onerror = () => reject(req.error);
    });
  }

  public async uploadFile(rawPath: string, bytes: Uint8Array): Promise<ClientFileEntry> {
    const cleanPath = ("/" + rawPath.trim().replace(/^\/+/, "")).replace(/\/+/g, "/");
    if (cleanPath === "/" || cleanPath.includes("..")) {
      throw new Error("Invalid logical path");
    }

    const fileHash = await sha256Hex(bytes);
    const blockHashes: string[] = [];
    for (let offset = 0; offset < bytes.byteLength; offset += CHUNK_SIZE) {
      const slice = bytes.subarray(offset, Math.min(bytes.byteLength, offset + CHUNK_SIZE));
      const h = await sha256Hex(slice);
      await this.putBlock(h, new Uint8Array(slice));
      blockHashes.push(h);
    }

    const allRevs = await this.getAllRevisions();
    const fileRevs = allRevs
      .filter((r) => r.path === cleanPath)
      .sort((a, b) => b.version - a.version);
    const head = fileRevs[0];

    if (head && !head.deleted && head.fileHash === fileHash) {
      return {
        path: head.path,
        version: head.version,
        size: head.size,
        fileHash: head.fileHash,
        updatedAt: head.createdAt,
        deleted: false,
      };
    }

    const nextVer = (head?.version ?? 0) + 1;
    const now = Date.now();
    const revRecord = {
      id: `${cleanPath}@${nextVer}`,
      path: cleanPath,
      version: nextVer,
      size: bytes.byteLength,
      fileHash,
      createdAt: now,
      deleted: false,
      blockHashes,
    };

    const db = await this.dbPromise;
    await new Promise<void>((resolve, reject) => {
      const tx = db.transaction("revisions", "readwrite");
      tx.objectStore("revisions").put(revRecord);
      tx.oncomplete = () => resolve();
      tx.onerror = () => reject(tx.error);
    });

    return {
      path: cleanPath,
      version: nextVer,
      size: bytes.byteLength,
      fileHash,
      updatedAt: now,
      deleted: false,
    };
  }

  public async listFiles(): Promise<ClientFileEntry[]> {
    const allRevs = await this.getAllRevisions();
    const latestByPath = new Map<string, ClientRevision>();
    for (const r of allRevs) {
      const prev = latestByPath.get(r.path);
      if (!prev || r.version > prev.version) {
        latestByPath.set(r.path, r);
      }
    }
    return Array.from(latestByPath.values())
      .filter((r) => !r.deleted)
      .sort((a, b) => a.path.localeCompare(b.path))
      .map((r) => ({
        path: r.path,
        version: r.version,
        size: r.size,
        fileHash: r.fileHash,
        updatedAt: r.createdAt,
        deleted: false,
      }));
  }

  public async listRevisions(path: string): Promise<ClientRevision[]> {
    const all = await this.getAllRevisions();
    return all
      .filter((r) => r.path === path && !r.deleted)
      .sort((a, b) => b.version - a.version);
  }

  public async restore(path: string, version: number): Promise<void> {
    const revs = await this.listRevisions(path);
    const target = revs.find((r) => r.version === version);
    if (!target) throw new Error("Revision not found");

    const allRevs = (await this.getAllRevisions()).filter((r) => r.path === path);
    const maxVer = Math.max(0, ...allRevs.map((r) => r.version));
    const nextVer = maxVer + 1;
    const db = await this.dbPromise;

    await new Promise<void>((resolve, reject) => {
      const tx = db.transaction("revisions", "readwrite");
      tx.objectStore("revisions").put({
        ...target,
        id: `${path}@${nextVer}`,
        version: nextVer,
        createdAt: Date.now(),
      });
      tx.oncomplete = () => resolve();
      tx.onerror = () => reject(tx.error);
    });
  }

  public async deleteFile(path: string): Promise<void> {
    const all = (await this.getAllRevisions()).filter((r) => r.path === path);
    const maxVer = Math.max(0, ...all.map((r) => r.version));
    if (maxVer === 0) return;

    const db = await this.dbPromise;
    await new Promise<void>((resolve, reject) => {
      const tx = db.transaction("revisions", "readwrite");
      tx.objectStore("revisions").put({
        id: `${path}@${maxVer + 1}`,
        path,
        version: maxVer + 1,
        size: 0,
        fileHash: "",
        createdAt: Date.now(),
        deleted: true,
        blockHashes: [],
      });
      tx.oncomplete = () => resolve();
      tx.onerror = () => reject(tx.error);
    });
  }

  public async downloadBytes(path: string, version?: number): Promise<Uint8Array> {
    const revs = await this.listRevisions(path);
    const rev = version ? revs.find((r) => r.version === version) : revs[0];
    if (!rev) throw new Error("File not found");

    const chunks: Uint8Array[] = [];
    let total = 0;
    for (const h of rev.blockHashes) {
      const b = await this.getBlock(h);
      chunks.push(b);
      total += b.byteLength;
    }
    const out = new Uint8Array(total);
    let offset = 0;
    for (const c of chunks) {
      out.set(c, offset);
      offset += c.byteLength;
    }
    return out;
  }

  public async telemetry(): Promise<ClientTelemetry> {
    const active = await this.listFiles();
    const allRevs = (await this.getAllRevisions()).filter((r) => !r.deleted);
    const logicalBytes = allRevs.reduce((acc, r) => acc + r.size, 0);

    const db = await this.dbPromise;
    const blocks = await new Promise<Uint8Array[]>((resolve, reject) => {
      const tx = db.transaction("blocks", "readonly");
      const req = tx.objectStore("blocks").getAll();
      req.onsuccess = () => resolve((req.result as Uint8Array[]) ?? []);
      req.onerror = () => reject(req.error);
    });

    const physicalBytes = blocks.reduce((acc, b) => acc + b.byteLength, 0);
    const ratio = physicalBytes > 0 ? Number((logicalBytes / physicalBytes).toFixed(2)) : 1.0;

    return {
      activeFiles: active.length,
      logicalBytes,
      uniqueBlocks: blocks.length,
      physicalBytes,
      deduplicationRatio: Math.max(1, ratio),
    };
  }
}

async function detectBackendServer(): Promise<boolean> {
  try {
    const res = await fetch("./health", { cache: "no-store" });
    if (!res.ok) return false;
    return (res.headers.get("content-type") ?? "").includes("application/json");
  } catch {
    return false;
  }
}

async function bootstrap(): Promise<void> {
  const modeEl = document.getElementById("runtime-mode");
  const form = document.getElementById("upload-form") as HTMLFormElement | null;
  const pathInput = document.getElementById("vault-path") as HTMLInputElement | null;
  const picker = document.getElementById("file-picker") as HTMLInputElement | null;
  const msg = document.getElementById("msg");
  const filesBody = document.getElementById("files-body");
  const revCard = document.getElementById("revisions-card");
  const revTitle = document.getElementById("revisions-title");
  const revBody = document.getElementById("revisions-body");

  const hasServer = await detectBackendServer();
  const browserVault = hasServer ? null : new BrowserIndexedDbCasVault();

  if (modeEl) {
    modeEl.textContent = hasServer
      ? "Mode: Bun + SQLite CAS Server"
      : "Mode: Static Pages (IndexedDB CAS)";
  }

  picker?.addEventListener("change", () => {
    const f = picker.files?.[0];
    if (f && pathInput && !pathInput.value) {
      pathInput.value = `/${f.name}`;
    }
  });

  const showRevisions = async (path: string): Promise<void> => {
    if (!revCard || !revTitle || !revBody) return;
    let revs: Array<{ version: number; size: number; fileHash: string; deleted?: boolean }> = [];
    if (hasServer) {
      const res = await fetch(`./api/files/revisions?path=${encodeURIComponent(path)}`);
      const data = (await res.json()) as { revisions: typeof revs };
      revs = data.revisions.filter((r) => !r.deleted);
    } else if (browserVault) {
      revs = await browserVault.listRevisions(path);
    }

    revCard.style.display = "block";
    revTitle.textContent = `REVISIONS FOR ${path}`;
    revBody.innerHTML = revs
      .map(
        (r) => `<tr>
        <td>v${r.version}</td>
        <td>${r.size} B</td>
        <td>${r.fileHash.slice(0, 16)}&hellip;</td>
        <td><button type="button" class="btn-outline" data-restore-path="${path}" data-restore-ver="${r.version}">Restore v${r.version}</button></td>
      </tr>`
      )
      .join("");
  };

  revBody?.addEventListener("click", async (e) => {
    const btn = (e.target as HTMLElement).closest<HTMLButtonElement>("button[data-restore-path]");
    if (!btn || !btn.dataset.restorePath || !btn.dataset.restoreVer) return;
    const p = btn.dataset.restorePath;
    const v = Number(btn.dataset.restoreVer);

    if (hasServer) {
      await fetch("./api/files/restore", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ path: p, version: v }),
      });
    } else if (browserVault) {
      await browserVault.restore(p, v);
    }
    await refresh();
    await showRevisions(p);
  });

  const refresh = async (): Promise<void> => {
    let files: ClientFileEntry[] = [];
    let stats: ClientTelemetry;

    if (hasServer) {
      const [fRes, sRes] = await Promise.all([
        fetch("./api/files"),
        fetch("./api/telemetry"),
      ]);
      files = ((await fRes.json()) as { items: ClientFileEntry[] }).items;
      stats = (await sRes.json()) as ClientTelemetry;
    } else {
      files = await browserVault!.listFiles();
      stats = await browserVault!.telemetry();
    }

    const setEl = (id: string, val: string) => {
      const el = document.getElementById(id);
      if (el) el.textContent = val;
    };
    setEl("m-files", String(stats.activeFiles));
    setEl("m-logical", `${stats.logicalBytes} B`);
    setEl("m-blocks", `${stats.uniqueBlocks} (${stats.physicalBytes} B)`);
    setEl("m-ratio", `${stats.deduplicationRatio.toFixed(2)}x`);

    if (filesBody) {
      filesBody.innerHTML =
        files.length === 0
          ? `<tr><td colspan="5" style="color:var(--muted)">Vault is empty — upload any file above to test SHA-256 block deduplication.</td></tr>`
          : files
              .map(
                (f) => `<tr>
                <td><a href="#" data-dl="${f.path}">${f.path}</a></td>
                <td>v${f.version}</td>
                <td>${f.size} B</td>
                <td>${f.fileHash.slice(0, 12)}&hellip;</td>
                <td style="display:flex;gap:0.4rem">
                  <button type="button" class="btn-outline" data-hist="${f.path}">History</button>
                  <button type="button" class="btn-outline" data-del="${f.path}">Delete</button>
                </td>
              </tr>`
              )
              .join("");
    }
  };

  filesBody?.addEventListener("click", async (e) => {
    const target = e.target as HTMLElement;
    const dl = target.closest<HTMLElement>("[data-dl]");
    if (dl?.dataset.dl) {
      e.preventDefault();
      const p = dl.dataset.dl;
      if (hasServer) {
        window.open(`./api/files/content?path=${encodeURIComponent(p)}`, "_blank");
      } else if (browserVault) {
        const bytes = await browserVault.downloadBytes(p);
        const a = document.createElement("a");
        a.href = URL.createObjectURL(new Blob([bytes]));
        a.download = p.split("/").pop() ?? "download.bin";
        a.click();
      }
      return;
    }

    const hist = target.closest<HTMLButtonElement>("[data-hist]");
    if (hist?.dataset.hist) {
      await showRevisions(hist.dataset.hist);
      return;
    }

    const del = target.closest<HTMLButtonElement>("[data-del]");
    if (del?.dataset.del) {
      if (hasServer) {
        await fetch(`./api/files?path=${encodeURIComponent(del.dataset.del)}`, {
          method: "DELETE",
        });
      } else if (browserVault) {
        await browserVault.deleteFile(del.dataset.del);
      }
      await refresh();
    }
  });

  form?.addEventListener("submit", async (e) => {
    e.preventDefault();
    const file = picker?.files?.[0];
    const targetPath = pathInput?.value ?? "";
    if (!file || !targetPath) return;

    try {
      const buf = new Uint8Array(await file.arrayBuffer());
      let entry: ClientFileEntry;
      if (hasServer) {
        const res = await fetch(`./api/files?path=${encodeURIComponent(targetPath)}`, {
          method: "PUT",
          headers: { "Content-Type": "application/octet-stream" },
          body: buf,
        });
        const data = (await res.json()) as ClientFileEntry & { error?: string };
        if (!res.ok) throw new Error(data.error ?? "Upload failed");
        entry = data;
      } else {
        entry = await browserVault!.uploadFile(targetPath, buf);
      }

      if (msg) {
        msg.classList.remove("notice-error");
        msg.textContent = `Synced ${entry.path} (v${entry.version}, ${entry.size} B, SHA-256 ${entry.fileHash.slice(0, 12)}...)`;
      }
      form.reset();
      await refresh();
    } catch (err) {
      if (msg) {
        msg.classList.add("notice-error");
        msg.textContent = err instanceof Error ? err.message : "Upload failed";
      }
    }
  });

  await refresh();
}

if (typeof window !== "undefined") {
  void bootstrap();
}
