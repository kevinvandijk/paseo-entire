// Fails when app-side code uses browser-only APIs or HTML. Plugin UI must run on iOS and Android
// too, so only client/web.ts may touch DOM globals (gated on Platform.OS === "web").
import { readFileSync, readdirSync, statSync } from "node:fs";
import path from "node:path";

const PATTERN = /document\.|window\.|localStorage|navigator\.|<[a-z]+[ >]|className=|onClick=/;
const ALLOWED = new Set([path.join("client", "web.ts")]);

function sourceFiles(entry) {
  if (statSync(entry).isDirectory()) {
    return readdirSync(entry).flatMap((name) => sourceFiles(path.join(entry, name)));
  }
  return /\.(ts|tsx)$/.test(entry) ? [entry] : [];
}

const hits = [];
for (const file of [...sourceFiles("client"), "index.client.tsx"]) {
  if (ALLOWED.has(file)) continue;
  readFileSync(file, "utf8")
    .split("\n")
    .forEach((line, index) => {
      if (PATTERN.test(line)) hits.push(`${file}:${index + 1}: ${line.trim()}`);
    });
}

if (hits.length > 0) {
  console.error("Browser-only code outside client/web.ts:\n" + hits.join("\n"));
  process.exit(1);
}
console.log("Client code uses React Native primitives only.");
