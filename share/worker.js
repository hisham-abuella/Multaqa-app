// Serves a view-only copy (tools/share-copy.py) to the people on a list, and nothing to anyone else.
//
// Cloudflare Access asks for the sign-in before this runs. This is the second lock: every request, for every file,
// must carry Access's signed token for this site and an email address on the list. Anything missing or wrong: 403.
// The pages and scripts are fixed when the worker is deployed. Only the text (KV value "copy") changes afterwards,
// so the key used for updates can't change any code.
//
// Settings: TEAM_DOMAIN (https://NAME.cloudflareaccess.com), POLICY_AUD (the Access application's tag),
// ALLOWED_EMAILS (secret, separated by commas), COPY (KV), ASSETS (static files, with run_worker_first: true),
// RATE (rate limit for each person; without it the site stays closed).

const HEADERS = {
  "Content-Security-Policy": "default-src 'self'; frame-src 'none'; frame-ancestors 'none'; img-src 'self' data:; object-src 'none'; base-uri 'none'; form-action 'none'",
  "Strict-Transport-Security": "max-age=31536000",
  "X-Content-Type-Options": "nosniff",
  "X-Frame-Options": "DENY",
  "Referrer-Policy": "no-referrer",
  "Cross-Origin-Opener-Policy": "same-origin",
  "Cross-Origin-Resource-Policy": "same-origin",
  "Permissions-Policy": "camera=(), microphone=(), geolocation=(), payment=(), usb=()",
  "X-Robots-Tag": "noindex, nofollow, noarchive",
  "Cache-Control": "private, no-store",
};
const HOUR = 3600e3, MINUTE = 60e3;
let keys = new Map(), keysFrom = "", keysAt = 0, triedAt = 0, failedAt = 0;   // Access's public keys; nothing about a visitor is kept

const reply = (status, text) => new Response(text, { status, headers: { ...HEADERS, "Content-Type": "text/plain; charset=utf-8" } });
const bytes = s => Uint8Array.from(atob(s.replace(/-/g, "+").replace(/_/g, "/")), c => c.charCodeAt(0));
const json = s => JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(bytes(s)));

async function publicKey(team, kid) {
  const now = Date.now();
  if (keysFrom !== team) { keys = new Map(); keysFrom = team; keysAt = triedAt = failedAt = 0; }
  // Read again every hour, or for an unknown key at most once a minute. Keys older than an hour are never used.
  if (now - keysAt > HOUR || (!keys.has(kid) && now - triedAt > MINUTE)) {
    if (now - failedAt < 10e3) throw new Error("no keys");      // don't ask again and again while it's down
    triedAt = now;
    try {
      const r = await fetch(team + "/cdn-cgi/access/certs", { redirect: "manual" });
      if (!r.ok) throw new Error("no keys");
      const fresh = new Map();
      for (const k of (await r.json()).keys || []) {
        if (k.kty !== "RSA" || !k.kid) continue;
        fresh.set(k.kid, await crypto.subtle.importKey("jwk", { kty: "RSA", n: k.n, e: k.e }, { name: "RSASSA-PKCS1-v1_5", hash: "SHA-256" }, false, ["verify"]));
      }
      if (!fresh.size) throw new Error("no keys");
      keys = fresh; keysAt = now; failedAt = 0;
    } catch (e) { failedAt = now; throw e; }
  }
  return keys.get(kid);
}

/** The email address of a signed-in person on the list; otherwise false. */
export async function allowed(request, env) {
  const team = env.TEAM_DOMAIN, aud = env.POLICY_AUD;
  const list = String(env.ALLOWED_EMAILS || "").split(",").map(e => e.trim().toLowerCase()).filter(e => e.includes("@"));
  if (!/^https:\/\/[a-z0-9-]+\.cloudflareaccess\.com$/.test(team || "") || !/^[0-9a-f]{64}$/.test(aud || "") || !list.length) return false;
  const token = request.headers.get("Cf-Access-Jwt-Assertion") || "";
  if (token.length > 16384) return false;
  const parts = token.split(".");
  if (parts.length !== 3) return false;
  const head = json(parts[0]);
  if (head.alg !== "RS256" || typeof head.kid !== "string") return false;
  const key = await publicKey(team, head.kid);
  if (!key || !await crypto.subtle.verify("RSASSA-PKCS1-v1_5", key, bytes(parts[2]), new TextEncoder().encode(parts[0] + "." + parts[1]))) return false;
  const p = json(parts[1]), now = Date.now() / 1000;
  return p.iss === team && p.type === "app" && (Array.isArray(p.aud) ? p.aud.includes(aud) : p.aud === aud)
    && typeof p.exp === "number" && p.exp > now && (p.nbf === undefined || (typeof p.nbf === "number" && p.nbf <= now + 60))
    && typeof p.email === "string" && /^[\x21-\x7e]+$/.test(p.email) && list.includes(p.email.toLowerCase()) && p.email.toLowerCase();
}

export default {
  async fetch(request, env) {
    try {
      const who = await allowed(request, env);
      if (!who) return reply(403, "Not allowed.");
      if (!(await env.RATE.limit({ key: who })).success) return reply(429, "Too many requests. Wait a minute.");
      if (request.method !== "GET" && request.method !== "HEAD") return reply(405, "View only.");
      const path = new URL(request.url).pathname;
      if (path === "/data.json" || path.startsWith("/boards/")) {
        const copy = await env.COPY.get("copy", "json");
        const name = path.slice(1);
        if (!copy || !Object.hasOwn(copy, name) || typeof copy[name] !== "string") return reply(404, "Not found.");
        return new Response(request.method === "HEAD" ? null : copy[name], { headers: { ...HEADERS, "Content-Type": "application/json; charset=utf-8" } });
      }
      // no other spelling of those addresses (encoded, doubled slash) may reach the files
      if (!/^\/(?:[\w.-]+\/)*[\w.-]*$/.test(path) || /\/(?:data\.json|boards)(?:\/|$)/i.test(path)) return reply(404, "Not found.");
      const file = await env.ASSETS.fetch(request);
      const out = new Response(file.body, file);
      for (const [k, v] of Object.entries(HEADERS)) out.headers.set(k, v);
      return out;
    } catch {
      return reply(403, "Not allowed.");
    }
  },
};
