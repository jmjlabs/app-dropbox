export function renderVaultUi(): string {
  return `<!DOCTYPE html>
<html lang="en">
<head>
  <meta charset="UTF-8" />
  <meta name="viewport" content="width=device-width, initial-scale=1.0" />
  <title>app-dropbox | @jmjlabs CAS Block Vault &amp; Delta Sync</title>
  <style>
    :root {
      --paper: #FAF9F6;
      --charcoal: #111312;
      --muted: #4A4F4D;
      --border: #DCDAD3;
      --emerald: #1B634B;
      --mono: ui-monospace, "SFMono-Regular", Menlo, Consolas, monospace;
      --sans: "Inter", -apple-system, BlinkMacSystemFont, "Segoe UI", sans-serif;
    }
    * { box-sizing: border-box; margin: 0; padding: 0; }
    body { background: var(--paper); color: var(--charcoal); font-family: var(--sans); padding: 2rem 1.25rem; max-width: 960px; margin: 0 auto; }
    header { display: flex; justify-content: space-between; align-items: center; padding-bottom: 1rem; border-bottom: 2px solid var(--charcoal); margin-bottom: 1.25rem; }
    .brand { display: flex; align-items: center; gap: 0.6rem; font-family: var(--mono); }
    .badge { background: var(--charcoal); color: var(--paper); font-size: 0.75rem; padding: 0.2rem 0.5rem; }
    .metrics { display: grid; grid-template-columns: repeat(4, 1fr); gap: 0.75rem; margin-bottom: 1.25rem; font-family: var(--mono); }
    @media (max-width: 680px) { .metrics { grid-template-columns: 1fr 1fr; } }
    .metric { border: 1px solid var(--border); background: #FFFFFF; padding: 0.65rem 0.85rem; }
    .metric span { font-size: 0.7rem; color: var(--muted); display: block; }
    .metric strong { font-size: 1.1rem; }
    .card { border: 1px solid var(--charcoal); background: #FFFFFF; padding: 1.15rem; margin-bottom: 1.25rem; }
    input, button { font-family: var(--mono); font-size: 0.82rem; border: 1px solid var(--charcoal); padding: 0.48rem 0.65rem; background: var(--paper); color: var(--charcoal); }
    button { background: var(--emerald); color: var(--paper); border-color: var(--emerald); cursor: pointer; font-weight: 600; }
    button:hover { background: var(--charcoal); border-color: var(--charcoal); }
    .btn-sm { background: transparent; color: var(--charcoal); border-color: var(--border); padding: 0.22rem 0.5rem; font-size: 0.74rem; }
    table { width: 100%; border-collapse: collapse; font-family: var(--mono); font-size: 0.79rem; }
    th, td { text-align: left; padding: 0.55rem 0.45rem; border-bottom: 1px solid var(--border); }
    a { color: var(--emerald); text-decoration: none; font-weight: 600; }
  </style>
</head>
<body>
  <header>
    <div class="brand">
      <span class="badge">jmjlabs</span>
      <h1>app-dropbox</h1>
    </div>
    <span style="font-family:var(--mono);font-size:0.76rem;color:var(--muted)">SHA-256 CAS &amp; Delta Cursor</span>
  </header>

  <section class="metrics">
    <div class="metric"><span>ACTIVE FILES</span><strong id="m-files">0</strong></div>
    <div class="metric"><span>LOGICAL BYTES</span><strong id="m-logical">0 B</strong></div>
    <div class="metric"><span>UNIQUE BLOCKS</span><strong id="m-blocks">0 (0 B)</strong></div>
    <div class="metric"><span>DEDUP RATIO</span><strong id="m-ratio">1.00x</strong></div>
  </section>

  <section class="card">
    <form id="upload-form" style="display:grid;grid-template-columns:1.4fr 1.4fr auto;gap:0.6rem;align-items:center">
      <input id="vault-path" type="text" placeholder="/docs/architecture.md" required />
      <input id="file-picker" type="file" required />
      <button type="submit">Sync Upload</button>
    </form>
  </section>

  <section class="card">
    <h2 style="font-family:var(--mono);font-size:0.84rem;margin-bottom:0.75rem">WORKSPACE INDEX</h2>
    <table>
      <thead><tr><th>Path</th><th>Ver</th><th>Size</th><th>SHA-256</th><th>Actions</th></tr></thead>
      <tbody id="files-body"></tbody>
    </table>
  </section>

  <script>
    const form = document.getElementById("upload-form");
    const picker = document.getElementById("file-picker");
    const pathInput = document.getElementById("vault-path");
    const tbody = document.getElementById("files-body");

    picker.addEventListener("change", () => {
      if (picker.files[0] && !pathInput.value) {
        pathInput.value = "/" + picker.files[0].name;
      }
    });

    async function refresh() {
      const [filesRes, statsRes] = await Promise.all([
        fetch("/api/files"),
        fetch("/api/telemetry"),
      ]);
      const filesData = await filesRes.json();
      const stats = await statsRes.json();

      document.getElementById("m-files").textContent = stats.activeFiles;
      document.getElementById("m-logical").textContent = stats.logicalBytes + " B";
      document.getElementById("m-blocks").textContent = stats.uniqueBlocks + " (" + stats.physicalBytes + " B)";
      document.getElementById("m-ratio").textContent = stats.deduplicationRatio + "x";

      tbody.innerHTML = filesData.items.map((f) => \`<tr>
        <td><a href="/api/files/content?path=\${encodeURIComponent(f.path)}" target="_blank">\${f.path}</a></td>
        <td>v\${f.version}</td>
        <td>\${f.size} B</td>
        <td>\${f.fileHash.slice(0, 12)}&hellip;</td>
        <td><button class="btn-sm" data-del="\${f.path}">Delete</button></td>
      </tr>\`).join("");
    }

    tbody.addEventListener("click", async (e) => {
      const btn = e.target.closest("button[data-del]");
      if (!btn) return;
      await fetch("/api/files?path=" + encodeURIComponent(btn.dataset.del), { method: "DELETE" });
      await refresh();
    });

    form.addEventListener("submit", async (e) => {
      e.preventDefault();
      const file = picker.files[0];
      if (!file) return;
      const buf = await file.arrayBuffer();
      await fetch("/api/files?path=" + encodeURIComponent(pathInput.value), {
        method: "PUT",
        headers: { "Content-Type": "application/octet-stream" },
        body: buf,
      });
      form.reset();
      await refresh();
    });

    refresh();
  </script>
</body>
</html>`;
}
