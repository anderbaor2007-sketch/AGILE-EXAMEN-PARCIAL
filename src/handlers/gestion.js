const crypto = require('crypto');
const { query, transaccion } = require('../db');
const { SELECT, conAlerta, suma, err, hoy, horaAhora, sumaMeses } = require('./pagos');
const pasarela = require('../pasarela');
const push = require('../push');
const reporte = require('../reporte');

const DETALLES = { BILLETERA: ['PLIN', 'YAPE', 'AGORA'], TARJETA: ['CREDITO', 'DEBITO'] };
const NOMBRES = { PLIN: 'Plin', YAPE: 'Yape', AGORA: 'Agora', CREDITO: 'Tarjeta de crédito', DEBITO: 'Tarjeta de débito' };
const PAGABLES = ['Proveedores', 'Servicios'];
const ALIAS = /^[\p{L}\p{N}][\p{L}\p{N} .\-]{1,38}[\p{L}\p{N}]$/u;
const MES = /^\d{4}-(0[1-9]|1[0-2])$/;

const mascara = (m) => (m.tipo === 'BILLETERA' ? `•••••••${m.identificador.slice(-2)}` : `•••• ${m.identificador}`);
const vistaMedio = (m) => ({ id: m.id, tipo: m.tipo, detalle: m.detalle, alias: m.alias, activo: m.activo, referencia: mascara(m), texto: `${NOMBRES[m.detalle]} · ${m.alias}` });

async function listarMedios({ usuario }) {
  const filas = await query(`SELECT id, tipo, detalle, alias, identificador, activo FROM medios_pago ${usuario.rol === 'GERENTE' ? '' : 'WHERE activo'} ORDER BY activo DESC, id`);
  return { status: 200, json: { medios: filas.map(vistaMedio), pasarela: pasarela.configurada() } };
}

async function crearMedio({ body, usuario }) {
  const campos = {};
  const tipo = String(body.tipo ?? '').trim();
  const detalle = String(body.detalle ?? '').trim();
  const alias = String(body.alias ?? '').trim().replace(/ {2,}/g, ' ');
  const identificador = String(body.identificador ?? '').trim();
  if (!DETALLES[tipo]) campos.tipo = 'Selecciona billetera digital o tarjeta';
  else if (!DETALLES[tipo].includes(detalle)) campos.detalle = tipo === 'BILLETERA' ? 'Selecciona Plin, Yape o Agora' : 'Selecciona crédito o débito';
  if (!alias) campos.alias = 'Ingresa un nombre para identificar este medio';
  else if (!ALIAS.test(alias)) campos.alias = 'El nombre debe tener entre 3 y 40 caracteres (letras, números, espacios, punto y guion)';
  if (tipo === 'BILLETERA' && !/^9\d{8}$/.test(identificador)) campos.identificador = 'Ingresa el celular de la billetera: 9 dígitos y empieza con 9';
  if (tipo === 'TARJETA' && !/^\d{4}$/.test(identificador)) campos.identificador = 'Ingresa solo los últimos 4 dígitos de la tarjeta';
  if (Object.keys(campos).length) return err(400, 'Corrige los campos indicados', campos);
  const [dup] = await query('SELECT id FROM medios_pago WHERE activo AND tipo = $1 AND detalle = $2 AND identificador = $3', [tipo, detalle, identificador]);
  if (dup) return err(409, 'Ese medio de pago ya está configurado.', { identificador: 'Ya existe un medio activo con estos datos' });
  const [m] = await query('INSERT INTO medios_pago (tipo, detalle, alias, identificador, creado_por) VALUES ($1,$2,$3,$4,$5) RETURNING id, tipo, detalle, alias, identificador, activo', [tipo, detalle, alias, identificador, usuario.id]);
  return { status: 201, json: vistaMedio(m) };
}

const cambiarActivo = (activo) => async ({ params }) => {
  const [m] = await query('UPDATE medios_pago SET activo = $2 WHERE id = $1 AND activo <> $2 RETURNING id', [params.id, activo]);
  if (m) return { status: 200, json: { ok: true } };
  const [existe] = await query('SELECT id FROM medios_pago WHERE id = $1', [params.id]);
  return existe ? err(409, activo ? 'Este medio ya está activo.' : 'Este medio ya está desactivado.') : err(404, 'Medio de pago no encontrado');
};

async function aplicarCobro(referencia, mp) {
  return transaccion(async (cn) => {
    const [c] = (await cn.query('SELECT * FROM cobros_mp WHERE referencia = $1 FOR UPDATE', [referencia])).rows;
    if (!c) return null;
    const [p] = (await cn.query(`SELECT p.id, 'PAG-' || lpad(p.id::text, 4, '0') AS codigo, p.estado, p.concepto, p.monto::float8 AS monto, p.transaccion_id FROM pagos p WHERE p.id = $1 FOR UPDATE`, [c.pago_id])).rows;
    const vista = (estado, extra = {}) => ({ estado, codigo: p.codigo, concepto: p.concepto, monto: p.monto, ...extra });
    if (c.estado === 'APROBADO') return vista('PAGADO', { transaccion: p.transaccion_id });
    if (mp.status === 'approved' && mp.currency_id === 'PEN' && Math.abs(Number(mp.transaction_amount) - Number(c.monto)) < 0.005) {
      const transaccion_id = `MP-${mp.id}`;
      const fecha = hoy(); const hora = horaAhora();
      if (p.estado === 'PENDIENTE') {
        const [m] = c.medio_pago_id ? (await cn.query('SELECT tipo, detalle, alias FROM medios_pago WHERE id = $1', [c.medio_pago_id])).rows : [];
        await cn.query(`UPDATE pagos SET estado = 'PAGADO', fecha_pago = $2, hora_pago = $3, comentario = $4, pagado_por = $5, metodo_pago = $6, metodo_detalle = $7,
          medio_pago_id = $8, transaccion_id = $9, mora_pagada = 0 WHERE id = $1`,
          [p.id, fecha, hora, `Pago directo con Mercado Pago${m ? ` (${m.alias})` : ''}`, c.usuario_id, m ? m.tipo : 'TARJETA', m ? m.detalle : 'CREDITO', c.medio_pago_id, transaccion_id]);
      }
      await cn.query("UPDATE cobros_mp SET estado = 'APROBADO', mp_pago_id = $2 WHERE id = $1", [c.id, String(mp.id)]);
      return vista('PAGADO', { transaccion: p.estado === 'PENDIENTE' ? transaccion_id : p.transaccion_id, fecha_pago: fecha, hora_pago: hora });
    }
    if (mp.status === 'rejected' || mp.status === 'cancelled') {
      await cn.query("UPDATE cobros_mp SET estado = 'RECHAZADO', mp_pago_id = $2 WHERE id = $1 AND estado = 'CREADO'", [c.id, String(mp.id)]);
      return vista('RECHAZADO');
    }
    return vista('PENDIENTE');
  });
}

async function consultarCobro(referencia) {
  const pagos = await pasarela.buscarPagos(referencia);
  const elegido = pagos.find((x) => x.status === 'approved') || pagos.find((x) => x.status === 'rejected' || x.status === 'cancelled') || pagos[0];
  if (!elegido) return aplicarCobro(referencia, { status: 'pending' });
  return aplicarCobro(referencia, elegido);
}

async function pagarDirecto({ params, body, usuario, headers }) {
  if (!pasarela.configurada()) return err(503, 'Mercado Pago aún no está configurado. Mientras tanto puedes registrar el pago con voucher.');
  const medioId = Number(body.medio_id);
  if (!Number.isInteger(medioId) || medioId <= 0) return err(400, 'Selecciona el medio de pago.', { medio_id: 'Selecciona el medio de pago' });
  const [p] = await query(`SELECT p.id, 'PAG-' || lpad(p.id::text, 4, '0') AS codigo, p.estado, p.congelado, p.concepto, p.monto::float8 AS monto, c.nombre AS categoria
    FROM pagos p JOIN categorias c ON c.id = p.categoria_id WHERE p.id = $1`, [params.id]);
  if (!p) return err(404, 'Pago no encontrado');
  if (!PAGABLES.includes(p.categoria)) return err(409, 'Solo las deudas de proveedores y servicios se pueden pagar desde el sistema.');
  if (p.estado !== 'PENDIENTE') return err(409, 'Esta deuda ya está pagada.');
  if (p.congelado) return err(409, 'Este pago está congelado por el gerente. No se puede pagar hasta que lo descongele.');
  const [medio] = await query('SELECT id, tipo, detalle, alias FROM medios_pago WHERE id = $1 AND activo', [medioId]);
  if (!medio) return err(400, 'El medio de pago no existe o fue desactivado.', { medio_id: 'Selecciona un medio de pago vigente' });
  try {
    for (const previo of await query("SELECT referencia FROM cobros_mp WHERE pago_id = $1 AND estado = 'CREADO'", [p.id])) {
      if ((await consultarCobro(previo.referencia)).estado === 'PAGADO') return err(409, 'Esta deuda ya está pagada.');
    }
  } catch (e) { return err(502, 'No fue posible comunicarse con Mercado Pago. La deuda sigue pendiente.'); }
  const referencia = `${p.codigo}-${crypto.randomBytes(4).toString('hex')}`;
  const [cobro] = await query('INSERT INTO cobros_mp (pago_id, medio_pago_id, usuario_id, referencia, monto) VALUES ($1,$2,$3,$4,$5) RETURNING id', [p.id, medio.id, usuario.id, referencia, p.monto]);
  try {
    const pref = await pasarela.crearPreferencia({ monto: p.monto, titulo: `${p.codigo} · ${p.concepto}`, referencia, medio, base: pasarela.urlBase(headers) });
    await query('UPDATE cobros_mp SET preferencia_id = $2 WHERE id = $1', [cobro.id, pref.id]);
    return { status: 200, json: { ok: true, url: pref.url, referencia } };
  } catch (e) {
    await query("UPDATE cobros_mp SET estado = 'ERROR' WHERE id = $1", [cobro.id]);
    console.error('Mercado Pago:', e.message);
    return err(502, 'No fue posible iniciar el pago en Mercado Pago. La deuda sigue pendiente.');
  }
}

async function confirmarPagoMp({ body }) {
  const referencia = String(body.referencia ?? '');
  const [c] = await query('SELECT referencia FROM cobros_mp WHERE referencia = $1', [referencia]);
  if (!c) return err(404, 'No se encontró el pago a confirmar.');
  try {
    const r = await consultarCobro(referencia);
    return { status: 200, json: r };
  } catch (e) {
    console.error('Mercado Pago:', e.message);
    return err(502, 'No fue posible confirmar el pago con Mercado Pago. Se confirmará solo en unos minutos.');
  }
}

async function webhookMp({ query: qs, body }) {
  const tema = body.type || body.topic || qs.get('type') || qs.get('topic');
  const id = (body.data && body.data.id) || qs.get('data.id') || qs.get('id');
  if (tema !== 'payment' || !id) return { status: 200, json: { ok: true } };
  try {
    const mp = await pasarela.obtenerPago(id);
    if (mp.external_reference) await aplicarCobro(mp.external_reference, mp);
    return { status: 200, json: { ok: true } };
  } catch (e) {
    if (e.status === 404) return { status: 200, json: { ok: true } };
    console.error('Webhook Mercado Pago:', e.message);
    return { status: 502, json: { error: 'No procesado' } };
  }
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

module.exports = { listarMedios, crearMedio, activarMedio: cambiarActivo(true), desactivarMedio: cambiarActivo(false), pagarDirecto, confirmarPagoMp, webhookMp, graficoAnual, graficoMes, enviarReporte, descargarReporte, claveAvisos, suscribirAvisos, quitarAvisos };
