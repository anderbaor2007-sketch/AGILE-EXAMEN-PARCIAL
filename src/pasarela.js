const configurada = () => Boolean(process.env.MP_ACCESS_TOKEN && process.env.MP_PUBLIC_KEY && process.env.MP_CORREO_EMPRESA);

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

async function cliente(email) {
  const r = await llamar('GET', `/v1/customers/search?email=${encodeURIComponent(email)}`);
  if (r.results && r.results.length) return r.results[0].id;
  return (await llamar('POST', '/v1/customers', { email })).id;
}

const guardarTarjeta = (clienteId, token) => llamar('POST', `/v1/customers/${encodeURIComponent(clienteId)}/cards`, { token });
const borrarTarjeta = (clienteId, tarjetaId) => llamar('DELETE', `/v1/customers/${encodeURIComponent(clienteId)}/cards/${encodeURIComponent(tarjetaId)}`);
const crearPago = (datos, idempotencia) => llamar('POST', '/v1/payments', datos, { 'X-Idempotency-Key': idempotencia });

module.exports = { configurada, cliente, guardarTarjeta, borrarTarjeta, crearPago };
