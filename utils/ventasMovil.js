/* ================================================
   UTILS/VENTASMOVIL.JS
   Ventas CLARO MÓVIL (portabilidad / alta nueva). Van en su propia tabla: no
   pasan por el flujo de Fija (Validación, Grabaciones, Programación…).
   Las mismas listas están en futura-frontend/src/utils/movil.js.
   ================================================ */
const db = require('../database');
const { validar, errorFecha, errorTexto, errorEmail, errorDni, errorEnum, TIPO_DOC_OK } = require('../middleware/validar');

const PLANES = ['49.90', '56.90', '60.90', '69.90', '79.90', '95.90', '109.90', '159.90', '189.90', '289.90'];
const TIPOS_LINEA = ['PORTABILIDAD', 'ALTA NUEVA'];
const MODALIDADES = ['PREPAGO', 'POSTPAGO'];
const CEDENTES = ['MOVISTAR', 'ENTEL', 'BITEL', 'OTRO'];
const METODOS_PAGO = ['BILLETERA DIGITAL', 'TARJETA'];
const TRAMOS_ENTREGA = ['AM1', 'AM2', 'PM1', 'PM2'];
const ESTADOS = ['PENDIENTE', 'PROGRAMADO', 'ACTIVA', 'CAIDA'];
const ESTADOS_CON_SEC = ['PROGRAMADO', 'ACTIVA'];
const MOTIVOS_CAIDA = ['NO CONTESTA', 'NO PASA HUELLA DACTILAR', 'NO TIENE DNI FISICO', 'NO TIENE 1 SOL PARA EL PAGO DEL CHIP', 'RECIBO VENCIDO'];

let promesaTabla;
function asegurarTabla() {
  if (!promesaTabla) {
    promesaTabla = db.query(`
      CREATE TABLE IF NOT EXISTS ventas_movil (
        id INT AUTO_INCREMENT PRIMARY KEY,
        asesor_id INT NULL,
        asesor_nombre VARCHAR(150) NULL,
        sala VARCHAR(50) NULL,
        tipo_doc VARCHAR(20) NOT NULL,
        dni VARCHAR(20) NOT NULL,
        nombre VARCHAR(150) NOT NULL,
        telefono1 VARCHAR(20) NOT NULL,
        telefono2 VARCHAR(20) NULL,
        email VARCHAR(150) NOT NULL,
        departamento VARCHAR(100) NOT NULL,
        provincia VARCHAR(100) NOT NULL,
        distrito VARCHAR(100) NOT NULL,
        direccion TEXT NOT NULL,
        referencia VARCHAR(500) NOT NULL,
        coordenadas VARCHAR(255) NULL,
        tipo_linea VARCHAR(20) NOT NULL,
        numero_portar VARCHAR(15) NULL,
        operador_cedente VARCHAR(30) NULL,
        plan VARCHAR(20) NOT NULL,
        modalidad VARCHAR(20) NOT NULL,
        metodo_pago VARCHAR(40) NOT NULL,
        observacion TEXT NULL,
        estado VARCHAR(20) NOT NULL DEFAULT 'PENDIENTE',
        comentario TEXT NULL,
        actualizado_por VARCHAR(150) NULL,
        created_at DATETIME DEFAULT CURRENT_TIMESTAMP,
        updated_at DATETIME DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP,
        INDEX idx_vm_asesor (asesor_id)
      )
    `).then(async () => {
      // Historial de cambios (hora de Lima: la conexión trabaja en -05:00)
      await db.query(`CREATE TABLE IF NOT EXISTS ventas_movil_historial (
        id INT AUTO_INCREMENT PRIMARY KEY,
        venta_id INT NOT NULL,
        campo VARCHAR(40) NOT NULL,
        valor_anterior TEXT NULL,
        valor_nuevo TEXT NULL,
        usuario_nombre VARCHAR(150) NULL,
        created_at DATETIME DEFAULT CURRENT_TIMESTAMP,
        INDEX idx_vmh_venta (venta_id)
      )`);
      const [e] = await db.query("SHOW COLUMNS FROM ventas_movil LIKE 'fecha_entrega'");
      if (!e.length) await db.query('ALTER TABLE ventas_movil ADD COLUMN fecha_entrega DATE NULL, ADD COLUMN tramo_entrega VARCHAR(20) NULL');
      const [c] = await db.query("SHOW COLUMNS FROM ventas_movil LIKE 'sec'");
      if (c.length) return;
      // Nombres de estado anteriores → los actuales (una sola vez, antes de crear las columnas)
      await db.query(`UPDATE ventas_movil SET updated_at = updated_at, estado = CASE estado
        WHEN 'EN PROCESO' THEN 'PROGRAMADO' WHEN 'ACTIVADO' THEN 'ACTIVA' ELSE 'CAIDA' END
        WHERE estado IN ('EN PROCESO', 'ACTIVADO', 'RECHAZADO', 'CANCELADO')`);
      await db.query('ALTER TABLE ventas_movil ADD COLUMN sec VARCHAR(20) NULL, ADD COLUMN fecha_programada DATE NULL, ADD COLUMN motivo VARCHAR(100) NULL');
    }).catch(error => { promesaTabla = null; throw error; });
  }
  return promesaTabla;
}

const CAMPOS = ['nombre', 'tipoDoc', 'dni', 'telefono1', 'telefono2', 'email', 'departamento', 'provincia', 'distrito',
  'direccion', 'referencia', 'coordenadas', 'tipoLinea', 'numeroPortar', 'operadorCedente', 'planMovil', 'modalidad', 'metodoPago', 'fechaEntrega', 'tramoEntrega', 'obs'];
function limpiarVentaMovil(v) {
  const out = {};
  for (const c of CAMPOS) out[c] = v?.[c] === undefined || v?.[c] === null ? '' : String(v[c]).trim();
  out.tipoDoc = (out.tipoDoc || 'DNI').toUpperCase();
  for (const c of ['tipoLinea', 'operadorCedente', 'modalidad', 'metodoPago', 'tramoEntrega']) out[c] = out[c].toUpperCase();
  out.email = out.email.toLowerCase();
  // Solo la portabilidad lleva número y operador de origen
  if (out.tipoLinea !== 'PORTABILIDAD') { out.numeroPortar = ''; out.operadorCedente = ''; }
  return out;
}

// Varios números a portar con los mismos datos: cada número es una venta aparte
// (tiene su propia SEC y su propio estado). Devuelve { numeros } o { error }.
const MAX_NUMEROS_PORTAR = 20;
function numerosAPortar(v, adicionales) {
  if (v.tipoLinea !== 'PORTABILIDAD') return { numeros: [''] };
  const extra = (Array.isArray(adicionales) ? adicionales : []).map(n => String(n ?? '').trim()).filter(Boolean);
  const numeros = [v.numeroPortar, ...extra];
  if (numeros.length > MAX_NUMEROS_PORTAR) return { error: `Se pueden portar hasta ${MAX_NUMEROS_PORTAR} números por envío` };
  const malo = numeros.find(n => !/^9\d{8}$/.test(n));
  if (malo !== undefined) return { error: `El número a portar "${malo.slice(0, 15)}" debe ser un celular de 9 números` };
  const repetido = numeros.find((n, i) => numeros.indexOf(n) !== i);
  if (repetido) return { error: `El número ${repetido} está repetido` };
  return { numeros };
}

function erroresVentaMovil(v) {
  const porta = v.tipoLinea === 'PORTABILIDAD';
  return validar([
    errorTexto(v.nombre, 'Nombres y apellidos', { requerido: true, max: 150 }),
    errorEnum(v.tipoDoc, 'Tipo de documento', TIPO_DOC_OK),
    errorTexto(v.dni, 'Número de documento', { requerido: true, max: 20 }),
    errorDni(v.dni, v.tipoDoc),
    errorTexto(v.telefono1, 'Teléfono del cliente', { requerido: true, max: 20 }),
    errorTexto(v.telefono2, 'Teléfono de referencia', { max: 20 }),
    errorTexto(v.email, 'Correo electrónico', { requerido: true, max: 150 }),
    errorEmail(v.email),
    errorTexto(v.departamento, 'Departamento', { requerido: true, max: 100 }),
    errorTexto(v.provincia, 'Provincia', { requerido: true, max: 100 }),
    errorTexto(v.distrito, 'Distrito', { requerido: true, max: 100 }),
    errorTexto(v.direccion, 'Dirección de entrega', { requerido: true, max: 1000 }),
    errorTexto(v.referencia, 'Referencia de domicilio', { requerido: true, max: 500 }),
    errorTexto(v.coordenadas, 'Coordenadas', { max: 255 }),
    errorTexto(v.tipoLinea, 'Tipo de línea', { requerido: true, max: 20 }),
    errorEnum(v.tipoLinea, 'Tipo de línea', TIPOS_LINEA),
    porta && !/^9\d{8}$/.test(v.numeroPortar) ? 'El número a portar debe ser un celular de 9 números' : null,
    errorTexto(v.operadorCedente, 'Operador cedente', { requerido: porta, max: 30 }),
    errorEnum(v.operadorCedente, 'Operador cedente', CEDENTES),
    errorTexto(v.planMovil, 'Plan', { requerido: true, max: 20 }),
    errorEnum(v.planMovil, 'Plan', PLANES),
    errorTexto(v.modalidad, 'Modalidad', { requerido: true, max: 20 }),
    errorEnum(v.modalidad, 'Modalidad', MODALIDADES),
    errorTexto(v.metodoPago, 'Método de pago', { requerido: true, max: 40 }),
    errorEnum(v.metodoPago, 'Método de pago', METODOS_PAGO),
    errorTexto(v.fechaEntrega, 'Fecha de entrega', { requerido: true, max: 10 }),
    errorFecha(v.fechaEntrega, 'Fecha de entrega'),
    errorTexto(v.tramoEntrega, 'Tramo de entrega', { requerido: true, max: 20 }),
    errorEnum(v.tramoEntrega, 'Tramo de entrega', TRAMOS_ENTREGA),
    errorTexto(v.obs, 'Observación', { max: 1000 }),
  ]);
}

// Registra una venta por cada número, todas juntas (o se guardan todas o ninguna)
async function registrarVentaMovil(v, dueno, numeros = [v.numeroPortar]) {
  await asegurarTabla();
  const fila = {
    asesor_id: dueno.id, asesor_nombre: dueno.nombre, sala: dueno.sala || null,
    tipo_doc: v.tipoDoc, dni: v.dni, nombre: v.nombre,
    telefono1: v.telefono1, telefono2: v.telefono2 || null, email: v.email,
    departamento: v.departamento, provincia: v.provincia, distrito: v.distrito,
    direccion: v.direccion, referencia: v.referencia, coordenadas: v.coordenadas || null,
    tipo_linea: v.tipoLinea, numero_portar: v.numeroPortar || null, operador_cedente: v.operadorCedente || null,
    plan: v.planMovil, modalidad: v.modalidad, metodo_pago: v.metodoPago,
    fecha_entrega: v.fechaEntrega, tramo_entrega: v.tramoEntrega, observacion: v.obs || null,
  };
  const filas = numeros.map(n => Object.values({ ...fila, numero_portar: n || null }));
  const [r] = await db.query('INSERT INTO ventas_movil (??) VALUES ?', [Object.keys(fila), filas]);
  return r.insertId;
}

// Editar datos (Seguimiento / Jefatura): mismos campos y reglas que el formulario
function datosEditados(body) {
  const v = limpiarVentaMovil(body);
  const errores = erroresVentaMovil(v);
  if (errores) return { error: errores[0] };
  return { cambios: {
    tipo_doc: v.tipoDoc, dni: v.dni, nombre: v.nombre, telefono1: v.telefono1, telefono2: v.telefono2 || null, email: v.email,
    departamento: v.departamento, provincia: v.provincia, distrito: v.distrito, direccion: v.direccion, referencia: v.referencia,
    coordenadas: v.coordenadas || null, tipo_linea: v.tipoLinea, numero_portar: v.numeroPortar || null, operador_cedente: v.operadorCedente || null,
    plan: v.planMovil, modalidad: v.modalidad, metodo_pago: v.metodoPago, fecha_entrega: v.fechaEntrega, tramo_entrega: v.tramoEntrega,
    observacion: v.obs || null,
  } };
}

// Guarda en el historial cada campo que cambia (antes → ahora)
async function registrarCambios(conn, antes, cambios, usuario) {
  const texto = x => (x === null || x === undefined || x === '' ? null : String(x).slice(0, 2000));
  const filas = Object.entries(cambios).filter(([c]) => c !== 'actualizado_por')
    .filter(([c, nuevo]) => texto(antes[c]) !== texto(nuevo))
    .map(([c, nuevo]) => [antes.id, c, texto(antes[c]), texto(nuevo), usuario]);
  if (filas.length) await conn.query('INSERT INTO ventas_movil_historial (venta_id, campo, valor_anterior, valor_nuevo, usuario_nombre) VALUES ?', [filas]);
  return filas.length;
}

// Seguimiento: { estado, sec, fechaProgramada, motivo } → { cambios } o { error }
function cambioDeEstado(b) {
  const estado = String(b.estado || '').trim().toUpperCase();
  if (!ESTADOS.includes(estado)) return { error: 'Elige el nuevo estado' };
  const cambios = { estado, motivo: null };
  if (ESTADOS_CON_SEC.includes(estado)) {
    cambios.sec = String(b.sec || '').trim();
    cambios.fecha_programada = String(b.fechaProgramada || '').trim();
    if (!/^1\d{8}$/.test(cambios.sec)) return { error: 'La SEC debe tener 9 dígitos y empezar con 1' };
    const f = cambios.fecha_programada;
    const d = new Date(`${f}T00:00:00Z`);
    if (!/^20\d{2}-\d{2}-\d{2}$/.test(f) || Number.isNaN(d.getTime()) || d.toISOString().slice(0, 10) !== f) return { error: 'La fecha programada es obligatoria' };
  }
  if (estado === 'CAIDA') {
    cambios.motivo = String(b.motivo || '').trim().toUpperCase();
    if (!MOTIVOS_CAIDA.includes(cambios.motivo)) return { error: 'Elige el motivo de la caída' };
  }
  return { cambios };
}

module.exports = { datosEditados, registrarCambios, cambioDeEstado, asegurarTabla, limpiarVentaMovil, erroresVentaMovil, numerosAPortar, registrarVentaMovil };
