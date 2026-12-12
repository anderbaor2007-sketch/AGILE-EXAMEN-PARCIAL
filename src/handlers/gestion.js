const crypto = require('crypto');
const { query, transaccion } = require('../db');
const { SELECT, conAlerta, suma, err, hoy, horaAhora, sumaMeses } = require('./pagos');
const pasarela = require('../pasarela');
const push = require('../push');
const reporte = require('../reporte');

const NOMBRES = { CREDITO: 'Tarjeta de crédito', DEBITO: 'Tarjeta de débito' };
const ALIAS = /^[\p{L}\p{N}][\p{L}\p{N} .\-]{1,38}[\p{L}\p{N}]$/u;
const MES = /^\d{4}-(0[1-9]|1[0-2])$/;
const LIMITE_RECARGA = 500000;

const vistaMedio = (m) => ({ id: m.id, tipo: m.tipo, detalle: m.detalle, alias: m.alias, activo: m.activo, referencia: `•••• ${m.identificador}`, texto: `${NOMBRES[m.detalle]} · ${m.alias}` });

async function listarMedios({ usuario }) {
  const filas = await query(`SELECT id, tipo, detalle, alias, identificador, activo FROM medios_pago WHERE tipo = 'TARJETA' ${usuario.rol === 'GERENTE' ? '' : 'AND activo'} ORDER BY activo DESC, id`);
  return { status: 200, json: { medios: filas.map(vistaMedio) } };
}

async function crearMedio({ body, usuario }) {
  const campos = {};
  const detalle = String(body.detalle ?? '').trim();
  const alias = String(body.alias ?? '').trim().replace(/ {2,}/g, ' ');
  const identificador = String(body.identificador ?? '').trim();
  if (!NOMBRES[detalle]) campos.detalle = 'Selecciona crédito o débito';
  if (!alias) campos.alias = 'Ingresa un nombre para identificar este medio';
  else if (!ALIAS.test(alias)) campos.alias = 'El nombre debe tener entre 3 y 40 caracteres (letras, números, espacios, punto y guion)';
  if (!/^\d{4}$/.test(identificador)) campos.identificador = 'Ingresa solo los últimos 4 dígitos de la tarjeta';
  if (Object.keys(campos).length) return err(400, 'Corrige los campos indicados', campos);
  const [dup] = await query('SELECT id FROM medios_pago WHERE activo AND tipo = $1 AND detalle = $2 AND identificador = $3', ['TARJETA', detalle, identificador]);
  if (dup) return err(409, 'Ese medio de pago ya está configurado.', { identificador: 'Ya existe un medio activo con estos datos' });
  const [m] = await query('INSERT INTO medios_pago (tipo, detalle, alias, identificador, creado_por) VALUES ($1,$2,$3,$4,$5) RETURNING id, tipo, detalle, alias, identificador, activo', ['TARJETA', detalle, alias, identificador, usuario.id]);
  return { status: 201, json: vistaMedio(m) };
}

const cambiarActivo = (activo) => async ({ params }) => {
  const [m] = await query('UPDATE medios_pago SET activo = $2 WHERE id = $1 AND activo <> $2 RETURNING id', [params.id, activo]);
  if (m) return { status: 200, json: { ok: true } };
  const [existe] = await query('SELECT id FROM medios_pago WHERE id = $1', [params.id]);
  return existe ? err(409, activo ? 'Este medio ya está activo.' : 'Este medio ya está desactivado.') : err(404, 'Medio de pago no encontrado');
};

const SALDO = "SELECT COALESCE(SUM(CASE WHEN tipo = 'RECARGA' THEN monto ELSE -monto END), 0)::float8 AS saldo FROM fondo WHERE estado = 'APROBADO'";
const saldoFondo = async (cn) => (cn ? (await cn.query(SALDO)).rows : await query(SALDO))[0].saldo;

async function verFondo({ usuario }) {
  const saldo = await saldoFondo();
  if (usuario.rol !== 'GERENTE') return { status: 200, json: { saldo } };
  const movimientos = await query(`SELECT f.id, f.tipo, f.monto::float8 AS monto, f.estado, f.mp_pago_id, to_char(f.creado_en AT TIME ZONE 'America/Lima', 'YYYY-MM-DD HH24:MI') AS fecha,
    m.alias AS tarjeta, CASE WHEN f.pago_id IS NULL THEN NULL ELSE 'PAG-' || lpad(f.pago_id::text, 4, '0') END AS deuda, p.concepto
    FROM fondo f LEFT JOIN medios_pago m ON m.id = f.medio_pago_id LEFT JOIN pagos p ON p.id = f.pago_id
    WHERE f.estado <> 'CREADO' OR f.creado_en > now() - interval '1 hour' ORDER BY f.id DESC LIMIT 30`);
  return { status: 200, json: { saldo, pasarela: pasarela.configurada(), movimientos } };
}

async function recargarFondo({ body, usuario, headers }) {
  const campos = {};
  const texto = String(body.monto ?? '').trim();
  const monto = Number(texto);
  if (!/^\d+(\.\d{1,2})?$/.test(texto) || monto < 1 || monto > LIMITE_RECARGA) campos.monto = `Ingresa un monto entre S/ 1 y S/ ${LIMITE_RECARGA.toLocaleString('es-PE')} (máx. 2 decimales)`;
  const medioId = Number(body.medio_id);
  const [medio] = Number.isInteger(medioId) && medioId > 0 ? await query("SELECT id, detalle, alias FROM medios_pago WHERE id = $1 AND activo AND tipo = 'TARJETA'", [medioId]) : [];
  if (!medio) campos.medio_id = 'Selecciona una tarjeta activa';
  if (Object.keys(campos).length) return err(400, 'Corrige los campos indicados', campos);
  if (!pasarela.configurada()) return err(503, 'Mercado Pago aún no está configurado.');
  const referencia = `REC-${crypto.randomBytes(5).toString('hex')}`;
  const [r] = await query("INSERT INTO fondo (tipo, monto, estado, referencia, medio_pago_id, usuario_id) VALUES ('RECARGA', $1, 'CREADO', $2, $3, $4) RETURNING id", [monto, referencia, medio.id, usuario.id]);
  try {
    const pref = await pasarela.crearPreferencia({ monto, titulo: 'Recarga del fondo para pagos a proveedores', referencia, medio, base: pasarela.urlBase(headers) });
    return { status: 200, json: { ok: true, url: pref.url, referencia } };
  } catch (e) {
    await query("UPDATE fondo SET estado = 'ERROR' WHERE id = $1", [r.id]);
    console.error('Mercado Pago:', e.message);
    return err(502, `No fue posible iniciar la recarga en Mercado Pago: ${e.message}`);
  }
}

async function aplicarRecarga(referencia, mp) {
  return transaccion(async (cn) => {
    const [f] = (await cn.query("SELECT * FROM fondo WHERE referencia = $1 AND tipo = 'RECARGA' FOR UPDATE", [referencia])).rows;
    if (!f) return null;
    const vista = async (estado) => ({ estado, monto: Number(f.monto), operacion: f.mp_pago_id || (mp.id ? String(mp.id) : null), saldo: await saldoFondo(cn) });
    if (f.estado === 'APROBADO') return vista('APROBADO');
    if (mp.status === 'approved' && mp.currency_id === 'PEN' && Math.abs(Number(mp.transaction_amount) - Number(f.monto)) < 0.005) {
      await cn.query("UPDATE fondo SET estado = 'APROBADO', mp_pago_id = $2 WHERE id = $1", [f.id, String(mp.id)]);
      return vista('APROBADO');
    }
    if (mp.status === 'rejected' || mp.status === 'cancelled') {
      await cn.query("UPDATE fondo SET estado = 'RECHAZADO', mp_pago_id = $2 WHERE id = $1 AND estado = 'CREADO'", [f.id, String(mp.id)]);
      return vista('RECHAZADO');
    }
    return vista('PENDIENTE');
  });
}

async function consultarRecarga(referencia) {
  const pagos = await pasarela.buscarPagos(referencia);
  const elegido = pagos.find((x) => x.status === 'approved') || pagos.find((x) => x.status === 'rejected' || x.status === 'cancelled') || pagos[0];
  return aplicarRecarga(referencia, elegido || { status: 'pending' });
}

async function confirmarRecarga({ body }) {
  const referencia = String(body.referencia ?? '');
  const [f] = await query("SELECT id FROM fondo WHERE referencia = $1 AND tipo = 'RECARGA'", [referencia]);
  if (!f) return err(404, 'No se encontró la recarga a confirmar.');
  try {
    return { status: 200, json: await consultarRecarga(referencia) };
  } catch (e) {
    console.error('Mercado Pago:', e.message);
    return err(502, 'No fue posible confirmar la recarga con Mercado Pago. Se confirmará sola en unos minutos.');
  }
}

async function webhookMp({ query: qs, body }) {
  const tema = body.type || body.topic || qs.get('type') || qs.get('topic');
  const id = (body.data && body.data.id) || qs.get('data.id') || qs.get('id');
  if (tema !== 'payment' || !id) return { status: 200, json: { ok: true } };
  try {
    const mp = await pasarela.obtenerPago(id);
    if (mp.external_reference) await aplicarRecarga(mp.external_reference, mp);
    return { status: 200, json: { ok: true } };
  } catch (e) {
    if (e.status === 404) return { status: 200, json: { ok: true } };
    console.error('Webhook Mercado Pago:', e.message);
    return { status: 502, json: { error: 'No procesado' } };
  }
}

async function pagarDirecto({ params, usuario }) {
  return transaccion(async (cn) => {
    await cn.query('SELECT pg_advisory_xact_lock(7301)');
    const [p] = (await cn.query(`SELECT p.id, 'PAG-' || lpad(p.id::text, 4, '0') AS codigo, p.estado, p.congelado, p.concepto, p.monto::float8 AS monto, c.nombre AS categoria
      FROM pagos p JOIN categorias c ON c.id = p.categoria_id WHERE p.id = $1 FOR UPDATE OF p`, [params.id])).rows;
    if (!p) return err(404, 'Pago no encontrado');
    if (p.categoria !== 'Proveedores') return err(409, 'Solo las deudas de proveedores se pueden pagar desde el sistema.');
    if (p.estado !== 'PENDIENTE') return err(409, 'Esta deuda ya está pagada.');
    if (p.congelado) return err(409, 'Este pago está congelado por el gerente. No se puede pagar hasta que lo descongele.');
    const saldo = await saldoFondo(cn);
    if (saldo + 0.005 < p.monto) return err(409, `Saldo insuficiente: el fondo tiene S/ ${saldo.toFixed(2)} y la deuda es de S/ ${p.monto.toFixed(2)}. Pide al gerente que recargue el fondo.`);
    const [m] = (await cn.query("SELECT m.id, m.detalle, m.alias FROM fondo f JOIN medios_pago m ON m.id = f.medio_pago_id WHERE f.tipo = 'RECARGA' AND f.estado = 'APROBADO' ORDER BY f.id DESC LIMIT 1")).rows;
    if (!m) return err(409, 'El fondo no tiene una recarga aprobada.');
    const [mov] = (await cn.query("INSERT INTO fondo (tipo, monto, estado, medio_pago_id, pago_id, usuario_id) VALUES ('PAGO', $1, 'APROBADO', $2, $3, $4) RETURNING id", [p.monto, m.id, p.id, usuario.id])).rows;
    const transaccion_id = `FONDO-${String(mov.id).padStart(5, '0')}`;
    const fecha = hoy(); const hora = horaAhora();
    await cn.query(`UPDATE pagos SET estado = 'PAGADO', fecha_pago = $2, hora_pago = $3, comentario = $4, pagado_por = $5, metodo_pago = 'TARJETA', metodo_detalle = $6,
      medio_pago_id = $7, transaccion_id = $8, mora_pagada = 0 WHERE id = $1`, [p.id, fecha, hora, `Pago directo con el fondo de la tarjeta ${m.alias}`, usuario.id, m.detalle, m.id, transaccion_id]);
    return { status: 200, json: { codigo: p.codigo, concepto: p.concepto, monto: p.monto, transaccion: transaccion_id, fecha_pago: fecha, hora_pago: hora, saldo: Math.round((saldo - p.monto) * 100) / 100 } };
  });
}

async function graficoAnual() {
  const hasta = hoy().slice(0, 7);
  const desde = sumaMeses(`${hasta}-01`, -11).slice(0, 7);
  const filas = (await query(`${SELECT} WHERE left(p.fecha_vencimiento,7) BETWEEN $1 AND $2`, [desde, hasta])).map(conAlerta);
  const meses = Array.from({ length: 12 }, (_, i) => {
    const mes = sumaMeses(`${desde}-01`, i).slice(0, 7);
    const del = filas.filter((p) => p.fecha_vencimiento.slice(0, 7) === mes);
    const pagado = suma(del.filter((p) => p.estado === 'PAGADO'));
    const total = suma(del);
    return { mes, n: del.length, total, pagado, pendiente: Math.round((total - pagado) * 100) / 100 };
  });
  return { status: 200, json: { desde, hasta, meses, total: suma(filas) } };
}

async function graficoMes({ query: qs }) {
  const mes = qs.get('mes');
  if (!MES.test(mes || '')) return err(400, 'Mes inválido (AAAA-MM)');
  const pagos = (await query(`${SELECT} WHERE left(p.fecha_vencimiento,7) = $1 ORDER BY p.fecha_vencimiento, p.id`, [mes])).map(conAlerta);
  const pagados = pagos.filter((p) => p.estado === 'PAGADO');
  const categorias = {};
  for (const p of pagos) categorias[p.categoria] = Math.round(((categorias[p.categoria] || 0) + p.total) * 100) / 100;
  return { status: 200, json: { mes, pagos, categorias, resumen: { n: pagos.length, total: suma(pagos), pagado: suma(pagados), pendiente: suma(pagos.filter((p) => p.estado !== 'PAGADO')) } } };
}

async function enviarReporte({ body }) {
  const mes = String(body.mes || hoy().slice(0, 7));
  if (!MES.test(mes)) return err(400, 'Mes inválido (AAAA-MM)', { mes: 'Selecciona un mes válido' });
  try {
    const r = await reporte.enviar(mes);
    return { status: 200, json: { ok: true, mes, para: r.para, deudas: r.resumen.total.n } };
  } catch (e) {
    if (e.sinConfigurar) return err(503, e.message);
    console.error('Reporte mensual:', e.message);
    return err(502, 'No fue posible enviar el correo. Intenta de nuevo o descarga el PDF.');
  }
}

async function descargarReporte({ query: qs }) {
  const mes = qs.get('mes') || hoy().slice(0, 7);
  if (!MES.test(mes)) return err(400, 'Mes inválido (AAAA-MM)');
  const g = await reporte.generar(mes);
  return { status: 200, buffer: g.buffer, tipo: 'application/pdf', nombre: g.nombre, descargar: qs.get('ver') !== '1' };
}

async function claveAvisos() { return { status: 200, json: { clave: await push.publica() } }; }

async function suscribirAvisos({ body, usuario }) {
  return (await push.suscribir(usuario.id, body.suscripcion)) ? { status: 200, json: { ok: true } } : err(400, 'La suscripción del dispositivo no es válida.');
}

async function quitarAvisos({ body }) {
  await push.desuscribir(body.endpoint);
  return { status: 200, json: { ok: true } };
}

module.exports = { listarMedios, crearMedio, activarMedio: cambiarActivo(true), desactivarMedio: cambiarActivo(false), verFondo, recargarFondo, confirmarRecarga, pagarDirecto, webhookMp, graficoAnual, graficoMes, enviarReporte, descargarReporte, claveAvisos, suscribirAvisos, quitarAvisos };
