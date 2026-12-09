const TIPOS = ['credit_card', 'debit_card', 'ticket', 'atm', 'bank_transfer', 'digital_wallet', 'digital_currency', 'account_money', 'prepaid_card'];
const PERMITIDOS = { BILLETERA: ['bank_transfer', 'digital_wallet', 'digital_currency', 'account_money'], CREDITO: ['credit_card'], DEBITO: ['debit_card'] };

const configurada = () => Boolean(process.env.MP_ACCESS_TOKEN);

function urlBase(headers = {}) {
  const fija = process.env.APP_URL || process.env.RENDER_EXTERNAL_URL;
  if (fija) return fija.replace(/\/$/, '');
  const proto = String(headers['x-forwarded-proto'] || 'http').split(',')[0].trim();
  return `${proto}://${headers.host}`;
}

async function llamar(metodo, ruta, cuerpo) {
  const r = await fetch(`${process.env.MP_API_URL || 'https://api.mercadopago.com'}${ruta}`, {
    method: metodo,
    headers: { Authorization: `Bearer ${process.env.MP_ACCESS_TOKEN}`, 'Content-Type': 'application/json' },
    body: cuerpo ? JSON.stringify(cuerpo) : undefined,
  });
  const texto = await r.text();
  let json = {};
  try { json = JSON.parse(texto); } catch {}
  if (!r.ok) throw Object.assign(new Error(json.message || `Mercado Pago respondió ${r.status}`), { status: r.status });
  return json;
}

async function crearPreferencia({ monto, titulo, referencia, medio, base }) {
  const permitidos = medio.tipo === 'BILLETERA' ? PERMITIDOS.BILLETERA : PERMITIDOS[medio.detalle];
  const seguro = base.startsWith('https://');
  const p = await llamar('POST', '/checkout/preferences', {
    items: [{ id: referencia, title: titulo.slice(0, 120), quantity: 1, unit_price: monto, currency_id: 'PEN' }],
    external_reference: referencia,
    back_urls: { success: `${base}/?mp=1`, failure: `${base}/?mp=1`, pending: `${base}/?mp=1` },
    ...(seguro ? { auto_return: 'approved', notification_url: `${base}/api/mercadopago/webhook` } : {}),
    binary_mode: true,
    statement_descriptor: 'CASTILLO',
    payment_methods: { excluded_payment_types: TIPOS.filter((t) => !permitidos.includes(t)).map((id) => ({ id })) },
  });
  return { id: p.id, url: p.init_point };
}

const obtenerPago = (id) => llamar('GET', `/v1/payments/${encodeURIComponent(id)}`);

async function buscarPagos(referencia) {
  const r = await llamar('GET', `/v1/payments/search?external_reference=${encodeURIComponent(referencia)}&sort=date_created&criteria=desc`);
  return r.results || [];
}

module.exports = { configurada, urlBase, crearPreferencia, obtenerPago, buscarPagos };
