/**
 * Persistencia de la sesión de WhatsApp (Baileys) en Supabase Storage.
 *
 * Render (plan free) no tiene disco persistente: data/wa-auth se borra en cada
 * reinicio/deploy y WhatsApp vuelve a pedir QR. Este módulo espeja los archivos
 * de autenticación a un bucket privado de Supabase y los restaura al arrancar,
 * así el agente se reconecta solo sin escanear nada.
 *
 * Para que el arranque sea rápido se mantiene además un archivo empaquetado
 * (session-backup.json.gz) con toda la sesión: se restaura con una sola
 * descarga en lugar de cientos. Si el paquete no existe todavía, se cae al
 * método archivo por archivo (descargando en paralelo).
 */

const fs = require('fs');
const path = require('path');
const zlib = require('zlib');

const SUPABASE_URL = (process.env.SUPABASE_URL || '').replace(/\/$/, '');
const SUPABASE_KEY = process.env.SUPABASE_SERVICE_KEY || '';
const ENABLED = !!(SUPABASE_URL && SUPABASE_KEY);
const BUCKET = process.env.WA_AUTH_BUCKET || 'wa-auth';

const DEBOUNCE_MS = 1500;
const BATCH_SIZE = 6;
// Descargas en paralelo cuando se restaura archivo por archivo (fallback).
const DOWNLOAD_CONCURRENCY = 24;
const FETCH_TIMEOUT_MS = 15000;
const UPLOAD_TIMEOUT_MS = 30000;

// Archivo de configuración del bot dentro del mismo bucket (canales monitoreados,
// grupo de reportes, flags). No se restaura como archivo de sesión de Baileys.
const BOT_CONFIG_OBJECT = 'bot-config.json';
// Paquete único con toda la sesión de Baileys (creds + llaves).
const ARCHIVE_OBJECT = 'session-backup.json.gz';

// name -> ruta del archivo local (o null para borrar en remoto)
const pending = new Map();
let timer = null;
let busy = false;
let bucketReady = false;
let authDirForArchive = null;
let archiveDirty = false;

function headers(extra = {}) {
  return {
    apikey: SUPABASE_KEY,
    Authorization: `Bearer ${SUPABASE_KEY}`,
    ...extra
  };
}

function objectUrl(name) {
  return `${SUPABASE_URL}/storage/v1/object/${BUCKET}/${encodeURIComponent(name)}`;
}

function fetchWithTimeout(url, options = {}, timeoutMs = FETCH_TIMEOUT_MS) {
  const signal =
    typeof AbortSignal !== 'undefined' && typeof AbortSignal.timeout === 'function'
      ? AbortSignal.timeout(timeoutMs)
      : undefined;
  return fetch(url, { ...options, signal });
}

function safeAuthName(name) {
  return path.basename(String(name || ''));
}

async function ensureBucket() {
  if (!ENABLED) return false;
  if (bucketReady) return true;

  try {
    const listRes = await fetchWithTimeout(`${SUPABASE_URL}/storage/v1/bucket`, { headers: headers() });
    if (!listRes.ok) throw new Error(`list buckets HTTP ${listRes.status}`);

    const buckets = await listRes.json();
    if (Array.isArray(buckets) && buckets.some((b) => b.id === BUCKET || b.name === BUCKET)) {
      bucketReady = true;
      return true;
    }

    const createRes = await fetchWithTimeout(`${SUPABASE_URL}/storage/v1/bucket`, {
      method: 'POST',
      headers: headers({ 'Content-Type': 'application/json' }),
      body: JSON.stringify({ id: BUCKET, name: BUCKET, public: false })
    });

    if (!createRes.ok) {
      throw new Error(`create bucket HTTP ${createRes.status} ${await createRes.text()}`);
    }

    console.log(`[WA-AUTH] Bucket "${BUCKET}" creado en Supabase`);
    bucketReady = true;
    return true;
  } catch (err) {
    console.error('[WA-AUTH] Error preparando bucket:', err.message);
    return false;
  }
}

async function listFiles() {
  const names = [];
  let offset = 0;
  const limit = 1000;

  while (true) {
    const res = await fetchWithTimeout(`${SUPABASE_URL}/storage/v1/object/list/${BUCKET}`, {
      method: 'POST',
      headers: headers({ 'Content-Type': 'application/json' }),
      body: JSON.stringify({
        prefix: '',
        limit,
        offset,
        sortBy: { column: 'name', order: 'asc' }
      })
    });

    if (!res.ok) throw new Error(`list HTTP ${res.status} ${await res.text()}`);

    const rows = await res.json();
    if (!Array.isArray(rows) || rows.length === 0) break;

    for (const row of rows) {
      if (row && row.name) names.push(row.name);
    }

    if (rows.length < limit) break;
    offset += limit;
  }

  return names;
}

async function downloadFile(name) {
  const res = await fetchWithTimeout(objectUrl(name), { headers: headers() });
  if (!res.ok) throw new Error(`download ${name} HTTP ${res.status}`);
  return Buffer.from(await res.arrayBuffer());
}

async function uploadFile(name, buffer) {
  const res = await fetchWithTimeout(
    objectUrl(name),
    {
      method: 'POST',
      headers: headers({
        'Content-Type': 'application/octet-stream',
        'x-upsert': 'true',
        'cache-control': 'no-cache'
      }),
      body: buffer
    },
    UPLOAD_TIMEOUT_MS
  );

  if (!res.ok) throw new Error(`upload ${name} HTTP ${res.status} ${await res.text()}`);
}

async function deleteFile(name) {
  const res = await fetchWithTimeout(objectUrl(name), { method: 'DELETE', headers: headers() });
  if (!res.ok && res.status !== 404) {
    throw new Error(`delete ${name} HTTP ${res.status}`);
  }
}

/** Sube toda la sesión local como un único .json.gz (para restaurar en 1 request). */
async function uploadArchive(dir) {
  if (!ENABLED) return false;
  try {
    if (!(await ensureBucket())) return false;
    const files = {};
    for (const name of fs.readdirSync(dir)) {
      const safe = safeAuthName(name);
      if (!safe || safe === BOT_CONFIG_OBJECT || safe === ARCHIVE_OBJECT) continue;
      const full = path.join(dir, name);
      try {
        if (!fs.statSync(full).isFile()) continue;
        files[safe] = fs.readFileSync(full, 'utf8');
      } catch (e) {}
    }
    if (!Object.keys(files).length) return false;

    const gz = zlib.gzipSync(Buffer.from(JSON.stringify(files), 'utf8'));
    const res = await fetchWithTimeout(
      objectUrl(ARCHIVE_OBJECT),
      {
        method: 'POST',
        headers: headers({
          'Content-Type': 'application/gzip',
          'x-upsert': 'true',
          'cache-control': 'no-cache'
        }),
        body: gz
      },
      UPLOAD_TIMEOUT_MS
    );
    if (!res.ok) throw new Error(`upload archive HTTP ${res.status} ${await res.text()}`);
    return true;
  } catch (err) {
    console.error('[WA-AUTH] Error guardando paquete de sesión:', err.message);
    return false;
  }
}

/** Descarga el paquete de sesión. Devuelve null si todavía no existe. */
async function downloadArchive() {
  const res = await fetchWithTimeout(
    objectUrl(ARCHIVE_OBJECT),
    { headers: headers(), cache: 'no-store' },
    UPLOAD_TIMEOUT_MS
  );
  if (res.status === 400 || res.status === 404) return null;
  if (!res.ok) throw new Error(`download archive HTTP ${res.status} ${await res.text()}`);
  const buf = Buffer.from(await res.arrayBuffer());
  if (!buf.length) return null;
  const text = zlib.gunzipSync(buf).toString('utf8');
  const data = JSON.parse(text);
  return data && typeof data === 'object' ? data : null;
}

function writeArchiveToDir(dir, files) {
  let restored = 0;
  for (const [rawName, content] of Object.entries(files || {})) {
    const name = safeAuthName(rawName);
    if (!name || name === BOT_CONFIG_OBJECT || name === ARCHIVE_OBJECT) continue;
    if (typeof content !== 'string') continue;
    try {
      fs.writeFileSync(path.join(dir, name), content, 'utf8');
      restored++;
    } catch (e) {}
  }
  return restored;
}

/** Descarga archivos individuales con un pool de concurrencia. */
async function downloadFilesPool(names, dir) {
  let nextIndex = 0;
  let restored = 0;
  const workers = Array.from({ length: Math.min(DOWNLOAD_CONCURRENCY, names.length) }, async () => {
    while (true) {
      const index = nextIndex++;
      if (index >= names.length) return;
      const name = names[index];
      try {
        const buffer = await downloadFile(name);
        fs.writeFileSync(path.join(dir, safeAuthName(name)), buffer);
        restored++;
      } catch (e) {}
    }
  });
  await Promise.all(workers);
  return restored;
}

/**
 * Descarga la sesión guardada en Supabase al directorio local.
 * Debe llamarse ANTES de useMultiFileAuthState().
 */
async function restoreAuthDir(dir) {
  const startedAt = Date.now();
  fs.mkdirSync(dir, { recursive: true });

  if (!ENABLED) {
    console.log('[WA-AUTH] Supabase no configurado: la sesión quedará solo en disco local');
    return 0;
  }

  if (!(await ensureBucket())) return 0;

  try {
    // Camino rápido: un solo objeto con toda la sesión empaquetada.
    try {
      const archive = await downloadArchive();
      if (archive) {
        const restored = writeArchiveToDir(dir, archive);
        if (restored > 0) {
          console.log(
            `[WA-AUTH] Sesión restaurada desde paquete en ${Date.now() - startedAt} ms (${restored} archivo/s)`
          );
          return restored;
        }
      }
    } catch (e) {
      console.warn('[WA-AUTH] No se pudo leer el paquete de sesión, se prueba archivo por archivo:', e.message);
    }

    // Fallback: bajar archivo por archivo (en paralelo).
    const names = (await listFiles()).filter(
      (name) => name !== BOT_CONFIG_OBJECT && name !== ARCHIVE_OBJECT
    );
    if (!names.length) {
      console.log('[WA-AUTH] Todavía no hay sesión guardada en Supabase');
      return 0;
    }

    const restored = await downloadFilesPool(names, dir);
    console.log(
      `[WA-AUTH] Sesión restaurada desde Supabase en ${Date.now() - startedAt} ms: ${restored}/${names.length} archivo(s)`
    );

    // Dejar creado el paquete para que el próximo arranque sea instantáneo.
    if (restored > 0) await uploadArchive(dir);

    return restored;
  } catch (err) {
    console.error('[WA-AUTH] Error restaurando sesión:', err.message);
    return 0;
  }
}

function schedule() {
  if (!ENABLED || timer) return;
  timer = setTimeout(() => {
    timer = null;
    flush().catch((err) => console.error('[WA-AUTH] Error en flush:', err.message));
  }, DEBOUNCE_MS);
  if (timer.unref) timer.unref();
}

async function flush() {
  if (!ENABLED) return;
  if (busy) {
    schedule();
    return;
  }

  const entries = Array.from(pending.entries());
  const shouldArchive = archiveDirty && authDirForArchive;
  if (!entries.length && !shouldArchive) return;

  pending.clear();
  busy = true;

  try {
    for (let i = 0; i < entries.length; i += BATCH_SIZE) {
      const batch = entries.slice(i, i + BATCH_SIZE);
      await Promise.allSettled(
        batch.map(async ([name, filePath]) => {
          if (filePath === null) return deleteFile(name);
          const buffer = fs.readFileSync(filePath);
          return uploadFile(name, buffer);
        })
      );
    }

    // Actualizar el paquete único una vez que no quedan cambios pendientes.
    if (archiveDirty && authDirForArchive && pending.size === 0) {
      archiveDirty = false;
      const ok = await uploadArchive(authDirForArchive);
      if (!ok) archiveDirty = true;
    }
  } finally {
    busy = false;
    if (pending.size || archiveDirty) schedule();
  }
}

/** Encola la subida de un archivo local de la sesión. */
function trackFile(dir, name) {
  if (!ENABLED || !name) return;
  if (dir) authDirForArchive = dir;
  archiveDirty = true;
  pending.set(name, path.join(dir, name));
  schedule();
}

/** Encola el borrado remoto de un archivo de la sesión. */
function trackDelete(name) {
  if (!ENABLED || !name) return;
  archiveDirty = true;
  pending.set(name, null);
  schedule();
}

/** Sube ya lo pendiente (útil al cerrar o al terminar un login). */
async function flushNow() {
  if (timer) {
    clearTimeout(timer);
    timer = null;
  }
  await flush();
}

/** Borra toda la sesión remota (logout real / dispositivo desvinculado). */
async function clearRemoteAuth() {
  if (!ENABLED) return;
  pending.clear();
  archiveDirty = false;
  if (timer) {
    clearTimeout(timer);
    timer = null;
  }

  try {
    if (!(await ensureBucket())) return;
    const names = await listFiles();
    if (!names.length) return;

    for (let i = 0; i < names.length; i += BATCH_SIZE) {
      const batch = names.slice(i, i + BATCH_SIZE);
      await Promise.allSettled(batch.map((name) => deleteFile(name)));
    }
    console.log(`[WA-AUTH] Sesión remota eliminada (${names.length} archivo/s)`);
  } catch (err) {
    console.error('[WA-AUTH] Error borrando sesión remota:', err.message);
  }
}

/** Descarga la configuración persistente del bot desde Supabase Storage. */
async function downloadBotConfig() {
  if (!ENABLED) return null;
  if (!(await ensureBucket())) return null;
  try {
    const res = await fetchWithTimeout(objectUrl(BOT_CONFIG_OBJECT), {
      headers: headers(),
      cache: 'no-store'
    });
    const text = await res.text();
    if (res.status === 400 || res.status === 404) {
      // Supabase Storage devuelve 400/404 cuando el objeto todavía no existe.
      if (!text || /not[_\s-]?found|"statusCode"\s*:\s*"?404/i.test(text)) return null;
      throw new Error(`HTTP ${res.status} ${text.slice(0, 180)}`);
    }
    if (!res.ok) throw new Error(`HTTP ${res.status} ${text.slice(0, 180)}`);
    if (!text) return null;
    const data = JSON.parse(text);
    return data && typeof data === 'object' ? data : null;
  } catch (err) {
    console.error('[WA-AUTH] Error leyendo configuración remota:', err.message);
    return null;
  }
}

/** Guarda la configuración persistente del bot en Supabase Storage. */
async function uploadBotConfig(data) {
  if (!ENABLED) return false;
  if (!(await ensureBucket())) return false;
  try {
    const res = await fetchWithTimeout(objectUrl(BOT_CONFIG_OBJECT), {
      method: 'POST',
      headers: headers({
        'Content-Type': 'application/json',
        'x-upsert': 'true',
        'cache-control': 'no-cache'
      }),
      body: JSON.stringify(data || {})
    });
    if (!res.ok) throw new Error(`HTTP ${res.status} ${await res.text()}`);
    return true;
  } catch (err) {
    console.error('[WA-AUTH] Error guardando configuración remota:', err.message);
    return false;
  }
}

module.exports = {
  ENABLED,
  BUCKET,
  restoreAuthDir,
  trackFile,
  trackDelete,
  flushNow,
  clearRemoteAuth,
  downloadBotConfig,
  uploadBotConfig
};
