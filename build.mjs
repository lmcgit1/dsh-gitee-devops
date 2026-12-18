import { build } from "esbuild";
import { writeFileSync } from "node:fs";

const client = await build({
  entryPoints: ["src/client/index.tsx"],
  bundle: true,
  format: "cjs",
  platform: "browser",
  target: "es2022",
  jsx: "automatic",
  minify: true,
  legalComments: "none",
  write: false,
  external: ["react", "react/jsx-runtime", "react-dom"],
  logLevel: "info",
});
const clientCode = client.outputFiles[0].text;
const wrapper = `window.__ModuleLoader__.load({\n  id: "dsh-gitee-devops",\n  factory: (require) => {\n    var module = { exports: {} };\n    var exports = module.exports;\n${clientCode}\n    return module.exports;\n  },\n});\n`;
writeFileSync("lib/client.js", wrapper);
console.log("lib/client.js", Buffer.byteLength(wrapper), "bytes");

const host = await build({
  entryPoints: ["src/host/index.ts"],
  bundle: true,
  format: "esm",
  platform: "node",
  target: "node22",
  outfile: "lib/index.js",
  legalComments: "none",
  logLevel: "info",
});
if (host.errors.length > 0) process.exit(1);
console.log("build ok");
