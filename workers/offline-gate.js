/**
 * Site-wide maintenance / security-hold gate.
 * When env.SITE_OFFLINE is "1", only admins (signed unlock cookie or Bearer) and
 * login/auth allowlisted paths may reach the rest of the site.
 *
 * Offline gating only sees requests that hit the Worker. With selective
 * assets.run_worker_first (API + auth helpers), set run_worker_first back to
 * true for the duration of a hold so HTML/JS/data.json stay blocked.
 */

import { isSubmissionAdminUid, submissionAdminUidList } from "./auth-api.js";

export const SITE_ACCESS_COOKIE = "pl_site_access";
const COOKIE_TTL_SEC = 12 * 60 * 60;

export function siteOfflineEnabled(env) {
  const v = String((env && env.SITE_OFFLINE) || "").trim().toLowerCase();
  return v === "1" || v === "true" || v === "yes" || v === "on";
}

function offlineHtml() {
  return `<!DOCTYPE html>
<html lang="en">
<head>
  <meta charset="utf-8" />
  <meta name="viewport" content="width=device-width, initial-scale=1" />
  <meta name="robots" content="noindex,nofollow" />
  <title>The Proxy List is Offline</title>
  <link rel="icon" type="image/png" href="/favicon.png" />
  <style>
    :root {
      --bg: #0e0e0e;
      --surface: #171717;
      --border: #2a2a2a;
      --text: #ececec;
      --muted: #9b9b9b;
      --accent: #7eb6ff;
      --font: "Segoe UI", system-ui, sans-serif;
    }
    * { box-sizing: border-box; }
    body {
      margin: 0;
      min-height: 100vh;
      font-family: var(--font);
      color: var(--text);
      background:
        radial-gradient(ellipse 80% 50% at 50% -10%, #1c2430 0%, transparent 55%),
        var(--bg);
      display: flex;
      align-items: center;
      justify-content: center;
      padding: 1.5rem;
    }
    main {
      width: min(36rem, 100%);
      border: 1px solid var(--border);
      background: var(--surface);
      border-radius: 12px;
      padding: 1.6rem 1.5rem 1.4rem;
    }
    h1 {
      margin: 0 0 0.85rem;
      font-size: clamp(1.45rem, 4vw, 1.85rem);
      letter-spacing: -0.02em;
      line-height: 1.2;
    }
    p {
      margin: 0 0 0.9rem;
      color: var(--muted);
      font-size: 1rem;
      line-height: 1.55;
    }
    p:last-of-type { margin-bottom: 1.25rem; }
    .actions {
      display: flex;
      flex-wrap: wrap;
      gap: 0.65rem;
    }
    a.btn {
      display: inline-block;
      text-decoration: none;
      color: var(--text);
      border: 1px solid var(--border);
      border-radius: 8px;
      padding: 0.55rem 0.9rem;
      font-size: 0.92rem;
      background: #121212;
    }
    a.btn-primary {
      border-color: #3a5f8c;
      background: #1a2a3d;
      color: var(--accent);
    }
  </style>
</head>
<body>
  <main>
    <h1>The Proxy List is Offline</h1>
    <p>The Proxy List is offline while I investigate a possible leak or security breach and ensure our users are all safe and are unaffected.</p>
    <p>When the site comes back, we recommend changing your password. It is still unconfirmed if user accounts were affected.</p>
    <div class="actions">
      <a class="btn btn-primary" href="/login/?next=/">Administrator sign in</a>
    </div>
  </main>
</body>
</html>`;
}

export function offlinePageResponse() {
  return new Response(offlineHtml(), {
    status: 503,
    headers: {
      "Content-Type": "text/html; charset=utf-8",
      "Cache-Control": "no-store, max-age=0",
      "Retry-After": "3600",
    },
  });
}

export function offlineJsonResponse() {
  return new Response(
    JSON.stringify({
      ok: false,
      error: "site_offline",
      message: "The Proxy List is offline while a possible security issue is investigated.",
    }),
    {
      status: 503,
      headers: {
        "Content-Type": "application/json; charset=utf-8",
        "Cache-Control": "no-store",
        "Access-Control-Allow-Origin": "*",
        "Retry-After": "3600",
      },
    }
  );
}

function pathAllowedWithoutAdmin(pathname) {
  const p = String(pathname || "");
  if (p === "/offline" || p === "/offline.html" || p === "/offline/") return true;
  if (p === "/login" || p === "/login/" || p.startsWith("/login/")) return true;
  if (p === "/__/auth" || p.startsWith("/__/auth/") || p.startsWith("/__/firebase/")) return true;
  // Admin UI shell (HTML/JS/CSS). Data stays protected by Firebase rules + /api/admin/*.
  // Prevents 503s on /admin/*.js when requests still hit the Worker (e.g. run_worker_first).
  if (p === "/admin" || p === "/admin/" || p.startsWith("/admin/")) return true;
  // Shared assets required for the login / admin pages to function.
  const allowFiles = new Set([
    "/favicon.png",
    "/favicon.ico",
    "/sentry-init.js",
    "/site-hold.js",
    "/firebase-config.js",
    "/firebase-config.example.js",
    "/firebase-config.local.js",
    "/auth-security.js",
    "/firebase-auth-ready.js",
    "/submission-utils.js",
  ]);
  if (allowFiles.has(p)) return true;
  // Auth APIs needed to sign in and unlock.
  if (p === "/api/admin/me" || p === "/api/admin/site-unlock") return true;
  if (p === "/api/site-status") return true;
  if (p.startsWith("/api/auth/")) return true;
  return false;
}

function debugAssetBlocked(pathname) {
  const p = String(pathname || "");
  return (
    p === "/debug-overlays.js" ||
    p === "/vendor/eruda.min.js" ||
    p.startsWith("/vendor/eruda")
  );
}

async function hmacKeyMaterial(env) {
  const privateKey = String((env && env.FIREBASE_PRIVATE_KEY) || "").trim();
  const unlockSecret = String((env && env.SITE_UNLOCK_SECRET) || "").trim();
  const material =
    unlockSecret ||
    privateKey ||
    "pl-offline|" +
      String((env && env.FIREBASE_WEB_API_KEY) || "") +
      "|" +
      submissionAdminUidList(env).join(",");
  const enc = new TextEncoder();
  const hash = await crypto.subtle.digest("SHA-256", enc.encode(material));
  return crypto.subtle.importKey("raw", hash, { name: "HMAC", hash: "SHA-256" }, false, [
    "sign",
    "verify",
  ]);
}

function toHex(buf) {
  return [...new Uint8Array(buf)].map((b) => b.toString(16).padStart(2, "0")).join("");
}

async function signUnlock(env, uid, exp) {
  const key = await hmacKeyMaterial(env);
  const payload = `v1|${uid}|${exp}`;
  const sig = await crypto.subtle.sign("HMAC", key, new TextEncoder().encode(payload));
  return `v1.${uid}.${exp}.${toHex(sig)}`;
}

async function verifyUnlockValue(env, raw) {
  const parts = String(raw || "").split(".");
  if (parts.length !== 4 || parts[0] !== "v1") return null;
  const uid = parts[1];
  const exp = Number(parts[2]);
  const sig = parts[3];
  if (!uid || !Number.isFinite(exp) || exp * 1000 < Date.now()) return null;
  if (!isSubmissionAdminUid(env, uid)) return null;
  const expected = await signUnlock(env, uid, exp);
  const expectedSig = expected.split(".")[3];
  if (!expectedSig || expectedSig.length !== sig.length) return null;
  // Constant-time-ish compare
  let diff = 0;
  for (let i = 0; i < sig.length; i++) diff |= sig.charCodeAt(i) ^ expectedSig.charCodeAt(i);
  return diff === 0 ? { uid, exp } : null;
}

function parseCookies(request) {
  const header = String(request.headers.get("Cookie") || "");
  const out = {};
  header.split(";").forEach((part) => {
    const i = part.indexOf("=");
    if (i < 0) return;
    const k = part.slice(0, i).trim();
    const v = part.slice(i + 1).trim();
    if (k) out[k] = decodeURIComponent(v);
  });
  return out;
}

export async function requestHasAdminSiteAccess(request, env, helpers) {
  const cookies = parseCookies(request);
  const cookieVal = cookies[SITE_ACCESS_COOKIE];
  if (cookieVal) {
    const ok = await verifyUnlockValue(env, cookieVal);
    if (ok) return true;
  }
  const token = helpers && helpers.bearerToken ? helpers.bearerToken(request) : "";
  if (token && helpers && helpers.verifyFirebaseIdToken) {
    const user = await helpers.verifyFirebaseIdToken(env, token);
    if (user && isSubmissionAdminUid(env, user.uid)) return true;
  }
  return false;
}

export async function buildSiteUnlockResponse(request, env, helpers) {
  const token = helpers.bearerToken(request);
  if (!token) return helpers.json({ ok: false, error: "missing_token" }, 401);
  const user = await helpers.verifyFirebaseIdToken(env, token);
  if (!user || !user.uid) return helpers.json({ ok: false, error: "invalid_token" }, 401);
  if (!isSubmissionAdminUid(env, user.uid)) {
    return helpers.json({ ok: false, error: "forbidden", admin: false }, 403);
  }
  const exp = Math.floor(Date.now() / 1000) + COOKIE_TTL_SEC;
  const value = await signUnlock(env, user.uid, exp);
  const secure = String(new URL(request.url).protocol) === "https:";
  const cookie =
    `${SITE_ACCESS_COOKIE}=${encodeURIComponent(value)}; Path=/; HttpOnly; SameSite=Lax; Max-Age=${COOKIE_TTL_SEC}` +
    (secure ? "; Secure" : "");
  const headers = new Headers({
    "Content-Type": "application/json; charset=utf-8",
    "Cache-Control": "no-store",
    "Set-Cookie": cookie,
    "Access-Control-Allow-Origin": "*",
  });
  return new Response(JSON.stringify({ ok: true, admin: true, expires: exp }), {
    status: 200,
    headers,
  });
}

/**
 * Returns a Response to short-circuit the request, or null to continue.
 */
export async function maybeOfflineGate(request, env, helpers) {
  if (!siteOfflineEnabled(env)) return null;

  const url = new URL(request.url);
  const path = url.pathname;

  if (path === "/api/site-status" && (request.method === "GET" || request.method === "OPTIONS")) {
    if (request.method === "OPTIONS") return helpers.cors(new Response(null, { status: 204 }));
    return helpers.json({
      ok: true,
      offline: true,
      signupDisabled: true,
      debugDisabled: true,
    });
  }

  if (path === "/api/admin/site-unlock" && request.method === "POST") {
    return buildSiteUnlockResponse(request, env, helpers);
  }
  if (path === "/api/admin/site-unlock" && request.method === "OPTIONS") {
    return helpers.cors(new Response(null, { status: 204 }));
  }

  // Debug tooling stays off for everyone during the security hold (including admins).
  if (debugAssetBlocked(path)) {
    return new Response("Debug tools are disabled while the site is offline.", {
      status: 403,
      headers: { "Content-Type": "text/plain; charset=utf-8", "Cache-Control": "no-store" },
    });
  }

  if (await requestHasAdminSiteAccess(request, env, helpers)) {
    return null;
  }

  if (pathAllowedWithoutAdmin(path)) {
    // Serve dedicated offline document for the offline URL itself.
    if (path === "/offline" || path === "/offline.html" || path === "/offline/") {
      return offlinePageResponse();
    }
    return null;
  }

  const accept = String(request.headers.get("Accept") || "");
  const wantsHtml =
    request.method === "GET" &&
    (accept.includes("text/html") || path === "/" || path.endsWith(".html") || path.endsWith("/"));

  if (wantsHtml) return offlinePageResponse();
  if (path.startsWith("/api/")) return offlineJsonResponse();
  return new Response("The Proxy List is offline.", {
    status: 503,
    headers: {
      "Content-Type": "text/plain; charset=utf-8",
      "Cache-Control": "no-store",
      "Retry-After": "3600",
    },
  });
}
