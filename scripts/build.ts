import { cp, mkdir, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";

const DIST_DIR = join(process.cwd(), "dist");
const SERVER_OUT = join(DIST_DIR, "server");
const SITE_OUT = join(DIST_DIR, "site");
const PUBLIC_DIR = join(process.cwd(), "public");

async function build(): Promise<void> {
  await rm(DIST_DIR, { recursive: true, force: true });
  await mkdir(SERVER_OUT, { recursive: true });
  await mkdir(SITE_OUT, { recursive: true });

  const serverBuild = await Bun.build({
    entrypoints: ["src/index.ts"],
    outdir: SERVER_OUT,
    target: "bun",
    sourcemap: "external",
  });

  if (!serverBuild.success) {
    console.error("Server build failed:");
    for (const log of serverBuild.logs) console.error(log);
    process.exit(1);
  }

  const clientBuild = await Bun.build({
    entrypoints: ["src/client.ts"],
    outdir: SITE_OUT,
    target: "browser",
    minify: true,
    sourcemap: "external",
  });

  if (!clientBuild.success) {
    console.error("Static Pages client build failed:");
    for (const log of clientBuild.logs) console.error(log);
    process.exit(1);
  }

  await cp(PUBLIC_DIR, SITE_OUT, { recursive: true });
  await writeFile(join(SITE_OUT, ".nojekyll"), "");
  console.log("Built server (./dist/server) and GitHub Pages site (./dist/site)");
}

await build();
