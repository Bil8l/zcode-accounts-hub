// Loaded with `node --import <this file>` when running the bundled ZCode CLI
// (zcode.cjs inside the desktop app, see hub/paths.mjs) outside the desktop
// app. Why: the bundle does `import("@napi-rs/keyring")`, which the desktop
// resolves from its own app.asar; standalone, no node_modules next to
// zcode.cjs holds it, so `zcode login` fails with "System credential storage
// is unavailable". Fix: resolve that one specifier to the copy
// zcode-acp-server already ships.
import { register } from "node:module";
import { KEYRING_INDEX_URL } from "./hub/paths.mjs";

const KEYRING_DIR = KEYRING_INDEX_URL.replace(/index\.js$/, "");

const hooks = `
export async function resolve(specifier, context, next) {
  if (specifier === "@napi-rs/keyring") {
    return next(${JSON.stringify(KEYRING_DIR + "index.js")}, context);
  }
  return next(specifier, context);
}
`;

register("data:text/javascript," + encodeURIComponent(hooks), import.meta.url);
