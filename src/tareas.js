const { query } = require('./db');
const { hoy, horaAhora, sumaMeses } = require('./handlers/pagos');
const push = require('./push');
const reporte = require('./reporte');

const HORA_AVISO = process.env.HORA_AVISO || '08:00';
const REINTENTO_MS = 30 * 60 * 1000;
let proximoReporte = 0;

async function avisoDiario(fecha) {
  const [turno] = await query('INSERT INTO avisos_enviados (fecha) VALUES ($1) ON CONFLICT DO NOTHING RETURNING fecha', [fecha]);
  if (!turno) return;
  const filas = await push.vencenEnFecha(fecha);
  if (filas.length) await push.notificarVencimientos(filas);
}

async function reporteMensual(fecha) {
  if (!reporte.configurado() || Date.now() < proximoReporte) return;
  const mes = sumaMeses(`${fecha.slice(0, 7)}-01`, -1).slice(0, 7);
  const [turno] = await query('INSERT INTO reportes_enviados (mes) VALUES ($1) ON CONFLICT DO NOTHING RETURNING mes', [mes]);
  if (!turno) return;
  try {
    await reporte.enviar(mes, { omitirVacio: true });
  } catch (e) {
    await query('DELETE FROM reportes_enviados WHERE mes = $1', [mes]);
    proximoReporte = Date.now() + REINTENTO_MS;
    console.error('Reporte mensual:', e.message);
  }
}

async function ciclo() {
  const fecha = hoy();
  if (horaAhora() >= HORA_AVISO) await avisoDiario(fecha).catch((e) => console.error('Aviso diario:', e.message));
  await reporteMensual(fecha).catch((e) => console.error('Reporte mensual:', e.message));
}

function iniciar() {
  ciclo();
  return setInterval(ciclo, 60 * 1000).unref();
}

module.exports = { iniciar, ciclo };
