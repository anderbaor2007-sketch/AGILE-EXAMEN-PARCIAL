const crypto = require('crypto');
const { query } = require('./db');

const b64 = (b) => Buffer.from(b).toString('base64url');
const HOSTS_PUSH = ['googleapis.com', 'mozilla.com', 'push.apple.com', 'windows.com'];

async function claves() {
  if (process.env.VAPID_PUBLIC && process.env.VAPID_PRIVATE) return { publica: process.env.VAPID_PUBLIC, privada: process.env.VAPID_PRIVATE };
  const leer = async () => Object.fromEntries((await query("SELECT clave, valor FROM ajustes WHERE clave IN ('vapid_publica','vapid_privada')")).map((f) => [f.clave, f.valor]));
  let a = await leer();
  if (!a.vapid_publica) {
    const par = crypto.generateKeyPairSync('ec', { namedCurve: 'prime256v1' });
    const jwk = par.privateKey.export({ format: 'jwk' });
    const publica = b64(Buffer.concat([Buffer.from([4]), Buffer.from(jwk.x, 'base64url'), Buffer.from(jwk.y, 'base64url')]));
    await query("INSERT INTO ajustes (clave, valor) VALUES ('vapid_publica', $1), ('vapid_privada', $2) ON CONFLICT DO NOTHING", [publica, jwk.d]);
    a = await leer();
  }
  return { publica: a.vapid_publica, privada: a.vapid_privada };
}

function jwtVapid(endpoint, k) {
  const pub = Buffer.from(k.publica, 'base64url');
  const llave = crypto.createPrivateKey({ key: { kty: 'EC', crv: 'P-256', x: b64(pub.subarray(1, 33)), y: b64(pub.subarray(33, 65)), d: k.privada }, format: 'jwk' });
  const cuerpo = `${b64(JSON.stringify({ typ: 'JWT', alg: 'ES256' }))}.${b64(JSON.stringify({ aud: new URL(endpoint).origin, exp: Math.floor(Date.now() / 1000) + 12 * 3600, sub: process.env.VAPID_SUBJECT || 'mailto:egresos@castillo.pe' }))}`;
  return `${cuerpo}.${b64(crypto.sign('sha256', Buffer.from(cuerpo), { key: llave, dsaEncoding: 'ieee-p1363' }))}`;
}

function cifrar(texto, sub) {
  const uaPublica = Buffer.from(sub.p256dh, 'base64url');
  const autenticacion = Buffer.from(sub.auth, 'base64url');
  const ecdh = crypto.createECDH('prime256v1');
  ecdh.generateKeys();
  const asPublica = ecdh.getPublicKey();
  const secreto = ecdh.computeSecret(uaPublica);
  const ikm = Buffer.from(crypto.hkdfSync('sha256', secreto, autenticacion, Buffer.concat([Buffer.from('WebPush: info\0'), uaPublica, asPublica]), 32));
  const sal = crypto.randomBytes(16);
  const cek = Buffer.from(crypto.hkdfSync('sha256', ikm, sal, Buffer.from('Content-Encoding: aes128gcm\0'), 16));
  const nonce = Buffer.from(crypto.hkdfSync('sha256', ikm, sal, Buffer.from('Content-Encoding: nonce\0'), 12));
  const cifrador = crypto.createCipheriv('aes-128-gcm', cek, nonce);
  const datos = Buffer.concat([cifrador.update(Buffer.concat([Buffer.from(texto), Buffer.from([2])])), cifrador.final(), cifrador.getAuthTag()]);
  const cabecera = Buffer.alloc(21);
  sal.copy(cabecera, 0);
  cabecera.writeUInt32BE(4096, 16);
  cabecera[20] = asPublica.length;
  return Buffer.concat([cabecera, asPublica, datos]);
}

function endpointValido(endpoint) {
  try {
    const u = new URL(endpoint);
    return u.protocol === 'https:' && HOSTS_PUSH.some((h) => u.hostname === h || u.hostname.endsWith(`.${h}`));
  } catch { return false; }
}

async function enviar(sub, mensaje) {
  const k = await claves();
  const r = await fetch(sub.endpoint, {
    method: 'POST',
    headers: { 'Content-Encoding': 'aes128gcm', 'Content-Type': 'application/octet-stream', TTL: '86400', Urgency: 'high', Authorization: `vapid t=${jwtVapid(sub.endpoint, k)}, k=${k.publica}` },
    body: cifrar(JSON.stringify(mensaje), sub),
  });
  if (r.status === 404 || r.status === 410) await query('DELETE FROM suscripciones_push WHERE endpoint = $1', [sub.endpoint]);
  return r.status;
}

async function difundir(mensaje) {
  const subs = await query('SELECT endpoint, p256dh, auth FROM suscripciones_push');
  const res = await Promise.allSettled(subs.map((s) => enviar(s, mensaje)));
  return res.filter((x) => x.status === 'fulfilled' && x.value >= 200 && x.value < 300).length;
}

const soles = (n) => `S/ ${Number(n).toLocaleString('es-PE', { minimumFractionDigits: 2, maximumFractionDigits: 2 })}`;

async function vencenEnFecha(fecha, ids = null) {
  const filas = await query(`SELECT id, concepto, entidad, monto::float8 AS monto FROM pagos WHERE estado = 'PENDIENTE' AND NOT congelado AND fecha_vencimiento = $1 ORDER BY id`, [fecha]);
  return ids ? filas.filter((f) => ids.includes(f.id)) : filas;
}

function notificarVencimientos(filas) {
  const n = filas.length;
  const lista = filas.slice(0, 3).map((f) => `${f.concepto} · ${f.entidad}`).join(', ');
  return difundir({
    titulo: n === 1 ? 'Hoy vence 1 deuda' : `Hoy vencen ${n} deudas`,
    cuerpo: `${lista}${n > 3 ? ` y ${n - 3} más` : ''}. Total: ${soles(filas.reduce((t, f) => t + f.monto, 0))}`,
    tag: `vence-${Date.now()}`,
    url: '/',
  });
}

async function publica() { return (await claves()).publica; }

async function suscribir(usuarioId, sub) {
  const ok = sub && endpointValido(sub.endpoint) && sub.keys
    && Buffer.from(String(sub.keys.p256dh), 'base64url').length === 65 && Buffer.from(String(sub.keys.auth), 'base64url').length === 16;
  if (!ok) return false;
  await query(`INSERT INTO suscripciones_push (usuario_id, endpoint, p256dh, auth) VALUES ($1,$2,$3,$4)
    ON CONFLICT (endpoint) DO UPDATE SET usuario_id = EXCLUDED.usuario_id, p256dh = EXCLUDED.p256dh, auth = EXCLUDED.auth`, [usuarioId, sub.endpoint, sub.keys.p256dh, sub.keys.auth]);
  return true;
}

const desuscribir = (endpoint) => query('DELETE FROM suscripciones_push WHERE endpoint = $1', [String(endpoint || '')]);

module.exports = { publica, suscribir, desuscribir, vencenEnFecha, notificarVencimientos, difundir, enviar, cifrar, jwtVapid, claves, endpointValido };
