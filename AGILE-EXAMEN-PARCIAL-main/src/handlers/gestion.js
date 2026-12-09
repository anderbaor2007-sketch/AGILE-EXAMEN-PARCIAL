const { query, transaccion } = require('../db');
const { SELECT, conAlerta, suma, err, hoy, horaAhora, sumaMeses } = require('./pagos');
const pasarela = require('../pasarela');
const push = require('../push');
const reporte = require('../reporte');

const DETALLES = { BILLETERA: ['PLIN', 'YAPE', 'AGORA'], TARJETA: ['CREDITO', 'DEBITO'] };
const NOMBRES = { PLIN: 'Plin', YAPE: 'Yape', AGORA: 'Agora', CREDITO: 'Tarjeta de crédito', DEBITO: 'Tarjeta de débito' };
const ALIAS = /^[\p{L}\p{N}][\p{L}\p{N} .\-]{1,38}[\p{L}\p{N}]$/u;
const MES = /^\d{4}-(0[1-9]|1[0-2])$/;

const mascara = (m) => (m.tipo === 'BILLETERA' ? `•••••••${m.identificador.slice(-2)}` : `•••• ${m.identificador}`);
const vistaMedio = (m) => ({ id: m.id, tipo: m.tipo, detalle: m.detalle, alias: m.alias, activo: m.activo, referencia: mascara(m), texto: `${NOMBRES[m.detalle]} · ${m.alias}` });

async function listarMedios({ usuario }) {
  const filas = await query(`SELECT id, tipo, detalle, alias, identificador, activo FROM medios_pago ${usuario.rol === 'GERENTE' ? '' : 'WHERE activo'} ORDER BY activo DESC, id`);
  return { status: 200, json: { medios: filas.map(vistaMedio), simulada: pasarela.simulada } };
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

async function pagarDirecto({ params, body, usuario }) {
  const medioId = Number(body.medio_id);
  if (!Number.isInteger(medioId) || medioId <= 0) return err(400, 'Selecciona el medio de pago.', { medio_id: 'Selecciona el medio de pago' });
  return transaccion(async (cn) => {
    const [p] = (await cn.query(`SELECT p.id, 'PAG-' || lpad(p.id::text, 4, '0') AS codigo, p.estado, p.congelado, p.concepto, p.monto::float8 AS monto, c.nombre AS categoria
      FROM pagos p JOIN categorias c ON c.id = p.categoria_id WHERE p.id = $1 FOR UPDATE OF p`, [params.id])).rows;
    if (!p) return err(404, 'Pago no encontrado');
    if (p.categoria !== 'Proveedores') return err(409, 'Solo las deudas de proveedores se pueden pagar desde el sistema.');
    if (p.estado !== 'PENDIENTE') return err(409, 'Esta deuda ya está pagada.');
    if (p.congelado) return err(409, 'Este pago está congelado por el gerente. No se puede pagar hasta que lo descongele.');
    const [medio] = (await cn.query('SELECT id, tipo, detalle, alias, identificador FROM medios_pago WHERE id = $1 AND activo', [medioId])).rows;
    if (!medio) return err(400, 'El medio de pago no existe o fue desactivado.', { medio_id: 'Selecciona un medio de pago vigente' });
    let cobro;
    try { cobro = await pasarela.cobrar({ monto: p.monto, medio, referencia: p.codigo }); }
    catch (e) { return err(502, 'No fue posible comunicarse con la pasarela de pago. La deuda sigue pendiente.'); }
    if (!cobro.aprobado) return err(402, `El pago fue rechazado${cobro.motivo ? `: ${cobro.motivo}` : ''}. La deuda sigue pendiente.`);
    const fecha = hoy(); const hora = horaAhora();
    await cn.query(`UPDATE pagos SET estado = 'PAGADO', fecha_pago = $2, hora_pago = $3, comentario = $4, pagado_por = $5, metodo_pago = $6, metodo_detalle = $7,
      medio_pago_id = $8, transaccion_id = $9, mora_pagada = 0 WHERE id = $1`,
      [p.id, fecha, hora, `Pago directo desde el sistema con ${medio.alias}`, usuario.id, medio.tipo, medio.detalle, medio.id, cobro.transaccion]);
    return { status: 200, json: { ok: true, concepto: p.concepto, codigo: p.codigo, monto: p.monto, transaccion: cobro.transaccion, medio: `${NOMBRES[medio.detalle]} · ${medio.alias}`, fecha_pago: fecha, hora_pago: hora, simulada: pasarela.simulada } };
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
  return { status: 200, buffer: g.buffer, tipo: 'application/pdf', nombre: g.nombre, descargar: true };
}

async function claveAvisos() { return { status: 200, json: { clave: await push.publica() } }; }

async function suscribirAvisos({ body, usuario }) {
  return (await push.suscribir(usuario.id, body.suscripcion)) ? { status: 200, json: { ok: true } } : err(400, 'La suscripción del dispositivo no es válida.');
}

async function quitarAvisos({ body }) {
  await push.desuscribir(body.endpoint);
  return { status: 200, json: { ok: true } };
}

module.exports = { listarMedios, crearMedio, activarMedio: cambiarActivo(true), desactivarMedio: cambiarActivo(false), pagarDirecto, graficoAnual, graficoMes, enviarReporte, descargarReporte, claveAvisos, suscribirAvisos, quitarAvisos };
