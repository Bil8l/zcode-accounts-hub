const D = "file:///C:/Users/Workstation/AppData/Roaming/npm/node_modules/zcode-acp-server/dist/";
const { readZcodeAccountAuth } = await import(D + "quota/startplan.js");
const auth = readZcodeAccountAuth();
if (!auth) { console.log("no auth"); process.exit(0); }
const r = await fetch("https://zcode.z.ai/api/v1/zcode-plan/billing/balance", {
  headers: { Accept: "application/json", Authorization: auth.jwt.startsWith("Bearer ") ? auth.jwt : `Bearer ${auth.jwt}`, "X-Device-Mid": auth.deviceMid },
});
const j = await r.json();
const plans = (j.data?.plans ?? []).map((p) => ({ plan_id: p.plan_id, name: p.name, status: p.status, expires: p.expires_at }));
const balances = (j.data?.balances ?? []).map((b) => ({ plan: b.plan_id, name: b.show_name, used: b.used_units, total: b.total_units, caps: b.capabilities }));
console.log(JSON.stringify({ http: r.status, code: j.code, msg: j.msg ?? j.message, plans, balances }, null, 1));
