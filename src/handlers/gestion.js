const crypto = require('crypto');
const { query, transaccion } = require('../db');
const { SELECT, conAlerta, suma, err, hoy, horaAhora, sumaMeses } = require('./pagos');
const pasarela = require('../pasarela');
const push = require('../push');
const reporte = require('../reporte');

const NOMBRES = { CREDITO: 'Tarjeta de crédito', DEBITO: 'Tarjeta de débito' };
const MES = /^\d{4}-(0[1-9]|1[0-2])$/;
const LIMITE_RECARGA = 500000;

const vistaMedio = (m) => ({ id: m.id, tipo: m.tipo, detalle: m.detalle, alias: m.alias, activo: m.activo, referencia: `•••• ${m.identificador}`, texto: `${NOMBRES[m.detalle]} · ${m.alias}` });

const RECHAZOS = {
  cc_rejected_insufficient_amount: 'La tarjeta no tiene saldo suficiente.',
  cc_rejected_bad_filled_security_code: 'El código de seguridad (CVV) es incorrecto.',
  cc_rejected_bad_filled_date: 'La fecha de vencimiento es incorrecta.',
  cc_rejected_bad_filled_card_number: 'El número de la tarjeta es incorrecto.',
  cc_rejected_bad_filled_other: 'Revisa los datos de la tarjeta.',
  cc_rejected_call_for_authorize: 'El banco pide autorizar el pago: comunícate con tu banco y vuelve a intentarlo.',
  cc_rejected_card_disabled: 'La tarjeta está desactivada: actívala con tu banco.',
  cc_rejected_high_risk: 'Mercado Pago rechazó el pago por seguridad. Prueba con otra tarjeta.',
  cc_rejected_max_attempts: 'Se superó el número de intentos permitidos. Prueba con otra tarjeta.',
};

async function listarMedios() {
  const filas = await query("SELECT id, tipo, detalle, alias, identificador, activo FROM medios_pago WHERE tipo = 'TARJETA' ORDER BY id DESC");
  return { status: 200, json: { medios: filas.map(vistaMedio) } };
}

async function eliminarMedio({ params }) {
  return transaccion(async (cn) => {
    await cn.query('UPDATE pagos SET medio_pago_id = NULL WHERE medio_pago_id = $1', [params.id]);
    await cn.query('UPDATE fondo SET medio_pago_id = NULL WHERE medio_pago_id = $1', [params.id]);
    const { rows } = await cn.query('DELETE FROM medios_pago WHERE id = $1 RETURNING id', [params.id]);
    return rows.length ? { status: 200, json: { ok: true } } : err(404, 'Medio de pago no encontrado');
  });
}

const SALDO = "SELECT COALESCE(SUM(CASE WHEN tipo = 'RECARGA' THEN monto ELSE -monto END), 0)::float8 AS saldo FROM fondo WHERE estado = 'APROBADO'";
const saldoFondo = async (cn) => (cn ? (await cn.query(SALDO)).rows : await query(SALDO))[0].saldo;

async function verFondo({ usuario }) {
  const saldo = await saldoFondo();
  if (usuario.rol !== 'GERENTE') return { status: 200, json: { saldo } };
  const movimientos = await query(`SELECT f.id, f.tipo, f.monto::float8 AS monto, f.estado, f.mp_pago_id, f.tarjeta, to_char(f.creado_en AT TIME ZONE 'America/Lima', 'YYYY-MM-DD HH24:MI') AS fecha,
    CASE WHEN f.pago_id IS NULL THEN NULL ELSE 'PAG-' || lpad(f.pago_id::text, 4, '0') END AS deuda, p.concepto
    FROM fondo f LEFT JOIN pagos p ON p.id = f.pago_id WHERE f.estado <> 'CREADO' ORDER BY f.id DESC LIMIT 30`);
  return { status: 200, json: { saldo, pasarela: pasarela.configurada(), clave: process.env.MP_PUBLIC_KEY || null, correo: process.env.MP_CORREO_EMPRESA || null, movimientos } };
}

async function recargarFondo({ body, usuario }) {
  const texto = String(body.monto ?? '').trim();
  const monto = Number(texto);
  if (!/^\d+(\.\d{1,2})?$/.test(texto) || monto < 1 || monto > LIMITE_RECARGA) return err(400, 'Corrige el monto', { monto: `Ingresa un monto entre S/ 1 y S/ ${LIMITE_RECARGA.toLocaleString('es-PE')} (máx. 2 decimales)` });
  if (!pasarela.configurada()) return err(503, 'Mercado Pago aún no está configurado.');
  const token = String(body.token ?? ''); const metodo = String(body.payment_method_id ?? '');
  if (!token || !metodo) return err(400, 'Ingresa todos los datos de la tarjeta.');
  const payer = body.payer || {};
  const ident = payer.identification && payer.identification.type && payer.identification.number ? { type: String(payer.identification.type), number: String(payer.identification.number) } : undefined;
  const referencia = `REC-${crypto.randomBytes(5).toString('hex')}`;
  const [f] = await query("INSERT INTO fondo (tipo, monto, estado, referencia, usuario_id) VALUES ('RECARGA', $1, 'CREADO', $2, $3) RETURNING id", [monto, referencia, usuario.id]);
  let r;
  try {
    r = await pasarela.crearPago({
      transaction_amount: monto, token, installments: 1, payment_method_id: metodo, ...(body.issuer_id ? { issuer_id: Number(body.issuer_id) } : {}),
      description: 'Recarga del fondo para pagos a proveedores', external_reference: referencia, statement_descriptor: 'CASTILLO', binary_mode: true,
      payer: { email: String(payer.email || process.env.MP_CORREO_EMPRESA || ''), ...(ident ? { identification: ident } : {}) },
    }, referencia);
  } catch (e) {
    await query("UPDATE fondo SET estado = 'ERROR' WHERE id = $1", [f.id]);
    console.error('Mercado Pago:', e.message);
    return err(502, `Mercado Pago no procesó la recarga: ${e.message}`);
  }
  const aprobado = r.status === 'approved' && r.currency_id === 'PEN' && Math.abs(Number(r.transaction_amount) - monto) < 0.005;
  if (!aprobado) {
    await query("UPDATE fondo SET estado = 'RECHAZADO', mp_pago_id = $2 WHERE id = $1", [f.id, r.id ? String(r.id) : null]);
    return err(402, `Recarga rechazada. ${RECHAZOS[r.status_detail] || `Mercado Pago no aprobó el pago (${r.status_detail || r.status}).`}`);
  }
  const detalle = r.payment_type_id === 'debit_card' ? 'DEBITO' : 'CREDITO';
  const ultimos = String((r.card && r.card.last_four_digits) || '0000');
  const titular = String((r.card && r.card.cardholder && r.card.cardholder.name) || 'Tarjeta de la empresa').slice(0, 40);
  return transaccion(async (cn) => {
    let [m] = (await cn.query("SELECT id FROM medios_pago WHERE tipo = 'TARJETA' AND detalle = $1 AND identificador = $2", [detalle, ultimos])).rows;
    if (!m) [m] = (await cn.query("INSERT INTO medios_pago (tipo, detalle, alias, identificador, creado_por) VALUES ('TARJETA', $1, $2, $3, $4) RETURNING id", [detalle, titular, ultimos, usuario.id])).rows;
    const tarjeta = `${NOMBRES[detalle]} •••• ${ultimos}`;
    await cn.query("UPDATE fondo SET estado = 'APROBADO', mp_pago_id = $2, medio_pago_id = $3, tarjeta = $4, detalle = $5 WHERE id = $1", [f.id, String(r.id), m.id, tarjeta, detalle]);
    return { status: 200, json: { estado: 'APROBADO', monto, operacion: String(r.id), tarjeta, saldo: await saldoFondo(cn) } };
  });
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
    const [t] = (await cn.query("SELECT medio_pago_id, tarjeta, detalle FROM fondo WHERE tipo = 'RECARGA' AND estado = 'APROBADO' ORDER BY id DESC LIMIT 1")).rows;
    const [mov] = (await cn.query("INSERT INTO fondo (tipo, monto, estado, medio_pago_id, tarjeta, detalle, pago_id, usuario_id) VALUES ('PAGO', $1, 'APROBADO', $2, $3, $4, $5, $6) RETURNING id", [p.monto, t.medio_pago_id, t.tarjeta, t.detalle, p.id, usuario.id])).rows;
    const transaccion_id = `FONDO-${String(mov.id).padStart(5, '0')}`;
    const fecha = hoy(); const hora = horaAhora();
    await cn.query(`UPDATE pagos SET estado = 'PAGADO', fecha_pago = $2, hora_pago = $3, comentario = $4, pagado_por = $5, metodo_pago = 'TARJETA', metodo_detalle = $6,
      medio_pago_id = $7, transaccion_id = $8, mora_pagada = 0 WHERE id = $1`, [p.id, fecha, hora, `Pago directo con el fondo de la ${t.tarjeta || 'tarjeta de la empresa'}`, usuario.id, t.detalle, t.medio_pago_id, transaccion_id]);
    return { status: 200, json: { codigo: p.codigo, concepto: p.concepto, monto: p.monto, transaccion: transaccion_id, fecha_pago: fecha, hora_pago: hora, saldo: Math.round((saldo - p.monto) * 100) / 100, tarjeta: t.tarjeta } };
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

module.exports = { listarMedios, eliminarMedio, verFondo, recargarFondo, pagarDirecto, graficoAnual, graficoMes, enviarReporte, descargarReporte, claveAvisos, suscribirAvisos, quitarAvisos };
