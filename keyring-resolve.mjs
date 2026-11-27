// Loaded with `node --import <this file>` when running the bundled ZCode CLI
// (C:\Program Files\ZCode\resources\glm\zcode.cjs) outside the desktop app.
// Why: the bundle does `import("@napi-rs/keyring")`, which the desktop resolves
// from its own app.asar; standalone, no node_modules next to zcode.cjs holds it,
// so `zcode login` fails with "System credential storage is unavailable".
// Fix: resolve that one specifier to the copy zcode-acp-server already ships.
import { register } from "node:module";

const KEYRING_DIR =
  "file:///C:/Users/Workstation/AppData/Roaming/npm/node_modules/zcode-acp-server/node_modules/@napi-rs/keyring/";

const hooks = `
export async function resolve(specifier, context, next) {
  if (specifier === "@napi-rs/keyring") {
    return next(${JSON.stringify(KEYRING_DIR + "index.js")}, context);
  }
  return next(specifier, context);
}
`;

register("data:text/javascript," + encodeURIComponent(hooks), import.meta.url);
