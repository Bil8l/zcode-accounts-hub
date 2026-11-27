// Run with ZCODE_HOME=<tree> (or unset for the main ~/.zcode). Prints identity, models, balance.
const D = "file:///C:/Users/Workstation/AppData/Roaming/npm/node_modules/zcode-acp-server/dist/";
process.env.ZCODE_BIN ??= "C:\\Program Files\\ZCode\\resources\\glm\\zcode.cjs";
const { readCredentialStoreSync } = await import(D + "backend/credential-store.js");
const { builtinProviderEnv } = await import(D + "backend/resolve.js");
const { queryStartPlan } = await import(D + "quota/startplan.js");
const { loadAllModels, modelContextWindow } = await import(D + "config/options.js");

const store = readCredentialStoreSync();
let user = {};
try { user = JSON.parse(store["oauth:zai:user_info"] ?? "{}"); } catch {}
const mask = (s) => (typeof s === "string" && s.includes("@") ? s.replace(/^(.{2}).*(@.*)$/, "$1***$2") : s);
console.log("tree:", process.env.ZCODE_HOME ?? "(main ~/.zcode)");
console.log("user:", { id: user.id ?? user.user_id, name: user.name ?? user.nickname, email: mask(user.email) });
console.log("builtin table:", builtinProviderEnv().ZCODE_BUILTIN_PROVIDER_CONFIG_FILE);
let plan;
try { plan = await queryStartPlan(); } catch (e) { plan = "ERR " + e.message; }
console.log("startplan:", JSON.stringify(plan)?.slice(0, 600));
console.log("models:", loadAllModels().map((m) => `${m.providerId}\\${m.modelId}`).join(", "));
