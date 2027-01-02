// The lock in front of an online view-only copy (share/worker.js). node tests/test_share_worker.mjs
import test from "node:test";
import assert from "node:assert/strict";
import worker from "../share/worker.js";

const TEAM = "https://garden-team.cloudflareaccess.com", AUD = "ab".repeat(32), enc = new TextEncoder();
const b64 = x => Buffer.from(typeof x === "string" ? x : new Uint8Array(x)).toString("base64url");
const RSA = { name: "RSASSA-PKCS1-v1_5", modulusLength: 2048, publicExponent: new Uint8Array([1, 0, 1]), hash: "SHA-256" };
const good = await crypto.subtle.generateKey(RSA, true, ["sign", "verify"]), other = await crypto.subtle.generateKey(RSA, true, ["sign", "verify"]);
const jwk = { ...await crypto.subtle.exportKey("jwk", good.publicKey), kid: "k1" };
let certs = () => Response.json({ keys: [jwk] }), asked = 0, served = 0;
globalThis.fetch = async u => { assert.equal(String(u), TEAM + "/cdn-cgi/access/certs"); asked++; return certs(); };

const env = { TEAM_DOMAIN: TEAM, POLICY_AUD: AUD, ALLOWED_EMAILS: "sam@example.org, Lee@example.org",
  COPY: { get: async () => { served++; return { "data.json": "{\"x\":\"PRIVATE\"}", "boards/garden.json": "{}" }; } },
  RATE: { limit: async () => ({ success: true }) },
  ASSETS: { fetch: async () => { served++; return new Response("PRIVATE page", { headers: { "Cache-Control": "public", "Content-Type": "text/html" } }); } } };
const claims = (o = {}) => ({ iss: TEAM, aud: [AUD], type: "app", email: "sam@example.org", exp: Date.now() / 1000 + 600, nbf: Date.now() / 1000 - 5, ...o });
async function token(c = claims(), { head = { alg: "RS256", kid: "k1" }, key = good.privateKey } = {}) {
  const t = b64(JSON.stringify(head)) + "." + b64(JSON.stringify(c));
  return t + "." + b64(await crypto.subtle.sign("RSASSA-PKCS1-v1_5", key, enc.encode(t)));
}
const ask = (path, tok, { method = "GET", e = env, headers = {} } = {}) =>
  worker.fetch(new Request("https://x.example.workers.dev" + path, { method, headers: { ...headers, ...(tok ? { "Cf-Access-Jwt-Assertion": tok } : {}) } }), e);
async function refused(res, before) {
  assert.equal(res.status, 403); assert.ok(!(await res.text()).includes("PRIVATE")); assert.equal(served, before, "nothing was read");
}

test("a signed-in person on the list gets the pages and the text, never cached", async () => {
  for (const [path, want] of [["/", "PRIVATE page"], ["/data.json", "{\"x\":\"PRIVATE\"}"], ["/boards/garden.json", "{}"]]) {
    const r = await ask(path, await token());
    assert.equal(r.status, 200); assert.equal(await r.text(), want);
    assert.equal(r.headers.get("Cache-Control"), "private, no-store");
    assert.match(r.headers.get("Content-Security-Policy"), /frame-ancestors 'none'/);
  }
  assert.equal((await ask("/", await token(claims({ email: "LEE@example.org" })))).status, 200);
  assert.equal(asked, 1, "the public keys are kept");
});

test("everyone else gets nothing, for every file", async () => {
  const t = await token(), [h, p, s] = t.split(".");
  const none = await token(claims(), { head: { alg: "none", kid: "k1" } });
  const bad = { missing: "", junk: "a.b.c", "two parts": h + "." + p, "no signature": h + "." + p + ".", "alg none": none, "alg none, no signature": none.replace(/[^.]*$/, ""),
    HS256: await token(claims(), { head: { alg: "HS256", kid: "k1" } }), "other key": await token(claims(), { key: other.privateKey }),
    "unknown key": await token(claims(), { head: { alg: "RS256", kid: "k9" }, key: other.privateKey }),
    "own key in the token": await token(claims(), { head: { alg: "RS256", kid: "k1", jwk: await crypto.subtle.exportKey("jwk", other.publicKey) }, key: other.privateKey }),
    changed: h + "." + b64(JSON.stringify(claims({ email: "lee@example.org" }))) + "." + s,
    "another site": await token(claims({ aud: ["cd".repeat(32)] })), "another team": await token(claims({ iss: "https://evil.cloudflareaccess.com" })),
    expired: await token(claims({ exp: Date.now() / 1000 - 1 })), "no expiry": await token(claims({ exp: undefined })), "not yet": await token(claims({ nbf: Date.now() / 1000 + 600 })),
    "not on the list": await token(claims({ email: "eve@example.org" })), "lookalike email": await token(claims({ email: "\u017fam@example.org" })), "no email": await token(claims({ email: undefined })), "part of an email": await token(claims({ email: "am@example.org" })),
    "service token": await token(claims({ email: undefined, common_name: "x" })), "sign-in page token": await token(claims({ type: "org" })), huge: "a".repeat(20000) };
  for (const [name, tok] of Object.entries(bad)) for (const path of ["/", "/index.html", "/app.js", "/data.json", "/boards/garden.json", "/nothing"]) {
    const before = served;
    await test(`${name} ${path}`, async () => refused(await ask(path, tok), before));
  }
  const before = served;
  await refused(await ask("/data.json", "", { headers: { Cookie: "CF_Authorization=" + t, "Cf-Access-Authenticated-User-Email": "sam@example.org" } }), before);
});

test("a missing setting closes the site", async () => {
  const t = await token();
  for (const change of [{ TEAM_DOMAIN: "" }, { TEAM_DOMAIN: "https://evil.example" }, { POLICY_AUD: "" }, { POLICY_AUD: undefined }, { ALLOWED_EMAILS: "" }, { ALLOWED_EMAILS: undefined }, { ALLOWED_EMAILS: " , " }])
    await refused(await ask("/data.json", t, { e: { ...env, ...change } }), served);
});

test("view only, and only the copy's own files", async () => {
  for (const method of ["POST", "PUT", "DELETE"]) assert.equal((await ask("/data.json", await token(), { method })).status, 405);
  for (const path of ["/boards/other.json", "/boards/__proto__", "/boards/constructor", "/boards/%2e%2e/data.json"]) assert.equal((await ask(path, await token())).status === 200 && path.startsWith("/boards/o"), false);
  assert.equal((await ask("/boards/other.json", await token())).status, 404);
  for (const path of ["/%64ata.json", "//data.json", "/data.json/", "/boards%2Fgarden.json", "/x/data.json", "/DATA.json", "/boards"]) {
    const before = served;
    assert.equal((await ask(path, await token())).status, 404, path); assert.equal(served, before, path);
  }
});

test("each person has their own limit, and no limiter means closed", async () => {
  const used = {}, RATE = { limit: async ({ key }) => ({ success: (used[key] = (used[key] || 0) + 1) <= 3 }) }, e = { ...env, RATE };
  const sam = await token(), lee = await token(claims({ email: "LEE@example.org" }));
  for (let i = 0; i < 3; i++) assert.equal((await ask("/data.json", sam, { e })).status, 200);
  const before = served, r = await ask("/data.json", sam, { e });
  assert.equal(r.status, 429); assert.equal(served, before, "nothing was read");
  assert.equal((await ask("/data.json", lee, { e })).status, 200);
  await ask("/data.json", await token(claims({ email: "eve@example.org" })), { e });
  assert.deepEqual(Object.keys(used), ["sam@example.org", "lee@example.org"]);
  await refused(await ask("/data.json", sam, { e: { ...env, RATE: undefined } }), served);
});

test("no public keys, no entry", async () => {
  const mod = (await import("../share/worker.js?fresh")).default, t = await token(), old = certs;
  for (const answer of [() => new Response("", { status: 500 }), () => new Response("x"), () => { throw new Error("offline"); }, () => Response.json({ keys: [] })]) {
    certs = answer;
    const r = await mod.fetch(new Request("https://x.example.workers.dev/data.json", { headers: { "Cf-Access-Jwt-Assertion": t } }), env);
    assert.equal(r.status, 403);
  }
  const before = asked;
  for (let i = 0; i < 20; i++) await mod.fetch(new Request("https://x.example.workers.dev/", { headers: { "Cf-Access-Jwt-Assertion": t } }), env);
  assert.ok(asked - before <= 1, "the key address isn't flooded while it's down");
  certs = old;
});
