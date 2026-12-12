const configurada = () => Boolean(process.env.MP_ACCESS_TOKEN && process.env.MP_PUBLIC_KEY);

async function llamar(metodo, ruta, cuerpo, cabeceras = {}) {
  const r = await fetch(`${process.env.MP_API_URL || 'https://api.mercadopago.com'}${ruta}`, {
    method: metodo,
    headers: { Authorization: `Bearer ${process.env.MP_ACCESS_TOKEN}`, 'Content-Type': 'application/json', ...cabeceras },
    body: cuerpo ? JSON.stringify(cuerpo) : undefined,
  });
  let json = {};
  try { json = JSON.parse(await r.text()); } catch {}
  if (!r.ok) throw Object.assign(new Error(json.message || `Mercado Pago respondió ${r.status}`), { status: r.status });
  return json;
}

const crearPago = (datos, idempotencia) => llamar('POST', '/v1/payments', datos, { 'X-Idempotency-Key': idempotencia });

module.exports = { configurada, crearPago };
