const crypto = require('crypto');

async function cobrar({ monto, medio, referencia }) {
  const transaccion = `SIM-${Date.now().toString(36).toUpperCase()}-${crypto.randomBytes(3).toString('hex').toUpperCase()}`;
  return { aprobado: true, transaccion };
}

module.exports = { cobrar, simulada: true };
