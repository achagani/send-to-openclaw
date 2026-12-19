import { build } from "esbuild";
import { cp, mkdir, readFile, rm, writeFile } from "node:fs/promises";
import { existsSync } from "node:fs";

const pkg = JSON.parse(await readFile("package.json", "utf8"));

const OUT = "dist";

const targets = [
  { name: "chrome", target: ["chrome116"] },
  { name: "firefox", target: ["firefox128"] },
];

for (const t of targets) {
  const dir = `${OUT}/${t.name}`;
  await rm(dir, { recursive: true, force: true });
  await mkdir(dir, { recursive: true });

  await build({
    entryPoints: ["src/background.js"],
    outfile: `${dir}/background.js`,
    bundle: true,
    format: "iife",
    platform: "browser",
    target: t.target,
    legalComments: "none",
    logLevel: "warning",
  });

  await build({
    entryPoints: ["src/sidepanel.js"],
    outfile: `${dir}/sidepanel.js`,
    bundle: true,
    format: "iife",
    platform: "browser",
    target: t.target,
    legalComments: "none",
    logLevel: "warning",
  });

  for (const f of ["popup.html", "popup.css", "popup.js", "sidepanel.html", "sidepanel.css", "options.html", "options.js"]) {
    await cp(`src/${f}`, `${dir}/${f}`);
  }

  const manifest = JSON.parse(await readFile(`src/manifest.${t.name}.json`, "utf8"));
  // single source of truth for the version: package.json
  manifest.version = pkg.version;
  await writeFile(`${dir}/manifest.json`, JSON.stringify(manifest, null, 2) + "\n");
  // Build stamp read by the extension background; a newer version reloads itself.
  await writeFile(
    `${dir}/build-info.json`,
    JSON.stringify({ version: pkg.version, buildId: Date.now().toString(36), builtAt: new Date().toISOString() }, null, 2) + "\n",
  );

  await mkdir(`${dir}/icons`, { recursive: true });
  for (const f of ["icon16.png", "icon32.png", "icon48.png", "icon128.png", "mark-bg.png", "mark-subject.png"]) {
    await cp(`src/icons/${f}`, `${dir}/icons/${f}`);
  }

  console.log(`built ${dir}`);
}
