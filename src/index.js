// =====================================================================
// UTILIDADES: cookies, sesión firmada (HMAC), respuestas JSON
// =====================================================================

function json(data, status = 200) {
  return new Response(JSON.stringify(data), {
    status,
    headers: { "Content-Type": "application/json" },
  });
}

function b64url(bytes) {
  return btoa(String.fromCharCode(...new Uint8Array(bytes)))
    .replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
}

function b64urlDecodeToString(str) {
  str = str.replace(/-/g, "+").replace(/_/g, "/");
  while (str.length % 4) str += "=";
  return atob(str);
}

async function hmacSign(message, secret) {
  const key = await crypto.subtle.importKey(
    "raw", new TextEncoder().encode(secret),
    { name: "HMAC", hash: "SHA-256" }, false, ["sign"]
  );
  const sig = await crypto.subtle.sign("HMAC", key, new TextEncoder().encode(message));
  return b64url(sig);
}

async function createSession(user, secret) {
  const payload = JSON.stringify({
    sub: user.id, username: user.username, avatar: user.avatar_url,
    exp: Date.now() + 1000 * 60 * 60 * 24 * 30, // 30 días
  });
  const payloadB64 = b64url(new TextEncoder().encode(payload));
  const sig = await hmacSign(payloadB64, secret);
  return `${payloadB64}.${sig}`;
}

async function readSession(request, secret) {
  const cookie = request.headers.get("Cookie") || "";
  const match = cookie.match(/session=([^;]+)/);
  if (!match) return null;
  const [payloadB64, sig] = match[1].split(".");
  if (!payloadB64 || !sig) return null;
  const expectedSig = await hmacSign(payloadB64, secret);
  if (expectedSig !== sig) return null; // cookie manipulada
  const payload = JSON.parse(b64urlDecodeToString(payloadB64));
  if (payload.exp < Date.now()) return null; // caducada
  return payload;
}

function setCookie(name, value, maxAgeSeconds) {
  return `${name}=${value}; Path=/; HttpOnly; Secure; SameSite=Lax; Max-Age=${maxAgeSeconds}`;
}

function normalize(name) {
  return name.toLowerCase().normalize("NFD").replace(/[\u0300-\u036f]/g, "").trim();
}

// =====================================================================
// LOGIN CON ROBLOX (OAuth 2.0 oficial)
// =====================================================================

async function handleLogin(request, env) {
  const url = new URL(request.url);
  const state = b64url(crypto.getRandomValues(new Uint8Array(16)));
  const redirectUri = `${url.origin}/api/auth/callback`;

  const authUrl = new URL("https://apis.roblox.com/oauth/v1/authorize");
  authUrl.searchParams.set("client_id", env.ROBLOX_CLIENT_ID);
  authUrl.searchParams.set("redirect_uri", redirectUri);
  authUrl.searchParams.set("scope", "openid profile");
  authUrl.searchParams.set("response_type", "code");
  authUrl.searchParams.set("state", state);

  const headers = new Headers({ Location: authUrl.toString() });
  headers.append("Set-Cookie", setCookie("oauth_state", state, 600));
  return new Response(null, { status: 302, headers });
}

async function handleCallback(request, env) {
  const url = new URL(request.url);
  const code = url.searchParams.get("code");
  const state = url.searchParams.get("state");
  const cookie = request.headers.get("Cookie") || "";
  const savedState = (cookie.match(/oauth_state=([^;]+)/) || [])[1];

  if (!code || !state || state !== savedState) {
    return json({ error: "Estado inválido, intenta iniciar sesión de nuevo." }, 400);
  }

  const redirectUri = `${url.origin}/api/auth/callback`;
  const tokenRes = await fetch("https://apis.roblox.com/oauth/v1/token", {
    method: "POST",
    headers: { "Content-Type": "application/x-www-form-urlencoded" },
    body: new URLSearchParams({
      grant_type: "authorization_code",
      code,
      client_id: env.ROBLOX_CLIENT_ID,
      client_secret: env.ROBLOX_CLIENT_SECRET,
      redirect_uri: redirectUri,
    }),
  });
  if (!tokenRes.ok) return json({ error: "No se pudo validar el login con Roblox" }, 400);
  const tokenData = await tokenRes.json();

  const userRes = await fetch("https://apis.roblox.com/oauth/v1/userinfo", {
    headers: { Authorization: `Bearer ${tokenData.access_token}` },
  });
  const profile = await userRes.json(); // { sub, preferred_username, picture, ... }

  const user = {
    id: profile.sub,
    username: profile.preferred_username || profile.nickname,
    avatar_url: profile.picture || null,
  };

  await env.DB.prepare(
    `INSERT INTO users (id, username, avatar_url, created_at) VALUES (?, ?, ?, datetime('now'))
     ON CONFLICT(id) DO UPDATE SET username = excluded.username, avatar_url = excluded.avatar_url`
  ).bind(user.id, user.username, user.avatar_url).run();

  const session = await createSession(user, env.SESSION_SECRET);
  const headers = new Headers({ Location: "/" });
  headers.append("Set-Cookie", setCookie("session", session, 60 * 60 * 24 * 30));
  headers.append("Set-Cookie", "oauth_state=; Path=/; Max-Age=0");
  return new Response(null, { status: 302, headers });
}

function handleLogout() {
  const headers = new Headers({ Location: "/" });
  headers.append("Set-Cookie", "session=; Path=/; Max-Age=0");
  return new Response(null, { status: 302, headers });
}

// Middleware: exige sesión válida, o responde 401
async function requireAuth(request, env) {
  const user = await readSession(request, env.SESSION_SECRET);
  if (!user) return null;
  return user;
}

// =====================================================================
// LISTA DE VALORES (usada por Trade, Inventario, IA, Trade+Inv)
// =====================================================================

async function handleGetValues(env) {
  const { results } = await env.DB.prepare(
    "SELECT name, image_url, value, category FROM weapon_values ORDER BY name"
  ).all();
  return json(results);
}

// Busca el arma en D1 por nombre "aproximado" (para que si la IA devuelve
// "Eternal 3" en vez de "Eternal III" igualmente lo encontremos)
async function findWeaponByName(env, rawName) {
  const n = normalize(rawName);
  let row = await env.DB.prepare(
    "SELECT * FROM weapon_values WHERE name_normalized = ?"
  ).bind(n).first();
  if (row) return row;

  // fallback: coincidencia parcial
  row = await env.DB.prepare(
    "SELECT * FROM weapon_values WHERE name_normalized LIKE ? LIMIT 1"
  ).bind(`%${n}%`).first();
  return row || null;
}

// =====================================================================
// INVENTARIO (requiere login)
// =====================================================================

async function handleGetInventory(env, user) {
  const { results } = await env.DB.prepare(
    `SELECT i.id, i.weapon_name, i.quantity, w.image_url, w.value
     FROM inventory i LEFT JOIN weapon_values w ON w.name_normalized = LOWER(i.weapon_name)
     WHERE i.user_id = ? ORDER BY i.weapon_name`
  ).bind(user.sub).all();

  const total = results.reduce((sum, it) => sum + (it.value || 0) * it.quantity, 0);
  return json({ items: results, total });
}

async function handleAddInventory(request, env, user) {
  const { weapon_name, quantity = 1 } = await request.json();
  await env.DB.prepare(
    `INSERT INTO inventory (user_id, weapon_name, quantity) VALUES (?, ?, ?)
     ON CONFLICT(user_id, weapon_name) DO UPDATE SET quantity = quantity + excluded.quantity`
  ).bind(user.sub, weapon_name, quantity).run();
  return json({ ok: true });
}

async function handleUpdateInventory(request, env, user, id) {
  const { quantity } = await request.json();
  if (quantity <= 0) {
    await env.DB.prepare("DELETE FROM inventory WHERE id = ? AND user_id = ?")
      .bind(id, user.sub).run();
  } else {
    await env.DB.prepare("UPDATE inventory SET quantity = ? WHERE id = ? AND user_id = ?")
      .bind(quantity, id, user.sub).run();
  }
  return json({ ok: true });
}

// =====================================================================
// IA: analizar foto de un TRADE (dos ofertas enfrentadas)
// =====================================================================

const TRADE_PROMPT = `Estás mirando una captura de pantalla de una ventana de trade del juego de Roblox "Murder Mystery 2".
Hay dos columnas de objetos: una es "tu oferta" (normalmente a la izquierda) y otra es "su oferta" (normalmente a la derecha).
Identifica el NOMBRE exacto de cada arma/objeto visible en cada columna, tal y como aparecería en una wiki del juego (en inglés, sin abreviar).
Responde ÚNICAMENTE con JSON válido, sin texto adicional, con este formato exacto:
{"yourOffer": ["Nombre arma 1", "Nombre arma 2"], "theirOffer": ["Nombre arma 1"]}
Si no puedes identificar algún objeto con seguridad, no lo incluyas.`;

async function callVisionModel(env, imageBytes, prompt) {
  const response = await env.AI.run("@cf/meta/llama-3.2-11b-vision-instruct", {
    image: [...new Uint8Array(imageBytes)],
    prompt,
    max_tokens: 512,
  });
  // El modelo devuelve texto; intentamos extraer el bloque JSON
  const text = response.description || response.response || "";
  const jsonMatch = text.match(/\{[\s\S]*\}/);
  if (!jsonMatch) throw new Error("La IA no devolvió JSON reconocible");
  return JSON.parse(jsonMatch[0]);
}

async function resolveOfferValue(env, names) {
  const items = [];
  let total = 0;
  for (const name of names) {
    const weapon = await findWeaponByName(env, name);
    if (weapon) {
      items.push({ name: weapon.name, image_url: weapon.image_url, value: weapon.value });
      total += weapon.value;
    } else {
      items.push({ name, image_url: null, value: null, unmatched: true });
    }
  }
  return { items, total };
}

async function handleAnalyzeTradePhoto(request, env, user) {
  const form = await request.formData();
  const file = form.get("image");
  if (!file) return json({ error: "Falta la imagen" }, 400);
  const imageBytes = await file.arrayBuffer();

  let detected;
  try {
    detected = await callVisionModel(env, imageBytes, TRADE_PROMPT);
  } catch (e) {
    return json({ error: "No se pudo analizar la imagen. Prueba con una foto más nítida." }, 422);
  }

  const yours = await resolveOfferValue(env, detected.yourOffer || []);
  const theirs = await resolveOfferValue(env, detected.theirOffer || []);

  const diff = yours.total - theirs.total;
  const result = diff === 0 ? "empate" : diff > 0 ? "ganas" : "pierdes";

  return json({
    yourOffer: yours.items, yourTotal: yours.total,
    theirOffer: theirs.items, theirTotal: theirs.total,
    result, difference: Math.abs(diff),
  });
}

// =====================================================================
// IA: MODO AUTOMÁTICO del inventario (foto del inventario del juego)
// =====================================================================

const INVENTORY_PROMPT = `Estás mirando una captura de pantalla del inventario de armas del juego de Roblox "Murder Mystery 2" (una cuadrícula de iconos).
Identifica el NOMBRE de cada arma distinta que veas y, si el icono muestra un número como "x3", indica la cantidad (si no ves cantidad, usa 1).
Responde ÚNICAMENTE con JSON válido: {"items": [{"name": "Nombre arma", "quantity": 2}, ...]}`;

async function handleAutoDetectInventory(request, env, user) {
  const form = await request.formData();
  const file = form.get("image");
  if (!file) return json({ error: "Falta la imagen" }, 400);
  const imageBytes = await file.arrayBuffer();

  let detected;
  try {
    detected = await callVisionModel(env, imageBytes, INVENTORY_PROMPT);
  } catch (e) {
    return json({ error: "No se pudo analizar la imagen." }, 422);
  }

  const added = [];
  for (const item of detected.items || []) {
    const weapon = await findWeaponByName(env, item.name);
    const finalName = weapon ? weapon.name : item.name;
    await env.DB.prepare(
      `INSERT INTO inventory (user_id, weapon_name, quantity) VALUES (?, ?, ?)
       ON CONFLICT(user_id, weapon_name) DO UPDATE SET quantity = quantity + excluded.quantity`
    ).bind(user.sub, finalName, item.quantity || 1).run();
    added.push({ name: finalName, quantity: item.quantity || 1, matched: !!weapon });
  }
  return json({ added });
}

// =====================================================================
// CRON: actualizar la lista de valores una vez al día
// =====================================================================

async function updateWeaponValues(env) {
  // ⚠️ IMPORTANTE: ajusta esta URL y los selectores a la web de valores
  // real que elijas (p. ej. una lista de valores de MM2 con tabla de
  // nombre/imagen/valor). La wiki de Fandom del juego NO tiene valores
  // numéricos, solo rareza — no sirve como fuente aquí.
  const SOURCE_URL = "https://EJEMPLO-SITIO-DE-VALORES.com/values";

  const res = await fetch(SOURCE_URL);
  if (!res.ok) return;

  const rows = [];
  let current = {};

  const rewriter = new HTMLRewriter()
    .on("table.value-list tr", {
      element() { current = {}; },
    })
    .on("table.value-list tr td.name", {
      text(t) { current.name = (current.name || "") + t.text; },
    })
    .on("table.value-list tr td.value", {
      text(t) { current.value = (current.value || "") + t.text; },
    })
    .on("table.value-list tr img", {
      element(el) { current.image = el.getAttribute("src"); },
    })
    .on("table.value-list tr", {
      element(el) {
        el.onEndTag(() => {
          if (current.name && current.value) rows.push({ ...current });
        });
      },
    });

  await rewriter.transform(res).arrayBuffer(); // fuerza el procesamiento

  for (const row of rows) {
    const name = row.name.trim();
    const value = parseInt(row.value.replace(/[^\d]/g, ""), 10) || 0;
    await env.DB.prepare(
      `INSERT INTO weapon_values (name, name_normalized, image_url, value, updated_at)
       VALUES (?, ?, ?, ?, datetime('now'))
       ON CONFLICT(name) DO UPDATE SET value = excluded.value, image_url = excluded.image_url, updated_at = datetime('now')`
    ).bind(name, normalize(name), row.image || null, value).run();
  }
}

// =====================================================================
// ENRUTADOR PRINCIPAL
// =====================================================================

export default {
  async fetch(request, env) {
    const url = new URL(request.url);
    const path = url.pathname;

    if (path === "/api/auth/login") return handleLogin(request, env);
    if (path === "/api/auth/callback") return handleCallback(request, env);
    if (path === "/api/auth/logout") return handleLogout();

    if (path === "/api/auth/me") {
      const user = await requireAuth(request, env);
      return json(user || null);
    }

    if (path === "/api/values" && request.method === "GET") {
      return handleGetValues(env);
    }

    // Rutas que exigen login
    const protectedPrefixes = ["/api/inventory", "/api/ai"];
    if (protectedPrefixes.some((p) => path.startsWith(p))) {
      const user = await requireAuth(request, env);
      if (!user) return json({ error: "Necesitas iniciar sesión con Roblox" }, 401);

      if (path === "/api/inventory" && request.method === "GET") return handleGetInventory(env, user);
      if (path === "/api/inventory" && request.method === "POST") return handleAddInventory(request, env, user);
      if (path.match(/^\/api\/inventory\/\d+$/) && request.method === "PATCH") {
        const id = path.split("/").pop();
        return handleUpdateInventory(request, env, user, id);
      }
      if (path === "/api/ai/analyze-trade-photo" && request.method === "POST") {
        return handleAnalyzeTradePhoto(request, env, user);
      }
      if (path === "/api/inventory/auto-detect" && request.method === "POST") {
        return handleAutoDetectInventory(request, env, user);
      }
    }

    // Si no es ninguna ruta de API, sirve el frontend estático
    return env.ASSETS.fetch(request);
  },

  async scheduled(event, env, ctx) {
    ctx.waitUntil(updateWeaponValues(env));
  },
};