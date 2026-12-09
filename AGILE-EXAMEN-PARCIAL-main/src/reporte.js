const { query } = require('./db');
const { Pdf, ajustar } = require('./pdf');
const { SELECT, conAlerta, suma, hoy } = require('./handlers/pagos');

const MESES = ['enero', 'febrero', 'marzo', 'abril', 'mayo', 'junio', 'julio', 'agosto', 'septiembre', 'octubre', 'noviembre', 'diciembre'];
const etiquetaMes = (m) => `${MESES[Number(m.slice(5)) - 1]} ${m.slice(0, 4)}`;
const fmtFecha = (f) => (f ? f.split('-').reverse().join('/') : '-');
const soles = (n) => `S/ ${Number(n).toLocaleString('en-US', { minimumFractionDigits: 2, maximumFractionDigits: 2 })}`;
const VERDE = [0.03, 0.22, 0.16];
const GRIS = [0.4, 0.4, 0.4];
const ESTADOS = { PAGADO: 'Pagado', PENDIENTE: 'Pendiente', ATRASADO: 'Atrasado', CONGELADO: 'Congelado' };

async function datos(mes) {
  const pagos = (await query(`${SELECT} WHERE left(p.fecha_vencimiento,7) = $1 ORDER BY p.fecha_vencimiento, p.id`, [mes])).map(conAlerta);
  const por = (e) => pagos.filter((p) => p.estado_visible === e);
  return {
    pagos,
    resumen: {
      total: { n: pagos.length, monto: suma(pagos) },
      pagado: { n: por('PAGADO').length, monto: suma(por('PAGADO')) },
      pendiente: { n: por('PENDIENTE').length, monto: suma(por('PENDIENTE')) },
      atrasado: { n: por('ATRASADO').length, monto: suma(por('ATRASADO')) },
      congelado: { n: por('CONGELADO').length, monto: suma(por('CONGELADO')) },
    },
  };
}

const COLUMNAS = [
  ['ID', 50], ['Concepto', 130], ['Entidad', 140], ['Categoría', 70], ['Vencimiento', 62],
  ['Monto', 72, 'der'], ['Estado', 66], ['Pagado el', 80], ['Método de pago', 100],
];

function construir(mes, d) {
  const W = 842; const H = 595; const M = 36;
  const pdf = new Pdf(W, H);
  const cabecera = () => {
    pdf.pagina();
    pdf.rect(0, H - 64, W, 64, VERDE);
    pdf.texto(M, H - 34, 'Castillo · Reporte mensual de egresos', { tam: 18, negrita: true, color: [1, 1, 1] });
    pdf.texto(M, H - 52, `Deudas con vencimiento en ${etiquetaMes(mes)}`, { tam: 10, color: [0.85, 0.95, 0.9] });
    pdf.texto(W - M, H - 52, `Generado el ${fmtFecha(hoy())}`, { tam: 9, color: [0.85, 0.95, 0.9], alinear: 'der' });
  };
  const encabezadoTabla = (y) => {
    pdf.rect(M, y - 4, W - 2 * M, 16, [0.9, 0.95, 0.92]);
    let x = M;
    for (const [t, w, al] of COLUMNAS) { pdf.texto(al === 'der' ? x + w - 4 : x + 4, y, t, { tam: 8, negrita: true, color: VERDE, alinear: al === 'der' ? 'der' : 'izq' }); x += w; }
  };

  cabecera();
  const r = d.resumen;
  const tarjetas = [['Total de deudas', r.total], ['Pagadas', r.pagado], ['Pendientes', r.pendiente], ['Atrasadas', r.atrasado], ['Congeladas', r.congelado]];
  const ancT = (W - 2 * M - 4 * 10) / 5;
  tarjetas.forEach(([t, v], i) => {
    const x = M + i * (ancT + 10);
    pdf.rect(x, H - 140, ancT, 56, [0.96, 0.98, 0.97]);
    pdf.texto(x + 8, H - 100, t, { tam: 8, color: GRIS });
    pdf.texto(x + 8, H - 120, soles(v.monto), { tam: 13, negrita: true, color: VERDE });
    pdf.texto(x + 8, H - 134, `${v.n} ${v.n === 1 ? 'deuda' : 'deudas'}`, { tam: 8, color: GRIS });
  });

  let y = H - 170;
  if (!d.pagos.length) pdf.texto(M, y, 'No hay deudas con vencimiento en este mes.', { tam: 11, color: GRIS });
  else {
    encabezadoTabla(y); y -= 18;
    d.pagos.forEach((p, i) => {
      if (y < 50) { cabecera(); y = H - 90; encabezadoTabla(y); y -= 18; }
      if (i % 2) pdf.rect(M, y - 4, W - 2 * M, 15, [0.975, 0.985, 0.98]);
      const celdas = [
        p.codigo, p.concepto, p.entidad, p.categoria, fmtFecha(p.fecha_vencimiento), soles(p.total), ESTADOS[p.estado_visible],
        p.estado === 'PAGADO' ? `${fmtFecha(p.fecha_pago)} ${p.hora_pago || ''}`.trim() : '-', p.metodo_texto || '-',
      ];
      let x = M;
      COLUMNAS.forEach(([, w, al], k) => {
        const t = ajustar(String(celdas[k]), 8, w - 8);
        pdf.texto(al === 'der' ? x + w - 4 : x + 4, y, t, { tam: 8, alinear: al === 'der' ? 'der' : 'izq', color: k === 6 && p.estado_visible === 'ATRASADO' ? [0.7, 0.1, 0.1] : [0.1, 0.1, 0.1] });
        x += w;
      });
      y -= 15;
    });
  }
  pdf.paginas.forEach((ops, i) => { pdf.actual = ops; pdf.texto(W - M, 24, `Página ${i + 1} de ${pdf.paginas.length}`, { tam: 8, color: GRIS, alinear: 'der' }); });
  return pdf.construir();
}

async function generar(mes) {
  const d = await datos(mes);
  return { buffer: construir(mes, d), resumen: d.resumen, nombre: `reporte-egresos-${mes}.pdf` };
}

const configurado = () => !!(process.env.RESEND_API_KEY && process.env.REPORTE_CORREO);

async function enviarCorreo({ para, asunto, texto, adjunto }) {
  const r = await fetch(process.env.CORREO_API_URL || 'https://api.resend.com/emails', {
    method: 'POST',
    headers: { Authorization: `Bearer ${process.env.RESEND_API_KEY}`, 'Content-Type': 'application/json' },
    body: JSON.stringify({
      from: process.env.CORREO_REMITENTE || 'Egresos Castillo <onboarding@resend.dev>', to: [para], subject: asunto, text: texto,
      attachments: [{ filename: adjunto.nombre, content: adjunto.buffer.toString('base64') }],
    }),
  });
  if (!r.ok) throw new Error(`El proveedor de correo respondió ${r.status}`);
}

async function enviar(mes, { omitirVacio = false } = {}) {
  if (!configurado()) throw Object.assign(new Error('El envío de correo no está configurado (RESEND_API_KEY y REPORTE_CORREO).'), { sinConfigurar: true });
  const g = await generar(mes);
  if (omitirVacio && !g.resumen.total.n) return { enviado: false };
  await enviarCorreo({
    para: process.env.REPORTE_CORREO,
    asunto: `Reporte mensual de egresos - ${etiquetaMes(mes)}`,
    texto: `Adjuntamos el reporte de egresos de ${etiquetaMes(mes)}.\nDeudas: ${g.resumen.total.n} por ${soles(g.resumen.total.monto)}. Pagadas: ${soles(g.resumen.pagado.monto)}. Pendientes: ${soles(g.resumen.pendiente.monto + g.resumen.atrasado.monto + g.resumen.congelado.monto)}.`,
    adjunto: { nombre: g.nombre, buffer: g.buffer },
  });
  return { enviado: true, para: process.env.REPORTE_CORREO, resumen: g.resumen };
}

module.exports = { generar, enviar, configurado, etiquetaMes };
