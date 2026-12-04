/* ================================================
   UTILS/VENTASMOVIL.JS
   Ventas CLARO MÓVIL (portabilidad / alta nueva). Van en su propia tabla: no
   pasan por el flujo de Fija (Validación, Grabaciones, Programación…).
   Las mismas listas están en futura-frontend/src/utils/movil.js.
   ================================================ */
const db = require('../database');
const { validar, errorTexto, errorEmail, errorDni, errorEnum, TIPO_DOC_OK } = require('../middleware/validar');

const PLANES = ['49.90', '56.90', '60.90', '69.90', '79.90', '95.90', '109.90', '159.90', '189.90', '289.90'];
const TIPOS_LINEA = ['PORTABILIDAD', 'ALTA NUEVA'];
const MODALIDADES = ['PREPAGO', 'POSTPAGO'];
const CEDENTES = ['MOVISTAR', 'ENTEL', 'BITEL', 'OTRO'];
const METODOS_PAGO = ['BILLETERA DIGITAL', 'TARJETA'];
const ESTADOS = ['PENDIENTE', 'EN PROCESO', 'ACTIVADO', 'RECHAZADO', 'CANCELADO'];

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
    `).catch(error => { promesaTabla = null; throw error; });
  }
  return promesaTabla;
}

const CAMPOS = ['nombre', 'tipoDoc', 'dni', 'telefono1', 'telefono2', 'email', 'departamento', 'provincia', 'distrito',
  'direccion', 'referencia', 'coordenadas', 'tipoLinea', 'numeroPortar', 'operadorCedente', 'planMovil', 'modalidad', 'metodoPago', 'obs'];
function limpiarVentaMovil(v) {
  const out = {};
  for (const c of CAMPOS) out[c] = v?.[c] === undefined || v?.[c] === null ? '' : String(v[c]).trim();
  out.tipoDoc = (out.tipoDoc || 'DNI').toUpperCase();
  for (const c of ['tipoLinea', 'operadorCedente', 'modalidad', 'metodoPago']) out[c] = out[c].toUpperCase();
  out.email = out.email.toLowerCase();
  // Solo la portabilidad lleva número y operador de origen
  if (out.tipoLinea !== 'PORTABILIDAD') { out.numeroPortar = ''; out.operadorCedente = ''; }
  return out;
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
    errorTexto(v.obs, 'Observación', { max: 1000 }),
  ]);
}

async function registrarVentaMovil(v, dueno) {
  await asegurarTabla();
  const fila = {
    asesor_id: dueno.id, asesor_nombre: dueno.nombre, sala: dueno.sala || null,
    tipo_doc: v.tipoDoc, dni: v.dni, nombre: v.nombre,
    telefono1: v.telefono1, telefono2: v.telefono2 || null, email: v.email,
    departamento: v.departamento, provincia: v.provincia, distrito: v.distrito,
    direccion: v.direccion, referencia: v.referencia, coordenadas: v.coordenadas || null,
    tipo_linea: v.tipoLinea, numero_portar: v.numeroPortar || null, operador_cedente: v.operadorCedente || null,
    plan: v.planMovil, modalidad: v.modalidad, metodo_pago: v.metodoPago, observacion: v.obs || null,
  };
  const [r] = await db.query('INSERT INTO ventas_movil SET ?', [fila]);
  return r.insertId;
}

module.exports = { ESTADOS, asegurarTabla, limpiarVentaMovil, erroresVentaMovil, registrarVentaMovil };
