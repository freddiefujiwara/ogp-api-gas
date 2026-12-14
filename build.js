const fs = require("fs");
const path = require("path");

const HTML_METADATA_IMPORT = /^import[ \t]+\{[^}]*\}[ \t]+from[ \t]+'\.\/htmlMetadata\.js';[ \t]*$/m;
const stripExports = (source) => source
  .replace(/^export[ \t]*\{[^}]*\}(?:[ \t]+from[ \t]+'\.\/htmlMetadata\.js')?;?[ \t]*$/gm, "")
  .replace(/^export[ \t]+/gm, "");

const build = ({
  rootDir = process.cwd(),
  fsModule = fs,
  pathModule = path,
} = {}) => {
  const srcDir = pathModule.join(rootDir, "src");
  const srcPath = pathModule.join(srcDir, "Code.js");
  const appsscriptPath = pathModule.join(rootDir, "appsscript.json");
  const distDir = pathModule.join(rootDir, "dist");
  const distPath = pathModule.join(distDir, "Code.gs");
  const distManifestPath = pathModule.join(distDir, "appsscript.json");

  fsModule.mkdirSync(distDir, { recursive: true });
  const source = fsModule.readFileSync(srcPath, "utf8");
  // Inline the parser before the entry file for the classic GAS runtime.
  const metadata = fsModule.readFileSync(pathModule.join(srcDir, "htmlMetadata.js"), "utf8");
  const compiled = [metadata, source.replace(HTML_METADATA_IMPORT, "")].map(stripExports).join("\n");
  fsModule.writeFileSync(distPath, compiled);
  fsModule.copyFileSync(appsscriptPath, distManifestPath);
};

const runIfMain = ({ main = require.main, current = module, buildFn = build } = {}) => {
  if (main === current) {
    buildFn();
    return true;
  }
  return false;
};

runIfMain();

module.exports = { build, runIfMain };
