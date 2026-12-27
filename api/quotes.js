/* =========================================================
   מורקפה · Quotes API  (used only by /quotes/)
   ---------------------------------------------------------
   POST { action: "login", password }   → sets the session cookie
   GET                                  → { quotes, settings }
   POST { action: "put", quote } | { action: "del", id }
      | { action: "settings", settings } | { action: "logout" }

   Login uses the owner's personal password from /admin.html (the scrypt
   hash in morcafe:adminAuth). The bootstrap default in banner.js is never
   accepted here: until a personal password is set, nobody can log in.

   A session is a random token in an HttpOnly cookie. Only its hash is
   stored, and it is tied to the current password, so changing the password
   in the admin panel signs every device out.
   ========================================================= */
"use strict";

const crypto = require("node:crypto");
const { promisify } = require("node:util");
const { createClient } = require("redis");
const scrypt = promisify(crypto.scrypt);

const AUTH_KEY = "morcafe:adminAuth";
const QUOTES_KEY = "morcafe:quotes";
const SETTINGS_KEY = "morcafe:quotes:settings";
const SESSION_PREFIX = "morcafe:quotes:session:";
const FAIL_PREFIX = "morcafe:loginfail:"; // shared with the admin login
const COOKIE = "__Host-mq";
const SESSION_DAYS = 60;
const MAX_ATTEMPTS = 8;
const LOCKOUT_SECONDS = 600;
const MAX_BODY = 60000;
const MAX_QUOTES = 3000;
const ID = /^[\w-]{1,60}$/;

let clientPromise = null;
function redis() {
  if (!clientPromise) {
    const c = createClient({ url: process.env.REDIS_URL, socket: { connectTimeout: 5000 } });
    c.on("error", (e) => console.error("[api/quotes] redis:", e && e.message));
    clientPromise = c.connect().then(() => c, (e) => { clientPromise = null; throw e; });
  }
  return clientPromise;
}

const sha = (s) => crypto.createHash("sha256").update(String(s)).digest("hex");
const isObj = (v) => !!v && typeof v === "object" && !Array.isArray(v);

function send(res, status, body) {
  res.statusCode = status;
  res.end(JSON.stringify(body));
}

function readBody(req) {
  if (isObj(req.body)) return Promise.resolve(JSON.stringify(req.body).length > MAX_BODY ? null : req.body);
  if (typeof req.body === "string") {
    try { return Promise.resolve(req.body.length > MAX_BODY ? null : JSON.parse(req.body)); } catch (e) { return Promise.resolve(null); }
  }
  return new Promise((resolve) => {
    let raw = "", over = false;
    req.on("data", (d) => { if (!over) { raw += d; over = raw.length > MAX_BODY; } });
    req.on("end", () => { try { resolve(over ? null : JSON.parse(raw)); } catch (e) { resolve(null); } });
    req.on("error", () => resolve(null));
  });
}

function clientIp(req) {
  const f = req.headers["x-forwarded-for"];
  return typeof f === "string" && f ? f.split(",")[0].trim() : (req.socket && req.socket.remoteAddress) || "unknown";
}

function cookieToken(req) {
  for (const part of String(req.headers.cookie || "").split(";")) {
    const i = part.indexOf("=");
    if (part.slice(0, i).trim() === COOKIE) return part.slice(i + 1).trim();
  }
  return "";
}
const setCookie = (res, value, seconds) =>
  res.setHeader("Set-Cookie", `${COOKIE}=${value}; Path=/; Max-Age=${seconds}; HttpOnly; Secure; SameSite=Strict`);

async function readAuth(db) {
  const raw = await db.get(AUTH_KEY);
  if (!raw) return null;
  const a = JSON.parse(raw);
  return a && a.salt && a.hash ? a : null;
}
async function passwordMatches(given, auth) {
  const got = await scrypt(given, auth.salt, 64);
  const want = Buffer.from(auth.hash, "hex");
  return got.length === want.length && crypto.timingSafeEqual(got, want);
}
async function hasSession(req, db) {
  const token = cookieToken(req);
  if (!/^[\w-]{43}$/.test(token)) return false;
  const [owner, auth] = await Promise.all([db.get(SESSION_PREFIX + sha(token)), readAuth(db)]);
  return !!owner && !!auth && owner === sha(auth.hash);
}

async function login(req, res, db, body) {
  const key = FAIL_PREFIX + sha(clientIp(req)).slice(0, 20);
  // counted before the check, so parallel guesses cannot slip through
  const tries = await db.incr(key);
  if (tries === 1) await db.expire(key, LOCKOUT_SECONDS);
  if (tries > MAX_ATTEMPTS) return send(res, 429, { error: "rate-limited", message: "יותר מדי ניסיונות. נסו שוב בעוד 10 דקות." });

  const auth = await readAuth(db);
  if (!auth) return send(res, 409, { error: "no-password", message: "עוד לא נקבעה סיסמה אישית. קובעים אותה בדף הניהול של האתר, ב\"שינוי סיסמה\"." });
  const given = typeof body.password === "string" ? body.password.slice(0, 200) : "";
  if (!given || !(await passwordMatches(given, auth))) {
    await new Promise((r) => setTimeout(r, 600));
    return send(res, 401, { error: "wrong-password", message: "הסיסמה שגויה." });
  }
  await db.del(key);
  const token = crypto.randomBytes(32).toString("base64url");
  await db.set(SESSION_PREFIX + sha(token), sha(auth.hash), { EX: SESSION_DAYS * 86400 });
  setCookie(res, token, SESSION_DAYS * 86400);
  return send(res, 200, { ok: true });
}

module.exports = async function handler(req, res) {
  res.setHeader("Content-Type", "application/json; charset=utf-8");
  res.setHeader("Cache-Control", "no-store");
  res.setHeader("X-Robots-Tag", "noindex");
  res.setHeader("X-Content-Type-Options", "nosniff");
  if (req.method !== "GET" && req.method !== "POST") {
    res.setHeader("Allow", "GET, POST");
    return send(res, 405, { error: "method" });
  }
  if (!process.env.REDIS_URL) return send(res, 503, { error: "store", message: "מאגר הנתונים לא מחובר." });

  try {
    if (req.method === "GET") {
      const db = await redis();
      if (!(await hasSession(req, db))) return send(res, 401, { error: "auth" });
      const [all, settings] = await Promise.all([db.hGetAll(QUOTES_KEY), db.get(SETTINGS_KEY)]);
      return send(res, 200, { quotes: Object.values(all).map((q) => JSON.parse(q)), settings: settings ? JSON.parse(settings) : null });
    }

    // writes only from our own pages
    let from = "";
    try { from = new URL(req.headers.origin).host; } catch (e) { /* no origin */ }
    if (from !== req.headers.host || !/^application\/json/i.test(req.headers["content-type"] || "")) return send(res, 403, { error: "origin" });
    const body = await readBody(req);
    if (!isObj(body)) return send(res, 400, { error: "body" });
    const db = await redis();
    if (body.action === "login") return await login(req, res, db, body);
    if (!(await hasSession(req, db))) return send(res, 401, { error: "auth" });

    if (body.action === "put") {
      const q = body.quote;
      if (!isObj(q) || typeof q.id !== "string" || !ID.test(q.id) || !Number.isFinite(q.updated)) return send(res, 400, { error: "quote" });
      const old = await db.hGet(QUOTES_KEY, q.id);
      if (!old && (await db.hLen(QUOTES_KEY)) >= MAX_QUOTES) return send(res, 409, { error: "full", message: "הרשימה מלאה. מחקו הצעות ישנות." });
      if (old && JSON.parse(old).updated > q.updated) return send(res, 200, { ok: true, newer: JSON.parse(old) });
      await db.hSet(QUOTES_KEY, q.id, JSON.stringify(q));
      return send(res, 200, { ok: true });
    }
    if (body.action === "del") {
      if (typeof body.id !== "string" || !ID.test(body.id)) return send(res, 400, { error: "id" });
      await db.hDel(QUOTES_KEY, body.id);
      return send(res, 200, { ok: true });
    }
    if (body.action === "settings") {
      if (!isObj(body.settings)) return send(res, 400, { error: "settings" });
      await db.set(SETTINGS_KEY, JSON.stringify(body.settings));
      return send(res, 200, { ok: true });
    }
    if (body.action === "logout") {
      await db.del(SESSION_PREFIX + sha(cookieToken(req)));
      setCookie(res, "", 0);
      return send(res, 200, { ok: true });
    }
    return send(res, 400, { error: "action" });
  } catch (e) {
    console.error("[api/quotes]", e && e.message);
    return send(res, 503, { error: "store", message: "אין כרגע חיבור למאגר. נסו שוב בעוד רגע." });
  }
};
