# Sistema de Egresos – Empresa Castillo (MVP)

Node.js 22 · PostgreSQL (Neon) · HTML/JS simple. Despliegue: GitHub → Render (gratis) + Neon (gratis).

## Correr en local
```bash
copy .env.example .env     # y pega tu DATABASE_URL de Neon (sin -pooler, ?sslmode=require)
npm install
npm start                  # http://localhost:3000
```
Variables nuevas: `REPORTE_CORREO` (destino del reporte), `RESEND_API_KEY` y `CORREO_REMITENTE` (envío por la API de Resend; Render gratis bloquea SMTP), `HORA_AVISO`, `VAPID_SUBJECT`.

Pruebas (una por historia de usuario; usar una base **de prueba vacía**, se borran sus datos):
`DATABASE_URL=<url-de-prueba> npm test`

| Rol | Usuario | Contraseña inicial |
|---|---|---|
| Gerente | `Gerente` | `GERENTE_CLAVE` (por defecto gerente123) |
| Asistente | `Asistente` | `ASISTENTE_CLAVE` (por defecto asistente123) |

## Trazabilidad con las historias de usuario
| HU | Dónde se cumple |
|---|---|
| HU-01 Iniciar sesión | `public/app.js` (campos obligatorios, sin espacios) · `src/auth.js` (contraseña sensible a mayúsculas/minúsculas) |
| HU-02 Panel de monitoreo (gerente) | `GET /api/panel` (`panel`) · pantalla principal del gerente (dashboard) |
| HU-03 Evidencia e intentos (gerente) | `GET /api/pagos/:id/evidencias`, `GET /api/evidencias/:id[?descargar=1]` |
| HU-04 Pagos del mes (asistente) | `GET /api/pagos` (`listar`) · vista Lista y Calendario |
| HU-05 Registrar pago por realizar | `POST /api/pagos/verificar` (aviso de repetido) y `POST /api/pagos` (`crear`) |
| HU-06 Registrar pago realizado + evidencia | `PUT /api/pagos/:id/pagar` (una sola sentencia SQL atómica) |
| HU-07 Cambiar evidencia | `PUT /api/pagos/:id/evidencia` (máx. 3 intentos; el archivo reemplazado queda como intento previo) |
| HU-08 Pagos por vencer | `GET /api/pagos/por-vencer` (hoy + 3 días y atrasados) |
| Congelar pagos (gerente) | `POST /api/pagos/:id/congelar` y `/descongelar` (solo GERENTE; columnas `congelado`, `motivo_congelado`) |
| Pago atrasado (asistente) | `POST /api/pagos` con `atrasado:true` (`validarVencimiento`) |
| Evidencias (hasta 3 archivos; repetidos con justificación) | hash SHA-256 en `evidencias.hash`, `validarArchivos` y `revisarRepetidos` |
| HU-09 Avisos | diálogo al iniciar sesión (solo asistente), calculado desde `por-vencer` |
| Req 1 Deudas pendientes + reporte mensual PDF | `GET /api/pagos` y `GET /api/panel` (solo no pagadas) · `src/reporte.js`, `src/pdf.js` · `POST /api/reportes/mensual`, `GET /api/reportes/mensual.pdf` · envío automático el día 1 en `src/tareas.js` |
| Req 2 Pago directo a proveedores | `/api/medios-pago` (el gerente configura billeteras/tarjetas) y `POST /api/pagos/:id/pagar-directo` (asistente, crea el cobro en Mercado Pago), `POST /api/pagos/confirmar-mp` y `POST /api/mercadopago/webhook` · `src/pasarela.js` · el voucher sigue disponible con `PUT /api/pagos/:id/pagar` |
| Req 3 Aviso en el dispositivo (deuda que vence hoy) | notificaciones push: `public/sw.js`, `src/push.js`, `/api/avisos/*`, aviso diario a la `HORA_AVISO` en `src/tareas.js` |
| Req 4 Gráfico anual del gerente | `GET /api/graficos/anual` y `GET /api/graficos/mes?mes=AAAA-MM` · gráfico SVG con detalle por mes en el panel del gerente |

## Reglas de negocio (constantes en `src/handlers/pagos.js`)
- Límite de monto: Servicios S/ 20 000; Proveedores e Impuestos S/ 500 000; Préstamos S/ 2 000 000 (`LIMITE_MONTO`). Al excederlo: «El monto no puede exceder los … soles».
- Fecha de pago: no posterior a ahora y no anterior a 7 días (`DIAS_MAX_ATRAS_PAGO`). Evidencia: de 1 a 3 archivos JPG/PNG/PDF por pago (máx. 5 MB cada uno y 15 MB en total); máx. 3 cambios (cada cambio reemplaza el conjunto completo).
- Listados (asistente y panel del gerente): solo deudas **no pagadas**. Mes actual: las que vencen en el mes **+** las pendientes de meses anteriores (*Atrasado*). Otros meses: solo las que vencen en ese mes y siguen sin pagar. Las pagadas solo salen en el reporte mensual en PDF y en el detalle del gráfico anual del gerente.
- Reporte mensual: PDF con todas las deudas que vencen en el mes (pagadas y pendientes). Se envía solo el día 1 de cada mes (mes anterior) a `REPORTE_CORREO`, y el gerente puede enviarlo o descargarlo cuando quiera desde su panel.
- Medios de pago (los configura el gerente): billetera digital (celular de 9 dígitos) o tarjeta (solo los últimos 4 dígitos; nunca se guarda el número completo). Solo las deudas de **Proveedores** y **Servicios** se pueden pagar desde el sistema con un medio activo; Impuestos y Préstamos siguen con voucher. Un medio usado no se borra: se desactiva.
- Pago directo con **Mercado Pago (Checkout Pro)**: el asistente elige un medio activo y el sistema lo lleva a Mercado Pago; al volver (y por el webhook `/api/mercadopago/webhook`) se consulta el pago a la API de Mercado Pago y solo si está *approved*, en soles y por el monto exacto, la deuda pasa a Pagado. Variables: `MP_ACCESS_TOKEN` (credencial de prueba `TEST-…` o de producción `APP_USR-…`) y, opcionalmente, `APP_URL` (en Render se toma `RENDER_EXTERNAL_URL`). El dinero entra a la cuenta de Mercado Pago dueña del token; el sistema no transfiere a los proveedores. El tipo de medio del gerente (billetera, crédito o débito) limita los métodos que Mercado Pago muestra.
- Avisos en el dispositivo: cada usuario pulsa «Activar avisos» una vez en su navegador/celular. A la `HORA_AVISO` (08:00 por defecto, hora de Lima) el servidor envía una notificación push con las deudas que vencen ese día (sin congeladas); si se registra una deuda que vence hoy, se avisa al momento. En iPhone solo funciona si el sitio se agrega a la pantalla de inicio. Las claves VAPID se crean solas y se guardan en la base (o se fijan con `VAPID_PUBLIC` y `VAPID_PRIVATE`).
- Gráfico anual (solo gerente): barras apiladas (pagado / por pagar) con el total de deudas de cada mes de los últimos 12 meses; al hacer clic en un mes se abre el detalle de sus deudas.
- Pago repetido: misma entidad + categoría + concepto + mismo mes de vencimiento → aviso, el asistente puede confirmar o cancelar.
- Formulario por categoría (se elige primero): **Servicios** (Agua/Luz/Internet; Luz y Agua piden código de suministro; N.º de recibo), **Proveedores** (RUC de 11 dígitos + razón social), **Impuestos** (SUNAT: IGV o Impuesto a la renta; SAT: predial o vehicular) y **Préstamos**.
- Préstamos: monto total (máx. S/ 2 000 000), N.º de cuotas (1–120; 1 cuota = 1 mes, debe coincidir con los meses entre la primera cuota y el vencimiento; cuota mínima S/ 50), mora (TNA %, base 360 días), vencimiento total (máx. 10 años) y fecha de la primera cuota. Se generan las cuotas mensuales (mismo día cada mes; el monto se reparte en partes iguales y la última absorbe los céntimos). La mora de una cuota atrasada = cuota × TNA ÷ 360 × días de atraso y se suma al monto; al pagar queda fija.
- Método de pago (se elige al registrar el pago como realizado; sin descuentos): Transferencia (cuenta de la empresa), Efectivo, Billetera digital (Plin, Yape o Agora) o Tarjeta (crédito o débito). En Préstamos solo Transferencia o Tarjeta de crédito.
- El vencimiento **no se puede modificar** una vez registrado el pago.
- El usuario distingue mayúsculas (`Gerente`, `Asistente`). Sin espacios; sin datos: "Ingrese usuario y contraseña".
- Sesión única: cada usuario (Gerente / Asistente) tiene una sola sesión activa; al iniciar sesión en otro dispositivo, la anterior se cierra. Gerente y Asistente pueden estar conectados a la vez.
- La base se crea sin pagos. Para vaciarla en cualquier momento: `limpiar-datos.sql` (SQL Editor de Neon).
- Estado visible de cada pago: Pendiente, Pagado, Atrasado o Congelado. El gerente puede congelar/descongelar cualquier pago pendiente (motivo opcional, máx. 200 caracteres); un pago congelado no se puede pagar, no genera mora ni aparece en «por vencer».
- Pago atrasado: el asistente marca «Es un pago atrasado»; el vencimiento debe ser anterior a hoy (hasta 12 meses atrás). Solo Servicios, Proveedores e Impuestos (no Préstamos).
- Evidencias: hasta 3 archivos por envío (5 MB c/u, 15 MB en total). Un archivo idéntico (mismo contenido) a uno ya subido —en otro pago, la evidencia vigente o un intento anterior— solo se acepta con una justificación escrita (10–300 caracteres), que queda guardada y visible para el gerente. El mismo archivo dos veces en un mismo envío se rechaza siempre. Solo detecta archivos idénticos byte a byte.
- Tema visual verde oscuro y blanco, con animaciones (contadores que suben desde 0, entradas suaves); respeta «reducir movimiento» del sistema.
