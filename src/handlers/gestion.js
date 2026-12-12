const crypto = require('crypto');
const { query, transaccion } = require('../db');
const { SELECT, conAlerta, suma, err, hoy, horaAhora, sumaMeses } = require('./pagos');
const pasarela = require('../pasarela');
const push = require('../push');
const reporte = require('../reporte');

const NOMBRES = { CREDITO: 'Tarjeta de crédito', DEBITO: 'Tarjeta de débito' };
const MES = /^\d{4}-(0[1-9]|1[0-2])$/;

const vistaMedio = (m) => ({ id: m.id, detalle: m.detalle, alias: m.alias, referencia: `•••• ${m.identificador}`, texto: `${NOMBRES[m.detalle]} •••• ${m.identificador} · ${m.alias}`, tarjeta: m.mp_tarjeta_id, cvv: m.cvv_largo || 3 });

const RECHAZOS = {
  cc_rejected_insufficient_amount: 'La tarjeta no tiene saldo suficiente.',
  cc_rejected_bad_filled_security_code: 'El código de seguridad (CVV) es incorrecto.',
  cc_rejected_bad_filled_date: 'La tarjeta está vencida o su fecha es incorrecta.',
  cc_rejected_bad_filled_other: 'Revisa los datos de la tarjeta.',
  cc_rejected_call_for_authorize: 'El banco pide autorizar el pago: comunícate con tu banco y vuelve a intentarlo.',
  cc_rejected_card_disabled: 'La tarjeta está desactivada: actívala con tu banco.',
  cc_rejected_high_risk: 'Mercado Pago rechazó el pago por seguridad. Prueba con otra tarjeta.',
  cc_rejected_max_attempts: 'Se superó el número de intentos permitidos. Prueba más tarde o con otra tarjeta.',
  cc_rejected_duplicated_payment: 'Mercado Pago detectó un pago duplicado.',
};

async function listarMedios() {
  const filas = await query("SELECT * FROM medios_pago WHERE tipo = 'TARJETA' AND mp_tarjeta_id IS NOT NULL ORDER BY id DESC");
  return { status: 200, json: { medios: filas.map(vistaMedio), pasarela: pasarela.configurada(), clave: process.env.MP_PUBLIC_KEY || null, correo: process.env.MP_CORREO_EMPRESA || null } };
}

async function crearMedio({ body, usuario }) {
  if (!pasarela.configurada()) return err(503, 'Mercado Pago aún no está configurado.');
  const token = String(body.token ?? '');
  if (!token) return err(400, 'Ingresa todos los datos de la tarjeta.');
  let c, t;
  try {
    c = await pasarela.cliente(process.env.MP_CORREO_EMPRESA);
    t = await pasarela.guardarTarjeta(c, token);
  } catch (e) {
    console.error('Mercado Pago:', e.message);
    return err(502, `Mercado Pago no guardó la tarjeta: ${e.message}`);
  }
  const tipo = t.payment_method && t.payment_method.payment_type_id;
  if (tipo !== 'debit_card' && tipo !== 'credit_card') {
    await pasarela.borrarTarjeta(c, t.id).catch(() => {});
    return err(400, 'Solo se aceptan tarjetas de crédito o débito.');
  }
  const datos = [tipo === 'debit_card' ? 'DEBITO' : 'CREDITO', String((t.cardholder && t.cardholder.name) || 'Tarjeta de la empresa').slice(0, 40), String(t.last_four_digits || '0000'), usuario.id, c, String(t.id), t.payment_method.id, t.issuer ? String(t.issuer.id) : null, (t.security_code && t.security_code.length) || 3];
  const [previa] = await query('SELECT id FROM medios_pago WHERE mp_tarjeta_id = $1', [String(t.id)]);
  const [m] = previa
    ? await query('UPDATE medios_pago SET detalle = $2, alias = $3, identificador = $4, mp_cliente_id = $5, metodo = $6, emisor = $7, cvv_largo = $8 WHERE id = $1 RETURNING *', [previa.id, datos[0], datos[1], datos[2], datos[4], datos[6], datos[7], datos[8]])
    : await query("INSERT INTO medios_pago (tipo, detalle, alias, identificador, creado_por, mp_cliente_id, mp_tarjeta_id, metodo, emisor, cvv_largo) VALUES ('TARJETA', $1, $2, $3, $4, $5, $6, $7, $8, $9) RETURNING *", datos);
  return { status: previa ? 200 : 201, json: vistaMedio(m) };
}

async function eliminarMedio({ params }) {
  const [m] = await query('SELECT id, mp_cliente_id, mp_tarjeta_id FROM medios_pago WHERE id = $1', [params.id]);
  if (!m) return err(404, 'Tarjeta no encontrada');
  if (m.mp_tarjeta_id && pasarela.configurada()) {
    try { await pasarela.borrarTarjeta(m.mp_cliente_id, m.mp_tarjeta_id); }
    catch (e) { if (e.status !== 404) { console.error('Mercado Pago:', e.message); return err(502, `Mercado Pago no eliminó la tarjeta: ${e.message}`); } }
  }
  return transaccion(async (cn) => {
    await cn.query('UPDATE pagos SET medio_pago_id = NULL WHERE medio_pago_id = $1', [m.id]);
    await cn.query('DELETE FROM medios_pago WHERE id = $1', [m.id]);
    return { status: 200, json: { ok: true } };
  });
}

async function pagarDirecto({ params, body, usuario }) {
  if (!pasarela.configurada()) return err(503, 'Mercado Pago aún no está configurado. Mientras tanto puedes registrar el pago con voucher.');
  const token = String(body.token ?? '');
  if (!token) return err(400, 'Ingresa el CVV de la tarjeta.', { cvv: 'Ingresa el CVV de la tarjeta' });
  const [medio] = await query("SELECT * FROM medios_pago WHERE id = $1 AND tipo = 'TARJETA' AND mp_tarjeta_id IS NOT NULL", [Number(body.medio_id) || 0]);
  if (!medio) return err(400, 'Selecciona una tarjeta registrada.', { medio_id: 'Selecciona una tarjeta registrada' });
  return transaccion(async (cn) => {
    const [p] = (await cn.query(`SELECT p.id, 'PAG-' || lpad(p.id::text, 4, '0') AS codigo, p.estado, p.congelado, p.concepto, p.entidad, p.razon_social, p.monto::float8 AS monto, c.nombre AS categoria
      FROM pagos p JOIN categorias c ON c.id = p.categoria_id WHERE p.id = $1 FOR UPDATE OF p`, [params.id])).rows;
    if (!p) return err(404, 'Pago no encontrado');
    if (p.categoria !== 'Proveedores') return err(409, 'Solo las deudas de proveedores se pueden pagar desde el sistema.');
    if (p.estado !== 'PENDIENTE') return err(409, 'Esta deuda ya está pagada.');
    if (p.congelado) return err(409, 'Este pago está congelado por el gerente. No se puede pagar hasta que lo descongele.');
    const referencia = `${p.codigo}-${crypto.randomBytes(4).toString('hex')}`;
    let r;
    try {
      r = await pasarela.crearPago({
        transaction_amount: p.monto, token, installments: 1, payment_method_id: medio.metodo, ...(medio.emisor ? { issuer_id: Number(medio.emisor) } : {}),
        payer: { type: 'customer', id: medio.mp_cliente_id }, description: `${p.codigo} · ${p.concepto} · ${p.razon_social || p.entidad}`.slice(0, 250),
        external_reference: referencia, statement_descriptor: 'CASTILLO', binary_mode: true,
      }, referencia);
    } catch (e) {
      console.error('Mercado Pago:', e.message);
      return err(502, `Mercado Pago no procesó el pago: ${e.message}. La deuda sigue pendiente.`);
    }
    if (!(r.status === 'approved' && r.currency_id === 'PEN' && Math.abs(Number(r.transaction_amount) - p.monto) < 0.005)) {
      return err(402, `Pago rechazado. ${RECHAZOS[r.status_detail] || `Mercado Pago no aprobó el pago (${r.status_detail || r.status}).`} La deuda sigue pendiente.`);
    }
    const tarjeta = `${NOMBRES[medio.detalle]} •••• ${medio.identificador}`;
    const fecha = hoy(); const hora = horaAhora();
    await cn.query(`UPDATE pagos SET estado = 'PAGADO', fecha_pago = $2, hora_pago = $3, comentario = $4, pagado_por = $5, metodo_pago = 'TARJETA', metodo_detalle = $6,
      medio_pago_id = $7, transaccion_id = $8, mora_pagada = 0 WHERE id = $1`, [p.id, fecha, hora, `Pago con ${tarjeta.toLowerCase()} en Mercado Pago (operación ${r.id})`, usuario.id, medio.detalle, medio.id, `MP-${r.id}`]);
    return { status: 200, json: { codigo: p.codigo, concepto: p.concepto, monto: p.monto, operacion: String(r.id), fecha_pago: fecha, hora_pago: hora, tarjeta } };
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

module.exports = { listarMedios, crearMedio, eliminarMedio, pagarDirecto, graficoAnual, graficoMes, enviarReporte, descargarReporte, claveAvisos, suscribirAvisos, quitarAvisos };
