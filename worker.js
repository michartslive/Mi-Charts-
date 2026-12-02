// Mi-Charts Worker: static assets + data proxies + background price alerts (cron + KV + ntfy.sh)
const J = (o, s) => new Response(JSON.stringify(o), { status: s || 200, headers: { "Content-Type": "application/json", "Cache-Control": "no-store" } });

async function prices(list) {
  const out = {};
  const bn = [...new Set(list.filter(a => a.k === "bn").map(a => a.s))];
  if (bn.length) {
    for (const host of ["https://data-api.binance.vision", "https://api.binance.com"]) {
      try {
        const r = await fetch(host + "/api/v3/ticker/price?symbols=" + encodeURIComponent(JSON.stringify(bn)));
        if (!r.ok) continue;
        (await r.json()).forEach(x => { out["bn:" + x.symbol] = +x.price; });
        break;
      } catch (e) {}
    }
  }
  const yf = [...new Set(list.filter(a => a.k === "yf").map(a => a.s))].slice(0, 35);
  await Promise.all(yf.map(async s => {
    try {
      const r = await fetch("https://query1.finance.yahoo.com/v8/finance/chart/" + encodeURIComponent(s) + "?interval=1m&range=1d", { headers: { "User-Agent": "Mozilla/5.0" } });
      const j = await r.json();
      const p = j && j.chart && j.chart.result && j.chart.result[0] && j.chart.result[0].meta && j.chart.result[0].meta.regularMarketPrice;
      if (p) out["yf:" + s] = +p;
    } catch (e) {}
  }));
  return out;
}

async function runAlerts(env) {
  if (!env.ALERTS) return;
  const all = JSON.parse((await env.ALERTS.get("all")) || "{}");
  const topics = Object.keys(all);
  if (!topics.length) return;
  const flat = [];
  topics.forEach(t => (all[t].alerts || []).forEach(a => flat.push(a)));
  if (!flat.length) return;
  const px = await prices(flat);
  let changed = false;
  for (const t of topics) {
    const keep = [];
    for (const a of all[t].alerts || []) {
      const p = px[a.k + ":" + a.s];
      if (p == null) { keep.push(a); continue; }
      const v = p * (a.mul || 1);
      const hit = a.dir === "up" ? v >= a.price : v <= a.price;
      if (!hit) { keep.push(a); continue; }
      changed = true;
      try {
        await fetch("https://ntfy.sh/" + t, { method: "POST", body: (a.lb || a.s) + " reached " + a.price + " (now " + v.toPrecision(7).replace(/\.?0+$/, "") + ")", headers: { Title: "Mi-Charts alert", Tags: "bell", Priority: "high" } });
      } catch (e) { keep.push(a); changed = changed; }
    }
    if (keep.length) all[t].alerts = keep; else delete all[t];
  }
  if (changed) await env.ALERTS.put("all", JSON.stringify(all));
}

export default {
  async fetch(req, env) {
    const u = new URL(req.url);
    if (u.pathname.startsWith("/td/")) {
      if (!env.TD_KEY) return J({ status: "error", code: 400, message: "TD_KEY secret is missing" });
      const target = "https://api.twelvedata.com/" + u.pathname.slice(4) + u.search + (u.search ? "&" : "?") + "apikey=" + env.TD_KEY;
      const r = await fetch(target, { cf: { cacheTtl: 20, cacheEverything: true } });
      return new Response(r.body, { status: r.status, headers: { "Content-Type": "application/json" } });
    }
    if (u.pathname.startsWith("/yf/")) {
      const r = await fetch("https://query1.finance.yahoo.com/" + u.pathname.slice(4) + u.search, { headers: { "User-Agent": "Mozilla/5.0" }, cf: { cacheTtl: 60, cacheEverything: true } });
      return new Response(r.body, { status: r.status, headers: { "Content-Type": "application/json" } });
    }
    if (u.pathname === "/al/ping") return J({ ok: true, kv: !!env.ALERTS });
    if (u.pathname === "/al/sync" && req.method === "POST") {
      if (!env.ALERTS) return J({ ok: false, error: "kv-missing" }, 503);
      let b; try { b = await req.json(); } catch (e) { return J({ ok: false }, 400); }
      const t = String(b.topic || "");
      if (!/^[a-z0-9-]{12,48}$/.test(t)) return J({ ok: false, error: "topic" }, 400);
      const list = (Array.isArray(b.alerts) ? b.alerts : []).slice(0, 30).filter(a => a && (a.k === "bn" || a.k === "yf") && /^[A-Za-z0-9=.\-^]{1,20}$/.test(a.s || "") && isFinite(a.price) && (a.dir === "up" || a.dir === "down"))
        .map(a => ({ id: String(a.id).slice(0, 24), k: a.k, s: a.s, mul: +a.mul || 1, price: +a.price, dir: a.dir, lb: String(a.lb || a.s).slice(0, 40) }));
      const all = JSON.parse((await env.ALERTS.get("all")) || "{}");
      if (list.length) all[t] = { alerts: list, ts: Date.now() }; else delete all[t];
      await env.ALERTS.put("all", JSON.stringify(all));
      return J({ ok: true, n: list.length });
    }
    return env.ASSETS.fetch(req);
  },
  async scheduled(ev, env, ctx) { ctx.waitUntil(runAlerts(env)); }
};
