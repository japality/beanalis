import esbuild from "esbuild";
import { readFileSync, copyFileSync, mkdirSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const here = dirname(fileURLToPath(import.meta.url));
const root = join(here, "../..");

const pkg = JSON.parse(readFileSync(join(here, "package.json"), "utf8"));

await esbuild.build({
  entryPoints: [join(here, "src/index.ts")],
  bundle: true,
  outfile: join(here, "dist/beanalis.cjs"),
  format: "cjs",
  platform: "node",
  target: "node20",
  sourcemap: true,
  logLevel: "info",
  define: {
    "process.env.BEANALIS_BUNDLED": '"1"',
    "process.env.BEANALIS_CLI_VERSION": JSON.stringify(pkg.version),
  },
});

mkdirSync(join(here, "dist"), { recursive: true });
copyFileSync(join(root, "config/routing.config.yaml"), join(here, "dist/routing.config.yaml"));

console.log("CLI bundled → dist/beanalis.cjs");
