const express  = require('express');
const router   = express.Router();
const db       = require('../database');
const auth     = require('../middleware/auth');
const multer   = require('multer');
const path     = require('path');
const fs       = require('fs');
const { errorTelefonoReferencia } = require('../utils/telefono');
const { OFERTA_DEFECTO, errorOferta } = require('../utils/ofertas');
const { validar, errorTexto, errorEmail, errorDni, errorFecha, errorEnteroPositivo, errorId, errorEnum, TIPO_DOC_OK } = require('../middleware/validar');

const ROLES_VENTAS       = ['asesor','campo','supervisor','supcampo','backoffice','validacion','grabaciones','seguimiento','jefatura','usuarios','programacion','cobranzas','calidad','supcalidad','supgrabaciones'];
const esCargoAsesor = cargo => ['asesor', 'campo'].includes(String(cargo || '').trim().toLowerCase());
const CACHE_VENTAS_TTL = 5000;
const cacheVentas = new Map();
let cacheDuplicados = { en: 0, data: null };   // alerta ⚠ de repetidos

function cacheVentasGet(clave) {
  const item = cacheVentas.get(clave);
  if (!item || item.expira <= Date.now()) { cacheVentas.delete(clave); return null; }
  return item.payload;
}

function cacheVentasSet(clave, payload) {
  if (cacheVentas.size >= 200) cacheVentas.delete(cacheVentas.keys().next().value);
  cacheVentas.set(clave, { payload, expira: Date.now() + CACHE_VENTAS_TTL });
}
function limpiarCacheVentas() {
  cacheVentas.clear();
  cacheDuplicados = { en: 0, data: null };
}
// Cualquier cambio (guardar estado, subir audio, tipificar...) invalida la
// caché de la lista: si no, las pantallas seguían viendo el estado anterior
// hasta que alguien recargaba la página.
router.use((req, res, next) => {
  if (req.method !== 'GET') {
    limpiarCacheVentas();
    res.on('finish', limpiarCacheVentas);
  }
  next();
});
const ESTADOS_GRAB_OK    = ['pendiente','agendado','grabando','grabado','observado','revisado','corta_llamada','suplantacion','no_desea','no_contesta','buzon','buzon_voz','esperando_tercero','corregir_sec'];
// La biometría reemplaza al audio: una venta GRABADO por biometría no necesita MP3.
const TIPOS_GRABACION_OK = ['audio','biometria','biometria_aislada'];
const ESTADOS_SUPGRAB_OK = ['sin_revisar','aprobado','rechazado','observado','programado','conforme','no_conforme','audio_subido'];
const SUPERVISION_SUPGRAB_OK = ['aprobado','desaprobado'];
const TRAMOS_SEGUIMIENTO_OK = ['AM','PM','PM 3'];
const ESTADOS_VALIDOS_POST  = ['VENTA'];
// Venta Claro de Campo: biometría
const BIOMETRIA_OK = ['SI', 'NO'];
const BIOMETRIA_TIPOS_OK = ['BIOMETRIA', 'BIOMETRIA AISLADA'];
const ESTADOS_VALIDOS_PATCH = [
  'VENTA','GRABADO','APROBADO','VALIDADO','EN_EJECUCION',
  'INSTALADO','CAIDA','RECHAZO_CAMPO','TECNICO_CASA',
  'LEVANTAR_SOT','TECNICOS_CAMINO','INSTALADO_NO_VALIDADO','REASIGNACION','DERIVADO_PLANTA_EXTERNA',
  'PROGRAMADO','PENDIENTE','BLOQUEADO','SIN_AGENDA',
  'CARACTER_ESPECIAL','FRAUDE','ZONA_RESTRINGIDA',
  'ANULADA','OBSERVADA','REPROGRAMADA','NO CONTACTO','RECHAZADA','RECHAZADO',
  'NO_DESEA','NO_CONTESTA','SERVICIO_ACTIVO','BUZON_VOZ','CORTA_LLAMADA',
  'CORREGIR','MALA_OFERTA','RECHAZO_MESA','DESAPROBADO',
];
const ESTADOS_PROGRAMACION = [
  'APROBADO','PROGRAMADO','BLOQUEADO','SIN_AGENDA','CARACTER_ESPECIAL',
  'FRAUDE','ZONA_RESTRINGIDA','INSTALADO','PENDIENTE','CAIDA',
];

function fechaPeruHoy() {
  const ahora = new Date();
  const peru  = new Date(ahora.getTime() + ahora.getTimezoneOffset() * 60000 + (-5 * 60 * 60000));
  return peru.getFullYear() + '-' + String(peru.getMonth() + 1).padStart(2, '0') + '-' + String(peru.getDate()).padStart(2, '0');
}

async function esTelefonoVentaCerradaHoy(db, asessorId, telefono) {
  const hoy = fechaPeruHoy();
  const [rows] = await db.query(
    `SELECT id, fecha, historial FROM leads WHERE asesor_id = ? AND UPPER(tipif_vend) = 'VENTA CERRADA' AND n1 = ?`,
    [asessorId, String(telefono)]
  );
  for (const l of rows) {
    try {
      const hist = JSON.parse(l.historial || '[]');
      const asignaciones = hist.filter(h => h?.fecha && h?.asesor);
      const ultima = asignaciones[asignaciones.length - 1];
      const fechaEntry = ultima?.fecha
        ? String(ultima.fecha).match(/^(\d{4}-\d{2}-\d{2})/)?.[1]
        : String(l.fecha || '').match(/^(\d{4}-\d{2}-\d{2})/)?.[1];
      if (fechaEntry === hoy) return true;
    } catch(e) { /* skip */ }
  }
  return false;
}

// ===== MULTER AUDIO =====
const audioDir = path.join(__dirname, '..', 'uploads', 'audios');
if (!fs.existsSync(audioDir)) fs.mkdirSync(audioDir, { recursive: true });

const storage = multer.diskStorage({
  destination: (req, file, cb) => cb(null, audioDir),
  filename:    (req, file, cb) => {
    const ext = path.extname(file.originalname).toLowerCase();
    cb(null, 'venta_' + req.params.id + '_' + Date.now() + ext);
  },
});
const upload = multer({
  storage,
  fileFilter: (req, file, cb) => {
    const esMp3 = path.extname(file.originalname).toLowerCase() === '.mp3'
      && ['audio/mpeg', 'audio/mp3', 'application/octet-stream'].includes(String(file.mimetype || '').toLowerCase());
    if (esMp3) cb(null, true);
    else cb(new Error('Solo se permite un archivo MP3'));
  },
  limits: { fileSize: 50 * 1024 * 1024 },
});

// ===== MULTER FOTOS =====
const fotosDir = path.join(__dirname, '..', 'uploads', 'fotos');
if (!fs.existsSync(fotosDir)) fs.mkdirSync(fotosDir, { recursive: true });

const storageFotos = multer.diskStorage({
  destination: (req, file, cb) => cb(null, fotosDir),
  filename:    (req, file, cb) => {
    const ext = path.extname(file.originalname).toLowerCase();
    cb(null, 'foto_' + req.params.id + '_' + Date.now() + ext);
  },
});
const uploadFoto = multer({
  storage: storageFotos,
  fileFilter: (req, file, cb) => {
    if (file.mimetype.startsWith('image/') || file.mimetype === 'application/pdf') cb(null, true);
    else cb(new Error('Solo imágenes o PDF'));
  },
  limits: { fileSize: 20 * 1024 * 1024 },
});

// Verifica los primeros bytes para impedir que otro formato sea renombrado a .mp3.
function esArchivoMp3Valido(filePath) {
  try {
    const buffer = Buffer.alloc(3);
    const fd = fs.openSync(filePath, 'r');
    fs.readSync(fd, buffer, 0, 3, 0);
    fs.closeSync(fd);
    return (buffer[0] === 0x49 && buffer[1] === 0x44 && buffer[2] === 0x33)
      || (buffer[0] === 0xFF && (buffer[1] & 0xE0) === 0xE0);
  } catch (e) {
    return false;
  }
}

function salaNormalizada(sala) {
  return String(sala || '').trim().toUpperCase();
}

async function obtenerActor(conn, userId) {
  const [rows] = await conn.query(
    `SELECT id, nombre, cargo, sala, activo FROM usuarios WHERE id = ? LIMIT 1`,
    [userId]
  );
  return rows[0] || null;
}

async function obtenerVentaConAsesor(conn, ventaId, bloquear = false) {
  const [rows] = await conn.query(`
    SELECT v.*,
           u.nombre AS asesor_actual_nombre,
           COALESCE(NULLIF(v.sala_atribucion, ''), u.sala) AS asesor_actual_sala,
           u.sala AS asesor_sala_usuario
      FROM ventas v
      LEFT JOIN usuarios u ON u.id = v.asesor_id
     WHERE v.id = ?
     ${bloquear ? 'FOR UPDATE' : ''}
  `, [ventaId]);
  return rows[0] || null;
}

function supervisorPuedeGestionar(actor, venta) {
  return salaNormalizada(actor?.sala) !== '' &&
    salaNormalizada(actor?.sala) === salaNormalizada(venta?.asesor_actual_sala);
}

const MODULOS_POR_CARGO = {
  asesor: 'Asesor',
  supervisor: 'Supervisor',
  supcampo: 'Supervisor Campo',
  backoffice: 'Back Data',
  validacion: 'Validación',
  grabaciones: 'Grabaciones',
  supgrabaciones: 'Supervisión de grabaciones',
  programacion: 'Programación',
  seguimiento: 'Seguimiento',
  jefatura: 'Jefatura',
  usuarios: 'Gestión de usuarios',
};

const CAMPOS_HISTORIAL = {
  estado: 'Estado de la venta',
  obs_backoffice: 'Observación de Back Data',
  observacion: 'Observación general',
  obs_programacion: 'Observación de Programación',
  sot: 'SOT',
  fecha_programada: 'Fecha programada',
  obs_validacion: 'Observación de Validación',
  obs_supgrab: 'Observación de Supervisión de grabaciones',
  estado_supgrab: 'Revisión de la grabación',
  supervision_supgrab: 'Supervisión de la grabación',
  estado_grab: 'Estado de grabación',
  obs_seguimiento: 'Observación de Seguimiento',
  tramo_seguimiento: 'Tramo de Seguimiento',
  motivo_seguimiento: 'Motivo de Seguimiento',
  tipo_grabacion: 'Tipo de grabación',
  audio_path: 'Archivo de audio',
  sala_atribucion: 'Sala atribuida',
  nombre: 'Nombre del cliente',
  tipo_doc: 'Tipo de documento',
  dni: 'Número de documento',
  email: 'Correo electrónico',
  telefono1: 'Teléfono principal',
  telefono2: 'Teléfono secundario',
  departamento: 'Departamento',
  provincia: 'Provincia',
  distrito: 'Distrito',
  direccion: 'Dirección',
  coordenadas: 'Coordenadas',
  paquete: 'Paquete',
  cuota_inst: 'Cuota de instalación',
  claro_hogar: 'Claro Hogar',
  tecnologia: 'Tecnología',
  full_claro: 'Full Claro',
  cant_decos: 'Cantidad de decos',
  cant_mesh: 'Cantidad de mesh',
  plano: 'Plano',
  fecha_nac: 'Fecha de nacimiento',
  lugar_nac: 'Lugar de nacimiento',
  padre: 'Nombre del padre',
  madre: 'Nombre de la madre',
};

function valorHistorial(valor) {
  if (valor === undefined || valor === null || valor === '') return '—';
  return String(valor);
}

function normalizarEstadoCRM(valor) {
  return String(valor || '').trim().toUpperCase().replace(/_/g, ' ').replace(/\s+/g, ' ');
}

const ESTADOS_VENTA_CAIDA_SEGUIMIENTO = new Set(['CAIDA','RECHAZO','RECHAZO CAMPO','RECHAZO EN CAMPO','RECHAZO MESA','RECHAZO EN MESA','SERVICIO ACTIVO']);
const ESTADOS_VENTA_CAIDA_VALIDACION = new Set(['CORTA LLAMADA','BUZON DE VOZ','CORREGIR','FRAUDE','MALA OFERTA','NO CONTESTA','NO DESEA','SERVICIO ACTIVO','DESAPROBADO']);
// "pendiente" es el estado inicial de la grabación, no una venta caída.
const ESTADOS_VENTA_CAIDA_GRABACION = new Set(['BUZON DE VOZ','BUZON','CORREGIR SEC','CORTA LLAMADA','ESPERANDO TERCERO','NO CONTESTA','NO DESEA','SUPLANTACION']);

function ventaEstaCaida(venta) {
  if (!venta) return false;
  const candidatos = [];
  const agregar = (estados, valor, fecha, prioridad) => {
    const estado = normalizarEstadoCRM(valor);
    if (estado) candidatos.push({ caida: estados.has(estado), fecha: fecha || venta.created_at || '', prioridad });
  };
  const general = normalizarEstadoCRM(venta.estado);
  const validacion = venta.estado_validacion || (['VENTA','VALIDADO'].includes(general) ? general : '');
  agregar(ESTADOS_VENTA_CAIDA_VALIDACION, validacion, venta.fecha_validacion, 1);
  agregar(ESTADOS_VENTA_CAIDA_GRABACION, venta.estado_grab, venta.fecha_grabacion, 2);
  agregar(ESTADOS_VENTA_CAIDA_SEGUIMIENTO, venta.estado, venta.fecha_seguimiento, 3);
  candidatos.sort((a, b) => String(a.fecha).localeCompare(String(b.fecha)) || a.prioridad - b.prioridad);
  return candidatos[candidatos.length - 1]?.caida === true;
}

async function completarEstadoVentaCaida(conn, venta) {
  if (!venta?.id) return venta;
  const [eventos] = await conn.query(`
    SELECT tipo, modulo, campo, valor_nuevo, created_at
    FROM venta_historial
    WHERE venta_id = ?
      AND (
        (campo = 'estado' AND tipo = 'CAMBIO_VALIDACION')
        OR campo = 'estado_grab'
        OR (modulo = 'Seguimiento' AND campo IN ('estado','motivo_seguimiento','tramo_seguimiento'))
      )
    ORDER BY id ASC
  `, [venta.id]);
  const completa = { ...venta };
  for (const evento of eventos) {
    if (evento.campo === 'estado' && evento.tipo === 'CAMBIO_VALIDACION') {
      completa.estado_validacion = evento.valor_nuevo;
      completa.fecha_validacion = evento.created_at;
    }
    if (evento.campo === 'estado_grab') completa.fecha_grabacion = evento.created_at;
    if (evento.modulo === 'Seguimiento') completa.fecha_seguimiento = evento.created_at;
  }
  return completa;
}

let expiracionProgramacionesEnCurso = null;
let ultimaExpiracionProgramaciones = 0;

async function expirarProgramacionesVencidas() {
  if (Date.now() - ultimaExpiracionProgramaciones < 30000) return;
  if (expiracionProgramacionesEnCurso) return expiracionProgramacionesEnCurso;
  ultimaExpiracionProgramaciones = Date.now();
  expiracionProgramacionesEnCurso = db.query(`
    UPDATE ventas
       SET estado = 'VALIDADO',
           estado_supgrab = 'no_conforme',
           estado_grab = 'pendiente',
           programacion_expira_at = NULL
     WHERE LOWER(TRIM(COALESCE(estado_supgrab, ''))) = 'programado'
       AND programacion_expira_at IS NOT NULL
       AND programacion_expira_at <= NOW()
       AND seguimiento_ingresado_at IS NULL
  `).catch(error => {
    console.error('[EXPIRAR PROGRAMACIONES]', error.message);
  }).finally(() => {
    expiracionProgramacionesEnCurso = null;
  });
  return expiracionProgramacionesEnCurso;
}

function actualizarDocumentoEnTexto(texto, documento) {
  const actual = String(texto || '').trim();
  const patron = /\b(?:DNI|CE|RUC)\s*:\s*\d+/gi;
  if (!documento) return actual.replace(patron, '').replace(/^\s*\|\s*|\s*\|\s*$/g, '').trim();
  if (patron.test(actual)) return actual.replace(patron, documento);
  return actual ? `${actual} | ${documento}` : documento;
}

async function sincronizarDocumentoConBackData(conn, venta, tipoDocNuevo, dniNuevo, telefonoNuevo) {
  const tipo = String(tipoDocNuevo || venta.tipo_doc || 'DNI').trim().toUpperCase();
  const numeroDoc = String(dniNuevo ?? venta.dni ?? '').trim();
  const documento = numeroDoc ? `${tipo}: ${numeroDoc}` : '';
  const telefonos = [...new Set([venta.telefono1, telefonoNuevo].map(v => String(v || '').replace(/\D/g, '')).filter(Boolean))];
  if (!telefonos.length) return 0;
  const condiciones = telefonos.map(() => `n1_normalizado=?`).join(' OR ');
  const [leads] = await conn.query(`SELECT id, obs_asesor, historial FROM leads WHERE ${condiciones} FOR UPDATE`, telefonos);
  for (const lead of leads) {
    let historial = [];
    try { historial = JSON.parse(lead.historial || '[]'); } catch { historial = []; }
    historial = historial.map(item => {
      if (!item || typeof item !== 'object') return item;
      const actualizado = { ...item };
      if (Number(item.ventaId) === Number(venta.id) || item.ventaCompleta === true) actualizado.documento = documento;
      for (const campo of ['obsAsesorPersonal','obsAsesorAntes']) {
        if (actualizado[campo] != null) actualizado[campo] = actualizarDocumentoEnTexto(actualizado[campo], documento);
      }
      return actualizado;
    });
    await conn.query(`UPDATE leads SET obs_asesor=?, historial=? WHERE id=?`, [
      actualizarDocumentoEnTexto(lead.obs_asesor, documento),
      JSON.stringify(historial),
      lead.id,
    ]);
  }
  return leads.length;
}

async function registrarHistorial(conn, ventaId, actor, evento = {}) {
  if (!actor) throw new Error('No se pudo identificar al usuario que realizó el cambio.');
  await conn.query(`
    INSERT INTO venta_historial (
      venta_id, tipo, modulo, campo, etiqueta,
      valor_anterior, valor_nuevo, descripcion,
      usuario_id, usuario_nombre, usuario_cargo, usuario_sala
    ) VALUES (?,?,?,?,?,?,?,?,?,?,?,?)
  `, [
    ventaId,
    evento.tipo || 'ACTUALIZACION',
    evento.modulo || MODULOS_POR_CARGO[actor.cargo] || actor.cargo || 'Sistema',
    evento.campo || null,
    evento.etiqueta || (evento.campo ? CAMPOS_HISTORIAL[evento.campo] : null),
    evento.valorAnterior === undefined ? null : valorHistorial(evento.valorAnterior),
    evento.valorNuevo === undefined ? null : valorHistorial(evento.valorNuevo),
    evento.descripcion || null,
    actor.id || null,
    actor.nombre || actor.usuario || 'Usuario',
    actor.cargo || 'sistema',
    actor.sala || null,
  ]);
}

// ===== POST /api/ventas =====
router.post('/', auth(['asesor','campo','backoffice','jefatura','usuarios']), async (req, res) => {
  let conn;
  try {
    const v = req.body;

    const errores = validar([
      errorTexto(v.nombre,  'nombre',  { requerido: true, max: 150 }),
      errorTexto(v.dni,     'dni',     { requerido: true }),
      errorDni(v.dni, v.tipoDoc || 'DNI'),
      errorTexto(v.email,   'email',   { requerido: true, max: 150 }),
      errorEmail(v.email),
      errorEnum(v.tipoDoc, 'tipoDoc', TIPO_DOC_OK),
      errorTexto(v.telefono1, 'telefono1', { requerido: true, max: 20 }),
      errorTexto(v.telefono2, 'telefono2', { max: 20 }),
      errorTexto(v.departamento, 'departamento', { requerido: true, max: 100 }),
      errorTexto(v.provincia, 'provincia', { requerido: true, max: 100 }),
      errorTexto(v.distrito, 'distrito', { requerido: true, max: 100 }),
      errorTexto(v.direccion, 'direccion', { requerido: true, max: 1000 }),
      errorTexto(v.coordenadas, 'coordenadas', { requerido: true, max: 255 }),
      errorTexto(v.fechaNac, 'fechaNac', { max: 10 }),
      errorFecha(v.fechaNac, 'fechaNac'),
      errorTexto(v.lugarNac, 'lugarNac', { max: 150 }),
      errorTexto(v.padre, 'padre', { requerido: true, max: 150 }),
      errorTexto(v.madre, 'madre', { requerido: true, max: 150 }),
      errorTexto(v.cuotaInstalacion, 'cuotaInstalacion', { requerido: true, max: 100 }),
      errorTexto(v.hogar, 'hogar', { requerido: true, max: 150 }),
      errorEnum(v.predio, 'predio', ['HORIZONTAL', 'VERTICAL']),
      // Biometría: obligatoria para el vendedor de Campo; si es SI, se exige el tipo.
      (String(req.user.cargo || '').toLowerCase() === 'campo' && !String(v.biometria || '').trim())
        ? 'Indica si la venta es con biometría (Sí o No)' : null,
      errorEnum(v.biometria, 'biometria', BIOMETRIA_OK),
      (String(v.biometria || '').toUpperCase() === 'SI' && !String(v.biometriaTipo || '').trim())
        ? 'Selecciona el tipo de biometría (Biometría o Biometría aislada)' : null,
      errorEnum(v.biometriaTipo, 'biometriaTipo', BIOMETRIA_TIPOS_OK),
      errorTexto(v.tec, 'tecnologia', { requerido: true, max: 100 }),
      errorTexto(v.paquete, 'paquete', { requerido: true, max: 255 }),
      errorOferta(v.tipoOferta, v.predio),
      errorTexto(v.full, 'fullClaro', { requerido: true, max: 20 }),
      errorTexto(v.plano, 'plano', { requerido: true, max: 100 }),
      errorTexto(v.obs, 'observacion', { requerido: true, max: 1000 }),
      errorEnteroPositivo(v.cantDecos, 'cantDecos', { max: 10 }),
      errorEnteroPositivo(v.cantMesh,  'cantMesh',  { max: 10 }),
    ]);
    if (errores) return res.status(400).json({ ok: false, mensaje: errores[0], errores });

    if (v.telefono1 && !/^\d+$/.test(String(v.telefono1)))
      return res.status(400).json({ ok: false, mensaje: 'El teléfono de contacto solo puede contener números.' });
    if (v.telefono2 && !/^\d+$/.test(String(v.telefono2)))
      return res.status(400).json({ ok: false, mensaje: 'El teléfono de referencia solo puede contener números.' });

    const errTelRef = errorTelefonoReferencia(v.telefono2);
    if (errTelRef) return res.status(400).json({ ok: false, mensaje: errTelRef });

    if (v.telefono2 && String(v.telefono1).trim() === String(v.telefono2).trim())
      return res.status(400).json({ ok: false, mensaje: 'El telefono de referencia debe ser diferente al telefono principal.' });

    if (esCargoAsesor(req.user.cargo) && !v.telefono1)
      return res.status(400).json({ ok: false, mensaje: 'El Teléfono Contacto es obligatorio.' });
    const estadoFinal = esCargoAsesor(req.user.cargo) ? 'VENTA' : (v.estado || 'VENTA').toUpperCase();
    if (!ESTADOS_VALIDOS_POST.includes(estadoFinal))
      return res.status(400).json({ ok: false, mensaje: `Estado inválido al crear. Solo se permite: ${ESTADOS_VALIDOS_POST.join(', ')}` });

    conn = await db.getConnection();
    await conn.beginTransaction();

    let leadVenta = null;
    let cicloVentaAbierto = null;
    let asesorVentaId = Number(req.user.id);
    let nombreAsesor = req.user.nombre || req.user.usuario || 'Asesor';
    let salaAtribucion = null;

    // La vista delegada conserva el token de Jefatura/Backoffice. La venta
    // debe pertenecer al asesor asignado al lead, no al usuario administrador.
    if (v.leadId) {
      const [leads] = await conn.query(
        `SELECT * FROM leads WHERE id = ? AND TRIM(n1) = ? FOR UPDATE`,
        [v.leadId, String(v.telefono1).trim()]
      );
      if (!leads.length) {
        await conn.rollback();
        return res.status(400).json({ ok: false, mensaje: 'El número seleccionado no corresponde al lead indicado.' });
      }
      leadVenta = leads[0];
      const [ciclos] = await conn.query(`
        SELECT * FROM lead_ciclos_venta
        WHERE lead_id=? AND estado='ABIERTO'
        ORDER BY id DESC LIMIT 1 FOR UPDATE
      `, [leadVenta.id]);
      cicloVentaAbierto = ciclos[0] || null;

      if (!esCargoAsesor(req.user.cargo)) {
        if (!leadVenta.asesor_id) {
          await conn.rollback();
          return res.status(400).json({ ok: false, mensaje: 'El lead no tiene un asesor asignado.' });
        }
        asesorVentaId = Number(leadVenta.asesor_id);
        nombreAsesor = leadVenta.asesor_nombre || nombreAsesor;
      }
    } else if (!esCargoAsesor(req.user.cargo) && (v.asesor_id || v.asesorId)) {
      const asesorSolicitado = Number(v.asesor_id || v.asesorId);
      const [asesores] = await conn.query(
        `SELECT id, nombre FROM usuarios WHERE id = ? AND cargo IN ('asesor', 'campo') AND activo = 1 LIMIT 1`,
        [asesorSolicitado]
      );
      if (!asesores.length) {
        await conn.rollback();
        return res.status(400).json({ ok: false, mensaje: 'El asesor indicado no existe o no está activo.' });
      }
      asesorVentaId = Number(asesores[0].id);
      nombreAsesor = asesores[0].nombre || nombreAsesor;
    }

    if (esCargoAsesor(req.user.cargo)) {
      const [usuarios] = await conn.query(`SELECT nombre, sala FROM usuarios WHERE id = ? LIMIT 1`, [req.user.id]);
      nombreAsesor = usuarios[0]?.nombre || nombreAsesor;
      salaAtribucion = usuarios[0]?.sala || null;
      if (leadVenta) {
        let historial = [];
        try { historial = JSON.parse(leadVenta.historial || '[]'); } catch { historial = []; }
        const participo = leadVenta.asesor_id === req.user.id || historial.some(h =>
          (h?.asesor || '').trim() === nombreAsesor.trim() || (h?.asesorAnterior || '').trim() === nombreAsesor.trim()
        );
        if (!participo) {
          await conn.rollback();
          return res.status(403).json({ ok: false, mensaje: 'No puedes registrar una venta con un número que no trabajaste.' });
        }
      } else {
        const valido = await esTelefonoVentaCerradaHoy(conn, req.user.id, v.telefono1);
        if (!valido) {
          await conn.rollback();
          return res.status(400).json({ ok: false, mensaje: 'El teléfono de contacto no corresponde a una VENTA CERRADA del día para este asesor.' });
        }
      }
      const [yaUsado] = await conn.query(
        `SELECT * FROM ventas
          WHERE telefono1 = ?
          ORDER BY id DESC LIMIT 1 FOR UPDATE`,
        [String(v.telefono1).trim()]
      );
      const ultimaVenta = yaUsado.length ? await completarEstadoVentaCaida(conn, yaUsado[0]) : null;
      if (ultimaVenta && !ventaEstaCaida(ultimaVenta) && !cicloVentaAbierto) {
        await conn.rollback();
        return res.status(400).json({ ok: false, mensaje: 'Este número ya fue registrado en otra venta. No puede ser usado nuevamente.' });
      }
    }
    if (!salaAtribucion) {
      const [asesoresVenta] = await conn.query(`SELECT sala FROM usuarios WHERE id = ? LIMIT 1`, [asesorVentaId]);
      salaAtribucion = asesoresVenta[0]?.sala || null;
    }

    const [result] = await conn.query(`
      INSERT INTO ventas (
        asesor_id, asesor_nombre, tipo_doc, dni, nombre, email,
        telefono1, telefono2, departamento, provincia, distrito,
        direccion, coordenadas, fecha_nac, lugar_nac, padre, madre,
        cuota_inst, claro_hogar, predio, tecnologia, paquete,
        full_claro, cant_decos, cant_mesh, plano, estado, observacion,
        lead_id, lead_ciclo_id, sala_atribucion, biometria, biometria_tipo, tipo_oferta
      ) VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)
    `, [
      asesorVentaId, nombreAsesor, v.tipoDoc||'DNI', v.dni||null, v.nombre||null, v.email||null,
      v.telefono1||null, v.telefono2||null, v.departamento||null,
      v.provincia||null, v.distrito||null, v.direccion||null,
      v.coordenadas||null, v.fechaNac||null, v.lugarNac||null,
      v.padre||null, v.madre||null,
      v.cuotaInstalacion||null, v.hogar||null, v.predio||null, v.tec||null,
      v.paquete||null, v.full||null,
      parseInt(v.cantDecos)||0, parseInt(v.cantMesh)||0,
      v.plano||null, estadoFinal, v.obs||null,
      leadVenta?.id || null, cicloVentaAbierto?.id || null, salaAtribucion,
      v.biometria ? String(v.biometria).toUpperCase() : null,
      String(v.biometria || '').toUpperCase() === 'SI' && v.biometriaTipo ? String(v.biometriaTipo).toUpperCase() : null,
      v.tipoOferta || OFERTA_DEFECTO,
    ]);

    if (leadVenta) {
      let historial = [];
      try { historial = JSON.parse(leadVenta.historial || '[]'); } catch { historial = []; }
      const ahora = new Date();
      const peru = new Date(ahora.getTime() + ahora.getTimezoneOffset()*60000 + (-5*60*60000));
      const hora = String(peru.getHours()).padStart(2,'0') + ':' + String(peru.getMinutes()).padStart(2,'0');
      const fecha = fechaPeruHoy();
      historial.push({
        tipo: 'TIPIF_VEND', asesor: nombreAsesor, tipif: 'VENTA CERRADA',
        ts: Date.now(), hora, fecha, ventaCompleta: true, ventaId: result.insertId,
        cicloId:cicloVentaAbierto?.id || null, numeroCiclo:cicloVentaAbierto?.numero_ciclo || 1,
      });
      if (cicloVentaAbierto) {
        historial.push({
          tipo:'CICLO_VENTA', subtipo:'OTRA_DIRECCION', accion:'CIERRE',
          cicloId:cicloVentaAbierto.id, numeroCiclo:cicloVentaAbierto.numero_ciclo,
          ventaId:result.insertId, asesor:nombreAsesor, direccion:v.direccion || '', distrito:v.distrito || '',
          realizadoPor:nombreAsesor, realizadoPorUsuario:req.user.usuario || '', realizadoPorId:req.user.id,
          fecha, hora, ts:Date.now(),
        });
        await conn.query(`UPDATE lead_ciclos_venta SET estado='CERRADO', venta_id=?, cerrado_at=NOW() WHERE id=?`, [result.insertId, cicloVentaAbierto.id]);
      }
      for (let i = historial.length - 2; i >= 0; i--) {
        const h = historial[i];
        if ((h?.asesorAnterior || '').trim() === nombreAsesor.trim()) {
          h.tipifVendAntes = 'VENTA CERRADA';
          break;
        }
      }
      const doc = `${v.tipoDoc || 'DNI'}: ${String(v.dni || '').trim()}`;
      const obsFinal = doc;
      await conn.query(
        `UPDATE leads SET asesor_id=?, asesor_nombre=?, sin_asignar=0, tipif_vend='VENTA CERRADA', tipif_hora=?, obs_asesor=?, historial=? WHERE id=?`,
        [asesorVentaId, nombreAsesor, hora, obsFinal, JSON.stringify(historial), leadVenta.id]
      );
    }

    await conn.commit();
    res.json({ ok: true, id: result.insertId, asesor_id: asesorVentaId, mensaje: 'Venta guardada' });
  } catch(e) {
    if (conn) await conn.rollback().catch(() => {});
    console.error(e);
    res.status(500).json({ ok: false, mensaje: 'Error al guardar venta' });
  } finally {
    if (conn) conn.release();
  }
});

let promesaTablaCalidad;
function asegurarTablaCalidad() {
  if (!promesaTablaCalidad) {
    promesaTablaCalidad = (async () => {
      await db.query(`
      CREATE TABLE IF NOT EXISTS calidad_gestiones (
        venta_id INT NOT NULL PRIMARY KEY,
        llamada VARCHAR(40) NOT NULL DEFAULT 'PENDIENTE',
        whatsapp VARCHAR(40) NOT NULL DEFAULT 'PENDIENTE',
        servicio_internet VARCHAR(80) NOT NULL DEFAULT 'PENDIENTE',
        servicio_instalacion VARCHAR(80) NOT NULL DEFAULT 'PENDIENTE',
        ofrecieron_adicionales VARCHAR(60) NOT NULL DEFAULT 'PENDIENTE',
        adicional VARCHAR(40) NOT NULL DEFAULT 'PENDIENTE',
        estado_cliente VARCHAR(60) NOT NULL DEFAULT 'PENDIENTE',
        actualizado_por_id INT NULL,
        actualizado_por_nombre VARCHAR(150) NULL,
        updated_at TIMESTAMP NOT NULL DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP
      ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci
      `);
      const [columnas] = await db.query('SHOW COLUMNS FROM calidad_gestiones');
      const existentes = new Set(columnas.map(columna => columna.Field));
      const nuevas = [
        ['asignado_a_id', 'INT NULL'],
        ['asignado_a_nombre', 'VARCHAR(150) NULL'],
        ['asignado_at', 'DATETIME NULL'],
        ['comentario', 'TEXT NULL'],
        ['tratamiento_at', 'DATETIME NULL'],
      ];
      for (const [columna, definicion] of nuevas) {
        if (!existentes.has(columna)) await db.query(`ALTER TABLE calidad_gestiones ADD COLUMN ${columna} ${definicion}`);
      }
      await db.query(`
        CREATE TABLE IF NOT EXISTS calidad_historial (
          id INT NOT NULL AUTO_INCREMENT PRIMARY KEY,
          venta_id INT NOT NULL,
          campo VARCHAR(60) NOT NULL,
          valor_anterior TEXT NULL,
          valor_nuevo TEXT NULL,
          usuario_id INT NULL,
          usuario_nombre VARCHAR(150) NULL,
          created_at TIMESTAMP NOT NULL DEFAULT CURRENT_TIMESTAMP,
          INDEX idx_calidad_historial_venta (venta_id, created_at)
        ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci
      `);
    })().catch(error => { promesaTablaCalidad = null; throw error; });
  }
  return promesaTablaCalidad;
}

let promesaTablaCobranza;
function asegurarTablaCobranza() {
  if (!promesaTablaCobranza) {
    promesaTablaCobranza = (async () => {
      await db.query(`
      CREATE TABLE IF NOT EXISTS cobranza_gestiones (
        venta_id INT NOT NULL PRIMARY KEY,
        ciclo_facturacion INT NULL,
        codigo_pago VARCHAR(60) NULL,
        recibo1_tipificacion VARCHAR(20) NOT NULL DEFAULT 'PENDIENTE',
        recibo2_tipificacion VARCHAR(20) NOT NULL DEFAULT 'PENDIENTE',
        recibo3_tipificacion VARCHAR(20) NOT NULL DEFAULT 'PENDIENTE',
        recibo4_tipificacion VARCHAR(20) NOT NULL DEFAULT 'PENDIENTE',
        recibo5_tipificacion VARCHAR(20) NOT NULL DEFAULT 'PENDIENTE',
        recibo6_tipificacion VARCHAR(20) NOT NULL DEFAULT 'PENDIENTE',
        actualizado_por_id INT NULL,
        actualizado_por_nombre VARCHAR(150) NULL,
        updated_at TIMESTAMP NOT NULL DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP
      ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci
      `);
      const [columnasCobranza] = await db.query('SHOW COLUMNS FROM cobranza_gestiones');
      const existentesCobranza = new Set(columnasCobranza.map(columna => columna.Field));
      const nuevasCobranza = [
        ['comentario', 'TEXT NULL'],
        ['recibo1_tipificacion_llamada', 'VARCHAR(40) NULL'],
        ['recibo1_fecha_llamada', 'DATETIME NULL'],
        ['recibo2_tipificacion_llamada', 'VARCHAR(40) NULL'],
        ['recibo2_fecha_llamada', 'DATETIME NULL'],
        ['recibo3_tipificacion_llamada', 'VARCHAR(40) NULL'],
        ['recibo3_fecha_llamada', 'DATETIME NULL'],
        ['recibo4_tipificacion_llamada', 'VARCHAR(40) NULL'],
        ['recibo4_fecha_llamada', 'DATETIME NULL'],
        ['recibo5_tipificacion_llamada', 'VARCHAR(40) NULL'],
        ['recibo5_fecha_llamada', 'DATETIME NULL'],
        ['recibo6_tipificacion_llamada', 'VARCHAR(40) NULL'],
        ['recibo6_fecha_llamada', 'DATETIME NULL'],
        ['gestionado_en', 'DATETIME NULL'],
        ['monto_adeudado', 'DECIMAL(10,2) NULL'],
        ['monto_pagado_en', 'DATETIME NULL'],
        ['recibo1_comentario', 'TEXT NULL'],
        ['recibo2_comentario', 'TEXT NULL'],
        ['recibo3_comentario', 'TEXT NULL'],
        ['recibo4_comentario', 'TEXT NULL'],
        ['recibo5_comentario', 'TEXT NULL'],
        ['recibo6_comentario', 'TEXT NULL'],
      ];
      for (const [columna, definicion] of nuevasCobranza) {
        if (!existentesCobranza.has(columna)) await db.query(`ALTER TABLE cobranza_gestiones ADD COLUMN ${columna} ${definicion}`);
      }
      await db.query(`
        CREATE TABLE IF NOT EXISTS cobranza_historial (
          id INT NOT NULL AUTO_INCREMENT PRIMARY KEY,
          venta_id INT NOT NULL,
          campo VARCHAR(60) NOT NULL,
          valor_anterior TEXT NULL,
          valor_nuevo TEXT NULL,
          usuario_id INT NULL,
          usuario_nombre VARCHAR(150) NULL,
          created_at TIMESTAMP NOT NULL DEFAULT CURRENT_TIMESTAMP,
          INDEX idx_cobranza_historial_venta (venta_id, created_at)
        ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci
      `);
    })().catch(error => { promesaTablaCobranza = null; throw error; });
  }
  return promesaTablaCobranza;
}

// Listado de solo lectura para Cobranzas. Una venta entra desde el momento en
// que alcanzó por primera vez un estado de instalación y permanece disponible
// aunque luego avance a otro estado operativo.
router.get('/cobranzas-listado', auth(['cobranzas','calidad','supcalidad','jefatura']), async (req, res) => {
  try {
    // Jefatura puede supervisar estos campos únicamente al entrar al módulo
    // mediante Accesos directos; la escritura continúa reservada a Calidad.
    const incluyeCalidad = ['calidad','supcalidad'].includes(req.user.cargo);
    const incluyeCobranza = req.user.cargo === 'cobranzas' || (req.user.permisos || []).includes('cobranzas');
    if (incluyeCalidad) await asegurarTablaCalidad();
    if (incluyeCobranza) await asegurarTablaCobranza();
    const camposCalidad = incluyeCalidad ? `,
             COALESCE(cg.llamada, 'PENDIENTE') AS calidad_llamada,
             COALESCE(cg.whatsapp, 'PENDIENTE') AS calidad_whatsapp,
             COALESCE(cg.servicio_internet, 'PENDIENTE') AS calidad_servicio_internet,
             COALESCE(cg.servicio_instalacion, 'PENDIENTE') AS calidad_servicio_instalacion,
             COALESCE(cg.ofrecieron_adicionales, 'PENDIENTE') AS calidad_ofrecieron_adicionales,
             COALESCE(cg.adicional, 'PENDIENTE') AS calidad_adicional,
             COALESCE(cg.estado_cliente, 'PENDIENTE') AS calidad_estado_cliente,
             cg.asignado_a_id AS calidad_asignado_a_id,
             cg.asignado_a_nombre AS calidad_asignado_a_nombre,
             cg.asignado_at AS calidad_asignado_at,
             cg.comentario AS calidad_comentario,
             cg.tratamiento_at AS calidad_tratamiento_at,
             cg.actualizado_por_nombre AS calidad_actualizado_por_nombre,
             cg.updated_at AS calidad_updated_at` : '';
    const camposCobranza = incluyeCobranza ? `,
             cb.ciclo_facturacion AS cobranza_ciclo_facturacion,
             cb.codigo_pago AS cobranza_codigo_pago,
             COALESCE(cb.recibo1_tipificacion, 'PENDIENTE') AS cobranza_recibo1_tipificacion,
             COALESCE(cb.recibo2_tipificacion, 'PENDIENTE') AS cobranza_recibo2_tipificacion,
             COALESCE(cb.recibo3_tipificacion, 'PENDIENTE') AS cobranza_recibo3_tipificacion,
             COALESCE(cb.recibo4_tipificacion, 'PENDIENTE') AS cobranza_recibo4_tipificacion,
             COALESCE(cb.recibo5_tipificacion, 'PENDIENTE') AS cobranza_recibo5_tipificacion,
             COALESCE(cb.recibo6_tipificacion, 'PENDIENTE') AS cobranza_recibo6_tipificacion,
             cb.comentario AS cobranza_comentario,
             cb.recibo1_tipificacion_llamada AS cobranza_recibo1_tipificacion_llamada,
             cb.recibo1_fecha_llamada AS cobranza_recibo1_fecha_llamada,
             cb.recibo2_tipificacion_llamada AS cobranza_recibo2_tipificacion_llamada,
             cb.recibo2_fecha_llamada AS cobranza_recibo2_fecha_llamada,
             cb.recibo3_tipificacion_llamada AS cobranza_recibo3_tipificacion_llamada,
             cb.recibo3_fecha_llamada AS cobranza_recibo3_fecha_llamada,
             cb.recibo4_tipificacion_llamada AS cobranza_recibo4_tipificacion_llamada,
             cb.recibo4_fecha_llamada AS cobranza_recibo4_fecha_llamada,
             cb.recibo5_tipificacion_llamada AS cobranza_recibo5_tipificacion_llamada,
             cb.recibo5_fecha_llamada AS cobranza_recibo5_fecha_llamada,
             cb.recibo6_tipificacion_llamada AS cobranza_recibo6_tipificacion_llamada,
             cb.recibo6_fecha_llamada AS cobranza_recibo6_fecha_llamada,
             cb.actualizado_por_nombre AS cobranza_actualizado_por_nombre,
             cb.gestionado_en AS cobranza_gestionado_en,
             cb.monto_adeudado AS cobranza_monto_adeudado,
             cb.monto_pagado_en AS cobranza_monto_pagado_en,
             cb.recibo1_comentario AS cobranza_recibo1_comentario,
             cb.recibo2_comentario AS cobranza_recibo2_comentario,
             cb.recibo3_comentario AS cobranza_recibo3_comentario,
             cb.recibo4_comentario AS cobranza_recibo4_comentario,
             cb.recibo5_comentario AS cobranza_recibo5_comentario,
             cb.recibo6_comentario AS cobranza_recibo6_comentario,
             cb.updated_at AS cobranza_updated_at` : '';
    const joinCalidad = incluyeCalidad ? 'LEFT JOIN calidad_gestiones cg ON cg.venta_id = v.id' : '';
    const joinCobranza = incluyeCobranza ? 'LEFT JOIN cobranza_gestiones cb ON cb.venta_id = v.id' : '';
    // Calidad solo debe ver clientes cuyo estado ACTUAL siga siendo de instalación
    // (si la venta cayó/fue rechazada después de instalada, sale del listado de Calidad).
    // Cobranza sí conserva la lógica histórica: una vez instalada, permanece disponible
    // para gestión de cobranza aunque el estado operativo avance después.
    const soloInstaladoActual = incluyeCalidad && !incluyeCobranza;
    const filtroInstalado = soloInstaladoActual
      ? `REPLACE(UPPER(TRIM(COALESCE(v.estado, ''))), '_', ' ') IN
             ('INSTALADO', 'INSTALADO NO VALIDADO', 'REASIGNACION')`
      : `inst.fecha_instalacion IS NOT NULL
          OR REPLACE(UPPER(TRIM(COALESCE(v.estado, ''))), '_', ' ') IN
             ('INSTALADO', 'INSTALADO NO VALIDADO', 'REASIGNACION')`;
    const [data] = await db.query(`
      SELECT v.id, v.nombre, v.dni, v.sot, v.telefono1, v.telefono2, v.paquete, v.canal,
             COALESCE(u.nombre, v.asesor_nombre) AS vendedor_nombre${camposCalidad}${camposCobranza},
             COALESCE(inst.fecha_instalacion,
               CASE WHEN REPLACE(UPPER(TRIM(COALESCE(v.estado, ''))), '_', ' ') IN
                 ('INSTALADO', 'INSTALADO NO VALIDADO', 'REASIGNACION')
               THEN v.created_at END
             ) AS fecha_instalacion
        FROM ventas v
        LEFT JOIN usuarios u ON u.id = v.asesor_id
        ${joinCalidad}
        ${joinCobranza}
        LEFT JOIN (
          SELECT venta_id, MIN(created_at) AS fecha_instalacion
            FROM venta_historial
           WHERE campo = 'estado'
             AND REPLACE(UPPER(TRIM(COALESCE(valor_nuevo, ''))), '_', ' ') IN
                 ('INSTALADO', 'INSTALADO NO VALIDADO', 'REASIGNACION')
           GROUP BY venta_id
        ) inst ON inst.venta_id = v.id
       WHERE (${filtroInstalado})
         AND UPPER(TRIM(COALESCE(v.canal, ''))) <> 'KELS'
       ORDER BY fecha_instalacion DESC, v.id DESC
    `);
    const [usuariosCalidad] = incluyeCalidad
      ? await db.query(`SELECT id, nombre, cargo FROM usuarios WHERE cargo IN ('calidad','supcalidad') AND activo=1 ORDER BY nombre`)
      : [[]];
    res.json({ ok: true, data, usuariosCalidad });
  } catch (e) {
    console.error('[GET /ventas/cobranzas-listado]', e.message || e);
    res.status(500).json({ ok: false, mensaje: 'Error al obtener clientes instalados' });
  }
});

const CALIDAD_CAMPOS = {
  llamada: ['PENDIENTE','CONTESTA','NO CONTESTA','APAGADO','CORTA LLAMADA'],
  whatsapp: ['PENDIENTE','SE ENVIA','TIENE','NO TIENE'],
  servicio_internet: ['PENDIENTE','TODO CORRECTO','INTERMITENCIAS CON EL SERVICIO','NO RECONOCE LA TITULARIDAD','NO ES LA MISMA VELOCIDAD CONTRATADA','PROBLEMA SOLUCIONADO','OTROS'],
  servicio_instalacion: ['PENDIENTE','TODO CORRECTO','INTERMITENCIAS CON EL SERVICIO','NO RECONOCE LA TITULARIDAD','NO ES LA MISMA VELOCIDAD CONTRATADA','PROBLEMA SOLUCIONADO','OTROS'],
  ofrecieron_adicionales: ['PENDIENTE','NO','SI','SI, PERO NO SE BRINDO'],
  adicional: ['PENDIENTE','IPTV','NETFLIX','STAR+','DISNEY+','OTROS','CRUNCHYROLL','REPETIDOR'],
  estado_cliente: ['PENDIENTE','SATISFECHO','REGULAR','INSATISFECHO','OBSERVADO','NO RECONOCE EL SERVICIO','BAJA'],
};

router.patch('/calidad/:id', auth(['calidad','supcalidad']), async (req, res) => {
  try {
    if (!['calidad','supcalidad'].includes(req.user.cargo) || req.user.accesoDirectoJefatura) {
      return res.status(403).json({ ok:false, mensaje:'Esta gestión es exclusiva del área de Calidad' });
    }
    await asegurarTablaCalidad();
    const ventaId = Number(req.params.id);
    const campo = String(req.body?.campo || '').trim();
    const valor = String(req.body?.valor || '').trim().toUpperCase();
    if (!Number.isInteger(ventaId) || ventaId <= 0 || !CALIDAD_CAMPOS[campo] || !CALIDAD_CAMPOS[campo].includes(valor)) {
      return res.status(400).json({ ok:false, mensaje:'Tipificación de Calidad no válida' });
    }
    const [venta] = await db.query(`SELECT v.id, cg.${campo} AS valor_anterior FROM ventas v LEFT JOIN calidad_gestiones cg ON cg.venta_id=v.id WHERE v.id=? LIMIT 1`, [ventaId]);
    if (!venta.length) return res.status(404).json({ ok:false, mensaje:'Cliente no encontrado' });
    await db.query(`
      INSERT INTO calidad_gestiones (venta_id, ${campo}, tratamiento_at, actualizado_por_id, actualizado_por_nombre)
      VALUES (?, ?, NOW(), ?, ?)
      ON DUPLICATE KEY UPDATE ${campo}=VALUES(${campo}), actualizado_por_id=VALUES(actualizado_por_id),
        actualizado_por_nombre=VALUES(actualizado_por_nombre), tratamiento_at=COALESCE(tratamiento_at, NOW()), updated_at=CURRENT_TIMESTAMP
    `, [ventaId, valor, req.user.id, req.user.nombre || req.user.usuario || 'Calidad']);
    await db.query(`INSERT INTO calidad_historial (venta_id,campo,valor_anterior,valor_nuevo,usuario_id,usuario_nombre) VALUES (?,?,?,?,?,?)`,
      [ventaId, campo, venta[0].valor_anterior || 'PENDIENTE', valor, req.user.id, req.user.nombre || req.user.usuario || 'Calidad']);
    res.json({ ok:true, campo, valor });
  } catch (e) {
    console.error('[PATCH /ventas/calidad/:id]', e.message || e);
    res.status(500).json({ ok:false, mensaje:'Error al guardar la tipificación de Calidad' });
  }
});

router.patch('/calidad/:id/asignar', auth(['calidad','supcalidad']), async (req, res) => {
  try {
    if (!['calidad','supcalidad'].includes(req.user.cargo) || req.user.accesoDirectoJefatura) {
      return res.status(403).json({ ok:false, mensaje:'Esta gestión es exclusiva del área de Calidad' });
    }
    await asegurarTablaCalidad();
    const ventaId = Number(req.params.id);
    const usuarioId = Number(req.body?.usuario_id);
    if (!Number.isInteger(ventaId) || ventaId <= 0 || !Number.isInteger(usuarioId) || usuarioId <= 0) {
      return res.status(400).json({ ok:false, mensaje:'Selecciona un responsable de Calidad válido' });
    }
    const [[venta], [usuario]] = await Promise.all([
      db.query('SELECT v.id, cg.asignado_a_nombre FROM ventas v LEFT JOIN calidad_gestiones cg ON cg.venta_id=v.id WHERE v.id=? LIMIT 1', [ventaId]),
      db.query("SELECT id, nombre, cargo FROM usuarios WHERE id=? AND cargo IN ('calidad','supcalidad') AND activo=1 LIMIT 1", [usuarioId]),
    ]);
    if (!venta.length) return res.status(404).json({ ok:false, mensaje:'Cliente no encontrado' });
    if (!usuario.length) return res.status(400).json({ ok:false, mensaje:'El responsable de Calidad no está disponible' });
    await db.query(`
      INSERT INTO calidad_gestiones
        (venta_id, asignado_a_id, asignado_a_nombre, asignado_at, tratamiento_at, actualizado_por_id, actualizado_por_nombre)
      VALUES (?, ?, ?, NOW(), NOW(), ?, ?)
      ON DUPLICATE KEY UPDATE asignado_a_id=VALUES(asignado_a_id),
        asignado_a_nombre=VALUES(asignado_a_nombre), asignado_at=NOW(),
        actualizado_por_id=VALUES(actualizado_por_id), actualizado_por_nombre=VALUES(actualizado_por_nombre),
        tratamiento_at=COALESCE(tratamiento_at, NOW()), updated_at=CURRENT_TIMESTAMP
    `, [ventaId, usuario[0].id, usuario[0].nombre, req.user.id, req.user.nombre || req.user.usuario || 'Calidad']);
    await db.query(`INSERT INTO calidad_historial (venta_id,campo,valor_anterior,valor_nuevo,usuario_id,usuario_nombre) VALUES (?,?,?,?,?,?)`,
      [ventaId, 'responsable', venta[0].asignado_a_nombre || 'SIN ASIGNAR', usuario[0].nombre, req.user.id, req.user.nombre || req.user.usuario || 'Calidad']);
    res.json({ ok:true, usuario:usuario[0] });
  } catch (e) {
    console.error('[PATCH /ventas/calidad/:id/asignar]', e.message || e);
    res.status(500).json({ ok:false, mensaje:'Error al asignar el responsable de Calidad' });
  }
});

router.patch('/calidad/:id/comentario', auth(['calidad','supcalidad']), async (req, res) => {
  try {
    if (!['calidad','supcalidad'].includes(req.user.cargo) || req.user.accesoDirectoJefatura) {
      return res.status(403).json({ ok:false, mensaje:'Esta gestión es exclusiva del área de Calidad' });
    }
    await asegurarTablaCalidad();
    const ventaId = Number(req.params.id);
    const comentario = String(req.body?.comentario || '').trim();
    if (!Number.isInteger(ventaId) || ventaId <= 0 || comentario.length > 1500) {
      return res.status(400).json({ ok:false, mensaje:'El comentario no puede superar 1500 caracteres' });
    }
    const [venta] = await db.query('SELECT v.id, cg.comentario FROM ventas v LEFT JOIN calidad_gestiones cg ON cg.venta_id=v.id WHERE v.id=? LIMIT 1', [ventaId]);
    if (!venta.length) return res.status(404).json({ ok:false, mensaje:'Cliente no encontrado' });
    await db.query(`
      INSERT INTO calidad_gestiones (venta_id, comentario, tratamiento_at, actualizado_por_id, actualizado_por_nombre)
      VALUES (?, ?, NOW(), ?, ?)
      ON DUPLICATE KEY UPDATE comentario=VALUES(comentario), tratamiento_at=COALESCE(tratamiento_at, NOW()),
        actualizado_por_id=VALUES(actualizado_por_id), actualizado_por_nombre=VALUES(actualizado_por_nombre), updated_at=CURRENT_TIMESTAMP
    `, [ventaId, comentario || null, req.user.id, req.user.nombre || req.user.usuario || 'Calidad']);
    await db.query(`INSERT INTO calidad_historial (venta_id,campo,valor_anterior,valor_nuevo,usuario_id,usuario_nombre) VALUES (?,?,?,?,?,?)`,
      [ventaId, 'comentario', venta[0].comentario || '', comentario, req.user.id, req.user.nombre || req.user.usuario || 'Calidad']);
    res.json({ ok:true, comentario });
  } catch (e) {
    console.error('[PATCH /ventas/calidad/:id/comentario]', e.message || e);
    res.status(500).json({ ok:false, mensaje:'Error al guardar el comentario de Calidad' });
  }
});

router.get('/calidad/:id/historial', auth(['calidad','supcalidad','jefatura']), async (req, res) => {
  try {
    await asegurarTablaCalidad();
    const ventaId = Number(req.params.id);
    if (!Number.isInteger(ventaId) || ventaId <= 0) return res.status(400).json({ ok:false, mensaje:'Cliente no válido' });
    const [data] = await db.query(`SELECT id,campo,valor_anterior,valor_nuevo,usuario_nombre,created_at FROM calidad_historial WHERE venta_id=? ORDER BY created_at DESC,id DESC`, [ventaId]);
    res.json({ ok:true, data });
  } catch (e) {
    console.error('[GET /ventas/calidad/:id/historial]', e.message || e);
    res.status(500).json({ ok:false, mensaje:'Error al obtener el historial de Calidad' });
  }
});

// No se migran valores viejos (VENCIDO/SUSPENDIDO siguen existiendo en
// filas historicas): esta lista solo controla que se puede ELEGIR de aqui
// en adelante. El frontend sigue mostrando el valor actual aunque ya no
// este en esta lista.
const COBRANZA_TIPIFICACIONES = ['PAGADO', 'PENDIENTE', 'POR VENCER', 'BAJA'];

// Resultado de la llamada de cobranza a un recibo puntual (no del estado de pago).
const COBRANZA_TIPIFICACIONES_LLAMADA = [
  'PAGO', 'NO CONTESTA', 'CORTA LLAMADA', 'GENERAR DESCUENTO', 'NO PAGARÁ',
  'CONFORME', 'PROBLEMAS CON EL SERVICIO', 'AGENDADO', 'NUMERO INCORRECTO', 'NO TIENE WHATSAPP',
];

function esEscrituraCobranzaValida(req) {
  const tieneCargoCobranza = req.user.cargo === 'cobranzas' || (req.user.permisos || []).includes('cobranzas');
  return tieneCargoCobranza && !req.user.accesoDirectoJefatura;
}

router.patch('/cobranza/:id/ciclo', auth(['cobranzas']), async (req, res) => {
  try {
    if (!esEscrituraCobranzaValida(req)) {
      return res.status(403).json({ ok:false, mensaje:'Esta gestión es exclusiva del área de Cobranza' });
    }
    await asegurarTablaCobranza();
    const ventaId = Number(req.params.id);
    const ciclo = Number(req.body?.ciclo);
    if (!Number.isInteger(ventaId) || ventaId <= 0 || !Number.isInteger(ciclo) || ciclo < 1 || ciclo > 31) {
      return res.status(400).json({ ok:false, mensaje:'Ciclo de facturación no válido (1-31)' });
    }
    const [venta] = await db.query('SELECT v.id, cb.ciclo_facturacion AS valor_anterior FROM ventas v LEFT JOIN cobranza_gestiones cb ON cb.venta_id=v.id WHERE v.id=? LIMIT 1', [ventaId]);
    if (!venta.length) return res.status(404).json({ ok:false, mensaje:'Cliente no encontrado' });
    await db.query(`
      INSERT INTO cobranza_gestiones (venta_id, ciclo_facturacion, actualizado_por_id, actualizado_por_nombre, gestionado_en)
      VALUES (?, ?, ?, ?, NOW())
      ON DUPLICATE KEY UPDATE ciclo_facturacion=VALUES(ciclo_facturacion),
        actualizado_por_id=VALUES(actualizado_por_id), actualizado_por_nombre=VALUES(actualizado_por_nombre), gestionado_en=NOW(), updated_at=CURRENT_TIMESTAMP
    `, [ventaId, ciclo, req.user.id, req.user.nombre || req.user.usuario || 'Cobranza']);
    await db.query(`INSERT INTO cobranza_historial (venta_id,campo,valor_anterior,valor_nuevo,usuario_id,usuario_nombre) VALUES (?,?,?,?,?,?)`,
      [ventaId, 'ciclo_facturacion', venta[0].valor_anterior != null ? String(venta[0].valor_anterior) : '—', String(ciclo), req.user.id, req.user.nombre || req.user.usuario || 'Cobranza']);
    res.json({ ok:true, ciclo });
  } catch (e) {
    console.error('[PATCH /ventas/cobranza/:id/ciclo]', e.message || e);
    res.status(500).json({ ok:false, mensaje:'Error al guardar el ciclo de facturación' });
  }
});

router.patch('/cobranza/:id/codigo-pago', auth(['cobranzas']), async (req, res) => {
  try {
    if (!esEscrituraCobranzaValida(req)) {
      return res.status(403).json({ ok:false, mensaje:'Esta gestión es exclusiva del área de Cobranza' });
    }
    await asegurarTablaCobranza();
    const ventaId = Number(req.params.id);
    const codigoPago = String(req.body?.codigo_pago || '').trim();
    if (!Number.isInteger(ventaId) || ventaId <= 0 || codigoPago.length > 60) {
      return res.status(400).json({ ok:false, mensaje:'Código de pago no válido' });
    }
    const [venta] = await db.query('SELECT v.id, cb.codigo_pago AS valor_anterior FROM ventas v LEFT JOIN cobranza_gestiones cb ON cb.venta_id=v.id WHERE v.id=? LIMIT 1', [ventaId]);
    if (!venta.length) return res.status(404).json({ ok:false, mensaje:'Cliente no encontrado' });
    await db.query(`
      INSERT INTO cobranza_gestiones (venta_id, codigo_pago, actualizado_por_id, actualizado_por_nombre, gestionado_en)
      VALUES (?, ?, ?, ?, NOW())
      ON DUPLICATE KEY UPDATE codigo_pago=VALUES(codigo_pago),
        actualizado_por_id=VALUES(actualizado_por_id), actualizado_por_nombre=VALUES(actualizado_por_nombre), gestionado_en=NOW(), updated_at=CURRENT_TIMESTAMP
    `, [ventaId, codigoPago || null, req.user.id, req.user.nombre || req.user.usuario || 'Cobranza']);
    await db.query(`INSERT INTO cobranza_historial (venta_id,campo,valor_anterior,valor_nuevo,usuario_id,usuario_nombre) VALUES (?,?,?,?,?,?)`,
      [ventaId, 'codigo_pago', venta[0].valor_anterior || '—', codigoPago, req.user.id, req.user.nombre || req.user.usuario || 'Cobranza']);
    res.json({ ok:true, codigo_pago: codigoPago });
  } catch (e) {
    console.error('[PATCH /ventas/cobranza/:id/codigo-pago]', e.message || e);
    res.status(500).json({ ok:false, mensaje:'Error al guardar el código de pago' });
  }
});

router.patch('/cobranza/:id/monto', auth(['cobranzas']), async (req, res) => {
  try {
    if (!esEscrituraCobranzaValida(req)) {
      return res.status(403).json({ ok:false, mensaje:'Esta gestión es exclusiva del área de Cobranza' });
    }
    await asegurarTablaCobranza();
    const ventaId = Number(req.params.id);
    if (!Number.isInteger(ventaId) || ventaId <= 0) {
      return res.status(400).json({ ok:false, mensaje:'Cliente no válido' });
    }
    const montoRaw = req.body?.monto;
    const limpiar = montoRaw === null || montoRaw === '' || montoRaw === undefined;
    const monto = limpiar ? null : Number(montoRaw);
    if (!limpiar && (!Number.isFinite(monto) || monto < 0)) {
      return res.status(400).json({ ok:false, mensaje:'El monto debe ser un número mayor o igual a 0' });
    }
    const [venta] = await db.query('SELECT v.id, cb.monto_adeudado AS valor_anterior FROM ventas v LEFT JOIN cobranza_gestiones cb ON cb.venta_id=v.id WHERE v.id=? LIMIT 1', [ventaId]);
    if (!venta.length) return res.status(404).json({ ok:false, mensaje:'Cliente no encontrado' });
    // Cargar un monto nuevo es una deuda nueva: limpia la marca de "pagado" si
    // habia una anterior. Limpiar el monto a mano (sin marcar pagado) no toca
    // esa marca, para no fabricar un "pagado" que nadie confirmo.
    await db.query(`
      INSERT INTO cobranza_gestiones (venta_id, monto_adeudado, monto_pagado_en, actualizado_por_id, actualizado_por_nombre, gestionado_en)
      VALUES (?, ?, NULL, ?, ?, NOW())
      ON DUPLICATE KEY UPDATE monto_adeudado=VALUES(monto_adeudado),
        monto_pagado_en=IF(VALUES(monto_adeudado) IS NULL, monto_pagado_en, NULL),
        actualizado_por_id=VALUES(actualizado_por_id), actualizado_por_nombre=VALUES(actualizado_por_nombre), gestionado_en=NOW(), updated_at=CURRENT_TIMESTAMP
    `, [ventaId, monto, req.user.id, req.user.nombre || req.user.usuario || 'Cobranza']);
    await db.query(`INSERT INTO cobranza_historial (venta_id,campo,valor_anterior,valor_nuevo,usuario_id,usuario_nombre) VALUES (?,?,?,?,?,?)`,
      [ventaId, 'monto_adeudado', venta[0].valor_anterior != null ? String(venta[0].valor_anterior) : '—', monto != null ? String(monto) : '—', req.user.id, req.user.nombre || req.user.usuario || 'Cobranza']);
    res.json({ ok:true, monto });
  } catch (e) {
    console.error('[PATCH /ventas/cobranza/:id/monto]', e.message || e);
    res.status(500).json({ ok:false, mensaje:'Error al guardar el monto adeudado' });
  }
});

router.patch('/cobranza/:id/marcar-pagado', auth(['cobranzas']), async (req, res) => {
  try {
    if (!esEscrituraCobranzaValida(req)) {
      return res.status(403).json({ ok:false, mensaje:'Esta gestión es exclusiva del área de Cobranza' });
    }
    await asegurarTablaCobranza();
    const ventaId = Number(req.params.id);
    if (!Number.isInteger(ventaId) || ventaId <= 0) {
      return res.status(400).json({ ok:false, mensaje:'Cliente no válido' });
    }
    const [venta] = await db.query('SELECT v.id, cb.monto_adeudado AS monto_actual FROM ventas v LEFT JOIN cobranza_gestiones cb ON cb.venta_id=v.id WHERE v.id=? LIMIT 1', [ventaId]);
    if (!venta.length) return res.status(404).json({ ok:false, mensaje:'Cliente no encontrado' });
    if (venta[0].monto_actual == null) {
      return res.status(400).json({ ok:false, mensaje:'No hay ningún monto adeudado registrado para marcar como pagado' });
    }
    await db.query(`
      UPDATE cobranza_gestiones SET monto_adeudado=NULL, monto_pagado_en=NOW(),
        actualizado_por_id=?, actualizado_por_nombre=?, gestionado_en=NOW(), updated_at=CURRENT_TIMESTAMP
      WHERE venta_id=?
    `, [req.user.id, req.user.nombre || req.user.usuario || 'Cobranza', ventaId]);
    await db.query(`INSERT INTO cobranza_historial (venta_id,campo,valor_anterior,valor_nuevo,usuario_id,usuario_nombre) VALUES (?,?,?,?,?,?)`,
      [ventaId, 'monto_adeudado', String(venta[0].monto_actual), 'PAGADO', req.user.id, req.user.nombre || req.user.usuario || 'Cobranza']);
    res.json({ ok:true });
  } catch (e) {
    console.error('[PATCH /ventas/cobranza/:id/marcar-pagado]', e.message || e);
    res.status(500).json({ ok:false, mensaje:'Error al marcar como pagado' });
  }
});

// Carga masiva del código de pago (reporte de facturación pegado por Jefatura).
// Cruza cada fila por SOT contra `ventas` y solo escribe cobranza_gestiones.codigo_pago —
// el ciclo de facturación y los recibos (PAGADO/PENDIENTE) siguen siendo 100% manuales.
router.post('/cobranza-codigos-masivo', auth(['jefatura']), async (req, res) => {
  try {
    await asegurarTablaCobranza();
    const filas = Array.isArray(req.body?.filas) ? req.body.filas : [];
    if (!filas.length) return res.status(400).json({ ok:false, mensaje:'No se recibieron filas para procesar.' });
    if (filas.length > 2000) return res.status(400).json({ ok:false, mensaje:'Máximo 2000 filas por lote.' });

    const actorNombre = req.user.nombre || req.user.usuario || 'Jefatura';
    const resultados = [];

    for (const fila of filas) {
      const documento = String(fila?.documento || '').trim();
      const fechaOficial = String(fila?.fecha_oficial || '').trim();
      const sot = String(fila?.sot || '').trim();
      const codigoPago = String(fila?.codigo_pago || '').trim();

      if (!sot) { resultados.push({ documento, sot, fecha_oficial: fechaOficial, codigo_pago: codigoPago, estado: 'sin_sot' }); continue; }
      if (!codigoPago) { resultados.push({ documento, sot, fecha_oficial: fechaOficial, codigo_pago: codigoPago, estado: 'sin_codigo' }); continue; }
      if (codigoPago.length > 60) { resultados.push({ documento, sot, fecha_oficial: fechaOficial, codigo_pago: codigoPago, estado: 'codigo_muy_largo' }); continue; }

      const [ventas] = await db.query(`
        SELECT v.id, v.nombre, v.telefono1, v.telefono2, COALESCE(NULLIF(v.sala_atribucion, ''), u.sala) AS sala,
               COALESCE(u.nombre, v.asesor_nombre) AS vendedor_nombre,
               cb.codigo_pago AS codigo_pago_actual
          FROM ventas v
          LEFT JOIN usuarios u ON u.id = v.asesor_id
          LEFT JOIN cobranza_gestiones cb ON cb.venta_id = v.id
         WHERE UPPER(TRIM(v.sot)) = ?
         ORDER BY v.id DESC LIMIT 1
      `, [sot.toUpperCase()]);

      if (!ventas.length) {
        resultados.push({ documento, sot, fecha_oficial: fechaOficial, codigo_pago: codigoPago, estado: 'no_encontrado' });
        continue;
      }
      const venta = ventas[0];
      const base = {
        documento, sot, fecha_oficial: fechaOficial, codigo_pago: codigoPago,
        venta_id: venta.id, nombre_sistema: venta.nombre || '', vendedor: venta.vendedor_nombre || '', sala: venta.sala || '',
        telefono1: venta.telefono1 || '', telefono2: venta.telefono2 || '',
      };

      if ((venta.codigo_pago_actual || '') === codigoPago) {
        resultados.push({ ...base, estado: 'sin_cambios' });
        continue;
      }

      // No se toca actualizado_por_id/actualizado_por_nombre/gestionado_en aqui:
      // esta es una carga administrativa de Jefatura, no una gestion real del
      // asesor de Cobranza, y no debe figurar como tal en el listado.
      await db.query(`
        INSERT INTO cobranza_gestiones (venta_id, codigo_pago)
        VALUES (?, ?)
        ON DUPLICATE KEY UPDATE codigo_pago=VALUES(codigo_pago), updated_at=CURRENT_TIMESTAMP
      `, [venta.id, codigoPago]);
      await db.query(
        `INSERT INTO cobranza_historial (venta_id,campo,valor_anterior,valor_nuevo,usuario_id,usuario_nombre) VALUES (?,?,?,?,?,?)`,
        [venta.id, 'codigo_pago', venta.codigo_pago_actual || '—', codigoPago, req.user.id, actorNombre]
      );
      resultados.push({ ...base, estado: 'actualizado' });
    }

    const resumen = {
      total: filas.length,
      actualizados: resultados.filter(r => r.estado === 'actualizado').length,
      sin_cambios: resultados.filter(r => r.estado === 'sin_cambios').length,
      no_encontrados: resultados.filter(r => r.estado === 'no_encontrado').length,
      sin_sot: resultados.filter(r => r.estado === 'sin_sot').length,
      sin_codigo: resultados.filter(r => r.estado === 'sin_codigo').length,
    };
    res.json({ ok: true, resumen, resultados });
  } catch (e) {
    console.error('[POST /ventas/cobranza-codigos-masivo]', e.message || e);
    res.status(500).json({ ok: false, mensaje: 'Error al procesar el lote de códigos de pago' });
  }
});

router.patch('/cobranza/:id/recibo', auth(['cobranzas']), async (req, res) => {
  try {
    if (!esEscrituraCobranzaValida(req)) {
      return res.status(403).json({ ok:false, mensaje:'Esta gestión es exclusiva del área de Cobranza' });
    }
    await asegurarTablaCobranza();
    const ventaId = Number(req.params.id);
    const numero = Number(req.body?.numero);
    const valor = String(req.body?.valor || '').trim().toUpperCase();
    if (!Number.isInteger(ventaId) || ventaId <= 0 || !Number.isInteger(numero) || numero < 1 || numero > 6 || !COBRANZA_TIPIFICACIONES.includes(valor)) {
      return res.status(400).json({ ok:false, mensaje:'Tipificación de recibo no válida' });
    }
    const columna = `recibo${numero}_tipificacion`;
    const [venta] = await db.query(`SELECT v.id, cb.${columna} AS valor_anterior FROM ventas v LEFT JOIN cobranza_gestiones cb ON cb.venta_id=v.id WHERE v.id=? LIMIT 1`, [ventaId]);
    if (!venta.length) return res.status(404).json({ ok:false, mensaje:'Cliente no encontrado' });
    await db.query(`
      INSERT INTO cobranza_gestiones (venta_id, ${columna}, actualizado_por_id, actualizado_por_nombre, gestionado_en)
      VALUES (?, ?, ?, ?, NOW())
      ON DUPLICATE KEY UPDATE ${columna}=VALUES(${columna}),
        actualizado_por_id=VALUES(actualizado_por_id), actualizado_por_nombre=VALUES(actualizado_por_nombre), gestionado_en=NOW(), updated_at=CURRENT_TIMESTAMP
    `, [ventaId, valor, req.user.id, req.user.nombre || req.user.usuario || 'Cobranza']);
    await db.query(`INSERT INTO cobranza_historial (venta_id,campo,valor_anterior,valor_nuevo,usuario_id,usuario_nombre) VALUES (?,?,?,?,?,?)`,
      [ventaId, columna, venta[0].valor_anterior || 'PENDIENTE', valor, req.user.id, req.user.nombre || req.user.usuario || 'Cobranza']);
    res.json({ ok:true, numero, valor });
  } catch (e) {
    console.error('[PATCH /ventas/cobranza/:id/recibo]', e.message || e);
    res.status(500).json({ ok:false, mensaje:'Error al guardar la tipificación del recibo' });
  }
});

router.patch('/cobranza/:id/recibo-llamada', auth(['cobranzas']), async (req, res) => {
  try {
    if (!esEscrituraCobranzaValida(req)) {
      return res.status(403).json({ ok:false, mensaje:'Esta gestión es exclusiva del área de Cobranza' });
    }
    await asegurarTablaCobranza();
    const ventaId = Number(req.params.id);
    const numero = Number(req.body?.numero);
    const valor = String(req.body?.valor || '').trim().toUpperCase();
    if (!Number.isInteger(ventaId) || ventaId <= 0 || !Number.isInteger(numero) || numero < 1 || numero > 6 || !COBRANZA_TIPIFICACIONES_LLAMADA.includes(valor)) {
      return res.status(400).json({ ok:false, mensaje:'Tipificación de llamada no válida' });
    }
    const columna = `recibo${numero}_tipificacion_llamada`;
    const columnaFecha = `recibo${numero}_fecha_llamada`;
    const [venta] = await db.query(`SELECT v.id, cb.${columna} AS valor_anterior FROM ventas v LEFT JOIN cobranza_gestiones cb ON cb.venta_id=v.id WHERE v.id=? LIMIT 1`, [ventaId]);
    if (!venta.length) return res.status(404).json({ ok:false, mensaje:'Cliente no encontrado' });
    await db.query(`
      INSERT INTO cobranza_gestiones (venta_id, ${columna}, ${columnaFecha}, actualizado_por_id, actualizado_por_nombre, gestionado_en)
      VALUES (?, ?, NOW(), ?, ?, NOW())
      ON DUPLICATE KEY UPDATE ${columna}=VALUES(${columna}), ${columnaFecha}=NOW(),
        actualizado_por_id=VALUES(actualizado_por_id), actualizado_por_nombre=VALUES(actualizado_por_nombre), gestionado_en=NOW(), updated_at=CURRENT_TIMESTAMP
    `, [ventaId, valor, req.user.id, req.user.nombre || req.user.usuario || 'Cobranza']);
    await db.query(`INSERT INTO cobranza_historial (venta_id,campo,valor_anterior,valor_nuevo,usuario_id,usuario_nombre) VALUES (?,?,?,?,?,?)`,
      [ventaId, columna, venta[0].valor_anterior || '—', valor, req.user.id, req.user.nombre || req.user.usuario || 'Cobranza']);
    res.json({ ok:true, numero, valor });
  } catch (e) {
    console.error('[PATCH /ventas/cobranza/:id/recibo-llamada]', e.message || e);
    res.status(500).json({ ok:false, mensaje:'Error al guardar la tipificación de la llamada' });
  }
});

router.patch('/cobranza/:id/recibo-comentario', auth(['cobranzas']), async (req, res) => {
  try {
    if (!esEscrituraCobranzaValida(req)) {
      return res.status(403).json({ ok:false, mensaje:'Esta gestión es exclusiva del área de Cobranza' });
    }
    await asegurarTablaCobranza();
    const ventaId = Number(req.params.id);
    const numero = Number(req.body?.numero);
    const comentario = String(req.body?.comentario || '').trim();
    if (!Number.isInteger(ventaId) || ventaId <= 0 || !Number.isInteger(numero) || numero < 1 || numero > 6 || comentario.length > 1500) {
      return res.status(400).json({ ok:false, mensaje:'Comentario de recibo no válido' });
    }
    const columna = `recibo${numero}_comentario`;
    const [venta] = await db.query(`SELECT v.id, cb.${columna} AS valor_anterior FROM ventas v LEFT JOIN cobranza_gestiones cb ON cb.venta_id=v.id WHERE v.id=? LIMIT 1`, [ventaId]);
    if (!venta.length) return res.status(404).json({ ok:false, mensaje:'Cliente no encontrado' });
    await db.query(`
      INSERT INTO cobranza_gestiones (venta_id, ${columna}, actualizado_por_id, actualizado_por_nombre, gestionado_en)
      VALUES (?, ?, ?, ?, NOW())
      ON DUPLICATE KEY UPDATE ${columna}=VALUES(${columna}),
        actualizado_por_id=VALUES(actualizado_por_id), actualizado_por_nombre=VALUES(actualizado_por_nombre), gestionado_en=NOW(), updated_at=CURRENT_TIMESTAMP
    `, [ventaId, comentario || null, req.user.id, req.user.nombre || req.user.usuario || 'Cobranza']);
    await db.query(`INSERT INTO cobranza_historial (venta_id,campo,valor_anterior,valor_nuevo,usuario_id,usuario_nombre) VALUES (?,?,?,?,?,?)`,
      [ventaId, columna, venta[0].valor_anterior || '—', comentario || '—', req.user.id, req.user.nombre || req.user.usuario || 'Cobranza']);
    res.json({ ok:true, numero, comentario });
  } catch (e) {
    console.error('[PATCH /ventas/cobranza/:id/recibo-comentario]', e.message || e);
    res.status(500).json({ ok:false, mensaje:'Error al guardar el comentario del recibo' });
  }
});

router.patch('/cobranza/:id/comentario', auth(['cobranzas']), async (req, res) => {
  try {
    if (!esEscrituraCobranzaValida(req)) {
      return res.status(403).json({ ok:false, mensaje:'Esta gestión es exclusiva del área de Cobranza' });
    }
    await asegurarTablaCobranza();
    const ventaId = Number(req.params.id);
    const comentario = String(req.body?.comentario || '').trim();
    if (!Number.isInteger(ventaId) || ventaId <= 0 || comentario.length > 1500) {
      return res.status(400).json({ ok:false, mensaje:'El comentario no puede superar 1500 caracteres' });
    }
    const [venta] = await db.query('SELECT v.id, cb.comentario AS valor_anterior FROM ventas v LEFT JOIN cobranza_gestiones cb ON cb.venta_id=v.id WHERE v.id=? LIMIT 1', [ventaId]);
    if (!venta.length) return res.status(404).json({ ok:false, mensaje:'Cliente no encontrado' });
    await db.query(`
      INSERT INTO cobranza_gestiones (venta_id, comentario, actualizado_por_id, actualizado_por_nombre, gestionado_en)
      VALUES (?, ?, ?, ?, NOW())
      ON DUPLICATE KEY UPDATE comentario=VALUES(comentario),
        actualizado_por_id=VALUES(actualizado_por_id), actualizado_por_nombre=VALUES(actualizado_por_nombre), gestionado_en=NOW(), updated_at=CURRENT_TIMESTAMP
    `, [ventaId, comentario || null, req.user.id, req.user.nombre || req.user.usuario || 'Cobranza']);
    await db.query(`INSERT INTO cobranza_historial (venta_id,campo,valor_anterior,valor_nuevo,usuario_id,usuario_nombre) VALUES (?,?,?,?,?,?)`,
      [ventaId, 'comentario', venta[0].valor_anterior || '', comentario, req.user.id, req.user.nombre || req.user.usuario || 'Cobranza']);
    res.json({ ok:true, comentario });
  } catch (e) {
    console.error('[PATCH /ventas/cobranza/:id/comentario]', e.message || e);
    res.status(500).json({ ok:false, mensaje:'Error al guardar el comentario' });
  }
});

router.get('/cobranza/:id/historial', auth(['cobranzas','jefatura']), async (req, res) => {
  try {
    await asegurarTablaCobranza();
    const ventaId = Number(req.params.id);
    if (!Number.isInteger(ventaId) || ventaId <= 0) return res.status(400).json({ ok:false, mensaje:'Cliente no válido' });
    const [data] = await db.query(`SELECT id,campo,valor_anterior,valor_nuevo,usuario_nombre,created_at FROM cobranza_historial WHERE venta_id=? ORDER BY created_at DESC,id DESC`, [ventaId]);
    res.json({ ok:true, data });
  } catch (e) {
    console.error('[GET /ventas/cobranza/:id/historial]', e.message || e);
    res.status(500).json({ ok:false, mensaje:'Error al obtener el historial de Cobranza' });
  }
});

const CALIDAD_RENDIMIENTO_CASES = `
             COUNT(DISTINCT CASE WHEN COALESCE(cg.estado_cliente,'PENDIENTE')='PENDIENTE' THEN actividad.venta_id END) AS pendiente,
             COUNT(DISTINCT CASE WHEN COALESCE(cg.estado_cliente,'PENDIENTE')='SATISFECHO' THEN actividad.venta_id END) AS satisfecho,
             COUNT(DISTINCT CASE WHEN COALESCE(cg.estado_cliente,'PENDIENTE')='REGULAR' THEN actividad.venta_id END) AS regular,
             COUNT(DISTINCT CASE WHEN COALESCE(cg.estado_cliente,'PENDIENTE')='INSATISFECHO' THEN actividad.venta_id END) AS insatisfecho,
             COUNT(DISTINCT CASE WHEN COALESCE(cg.estado_cliente,'PENDIENTE')='OBSERVADO' THEN actividad.venta_id END) AS observado,
             COUNT(DISTINCT CASE WHEN COALESCE(cg.estado_cliente,'PENDIENTE')='NO RECONOCE EL SERVICIO' THEN actividad.venta_id END) AS no_reconoce_servicio,
             COUNT(DISTINCT CASE WHEN COALESCE(cg.estado_cliente,'PENDIENTE')='BAJA' THEN actividad.venta_id END) AS baja`;

// Rendimiento diario o mensual del equipo de Calidad. Una llamada cuenta una sola vez
// por cliente y usuario cuando se tipifica el campo LLAMADA. El estado final
// mostrado es el vigente para ese cliente, de modo que los totales del panel
// coinciden con la gestión que actualmente se ve en Calidad.
router.get('/calidad-rendimiento', auth(['supcalidad','jefatura']), async (req, res) => {
  try {
    await asegurarTablaCalidad();
    const anio = Number(req.query?.anio);
    const mes = Number(req.query?.mes);
    if (Number.isInteger(anio) && anio >= 2000 && anio <= 2100 && Number.isInteger(mes) && mes >= 1 && mes <= 12) {
      const desde = `${anio}-${String(mes).padStart(2, '0')}-01`;
      const siguiente = new Date(anio, mes, 1);
      const hasta = `${siguiente.getFullYear()}-${String(siguiente.getMonth() + 1).padStart(2, '0')}-01`;
      const [[porUsuario], [porDia]] = await Promise.all([
        db.query(`
          SELECT u.id, u.nombre, u.cargo,
                 COUNT(DISTINCT actividad.venta_id) AS gestiones,${CALIDAD_RENDIMIENTO_CASES}
            FROM usuarios u
            LEFT JOIN (
              SELECT DISTINCT usuario_id, venta_id
                FROM calidad_historial
               WHERE campo='llamada'
                 AND CONVERT_TZ(created_at, @@session.time_zone, '-05:00') >= ?
                 AND CONVERT_TZ(created_at, @@session.time_zone, '-05:00') < ?
            ) actividad ON actividad.usuario_id=u.id
            LEFT JOIN calidad_gestiones cg ON cg.venta_id=actividad.venta_id
           WHERE u.activo=1 AND u.cargo IN ('calidad','supcalidad')
           GROUP BY u.id,u.nombre,u.cargo
           ORDER BY CASE WHEN u.cargo='supcalidad' THEN 0 ELSE 1 END, u.nombre
        `, [desde, hasta]),
        db.query(`
          SELECT u.id, DAY(actividad.dia) AS dia,
                 COUNT(DISTINCT actividad.venta_id) AS gestiones,${CALIDAD_RENDIMIENTO_CASES}
            FROM usuarios u
            JOIN (
              SELECT DISTINCT usuario_id, venta_id,
                     DATE(CONVERT_TZ(created_at, @@session.time_zone, '-05:00')) AS dia
                FROM calidad_historial
               WHERE campo='llamada'
                 AND CONVERT_TZ(created_at, @@session.time_zone, '-05:00') >= ?
                 AND CONVERT_TZ(created_at, @@session.time_zone, '-05:00') < ?
            ) actividad ON actividad.usuario_id=u.id
            LEFT JOIN calidad_gestiones cg ON cg.venta_id=actividad.venta_id
           WHERE u.activo=1 AND u.cargo IN ('calidad','supcalidad')
           GROUP BY u.id, DAY(actividad.dia)
           ORDER BY dia
        `, [desde, hasta]),
      ]);
      return res.json({ ok:true, modo:'mensual', anio, mes, porUsuario, porDia });
    }

    const fecha = String(req.query?.fecha || '').trim();
    const fechaSql = /^\d{4}-\d{2}-\d{2}$/.test(fecha) ? fecha : null;
    const [data] = await db.query(`
      SELECT u.id, u.nombre, u.cargo,
             COUNT(DISTINCT actividad.venta_id) AS llamadas_dia,${CALIDAD_RENDIMIENTO_CASES}
        FROM usuarios u
        LEFT JOIN (
          SELECT DISTINCT usuario_id, venta_id
            FROM calidad_historial
           WHERE campo='llamada'
             AND DATE(created_at)=COALESCE(?, DATE(CONVERT_TZ(NOW(), @@session.time_zone, '-05:00')))
        ) actividad ON actividad.usuario_id=u.id
        LEFT JOIN calidad_gestiones cg ON cg.venta_id=actividad.venta_id
       WHERE u.activo=1 AND u.cargo IN ('calidad','supcalidad')
       GROUP BY u.id,u.nombre,u.cargo
       ORDER BY CASE WHEN u.cargo='supcalidad' THEN 0 ELSE 1 END, u.nombre
    `, [fechaSql]);
    res.json({ ok:true, fecha:fechaSql, data });
  } catch (e) {
    console.error('[GET /ventas/calidad-rendimiento]', e.message || e);
    res.status(500).json({ ok:false, mensaje:'Error al obtener el rendimiento de Calidad' });
  }
});

// Ranking de Grabaciones para Jefatura: cuántas ventas grabó cada persona de
// Grabaciones hoy/semana/mes. Se basa en venta_historial (campo='estado_grab',
// valor_nuevo='grabado'), que ya registra usuario_id/usuario_nombre al
// momento exacto del cambio — más confiable que leer el grabando_por_id
// actual de la venta, que puede haber sido reasignado después.
router.get('/grabaciones-rendimiento', auth(['jefatura']), async (req, res) => {
  try {
    const [ranking] = await db.query(`
      SELECT usuario_id AS id, usuario_nombre AS nombre,
             SUM(CASE WHEN DATE(creado) = DATE(CONVERT_TZ(NOW(), @@session.time_zone, '-05:00')) THEN 1 ELSE 0 END) AS hoy,
             SUM(CASE WHEN YEARWEEK(creado, 3) = YEARWEEK(CONVERT_TZ(NOW(), @@session.time_zone, '-05:00'), 3) THEN 1 ELSE 0 END) AS semana,
             SUM(CASE WHEN DATE_FORMAT(creado, '%Y-%m') = DATE_FORMAT(CONVERT_TZ(NOW(), @@session.time_zone, '-05:00'), '%Y-%m') THEN 1 ELSE 0 END) AS mes
        FROM (
          SELECT usuario_id, usuario_nombre, CONVERT_TZ(created_at, @@session.time_zone, '-05:00') AS creado
            FROM venta_historial
           WHERE campo = 'estado_grab' AND LOWER(valor_nuevo) = 'grabado'
             AND created_at >= DATE_SUB(NOW(), INTERVAL 40 DAY)
        ) t
       GROUP BY usuario_id, usuario_nombre
      HAVING mes > 0
       ORDER BY hoy DESC, semana DESC, mes DESC, nombre ASC
    `);
    res.json({
      ok: true,
      ranking: ranking.map(f => ({ id: f.id, nombre: f.nombre, hoy: Number(f.hoy || 0), semana: Number(f.semana || 0), mes: Number(f.mes || 0) })),
    });
  } catch (e) {
    console.error('[GET /ventas/grabaciones-rendimiento]', e.message || e);
    res.status(500).json({ ok: false, mensaje: 'Error al obtener el rendimiento de Grabaciones' });
  }
});

// Listado ligero exclusivo de Validación. Evita las subconsultas operativas de
// Programación, Seguimiento, WhatsApp y Grabaciones que esta pantalla no usa.
// ===== GET /api/ventas/duplicados =====
// Documentos y teléfonos de contacto que aparecen en más de una venta. Solo es
// una alerta para revisar si se duplicó: no bloquea nada. Caché de 1 minuto.
const normDocDup = d => String(d || '').trim().toUpperCase().replace(/[^0-9A-Z]/g, '');
const normTelDup = t => { const n = String(t || '').replace(/\D/g, ''); return n.length > 9 ? n.slice(-9) : n; };
router.get('/duplicados', auth(ROLES_VENTAS), async (req, res) => {
  try {
    if (cacheDuplicados.data && Date.now() - cacheDuplicados.en < 60 * 1000) return res.json(cacheDuplicados.data);
    const [filas] = await db.query('SELECT dni, telefono1 FROM ventas');
    const dni = new Map(), tel = new Map();
    const sumar = (mapa, clave) => { if (clave && clave.length >= 6) mapa.set(clave, (mapa.get(clave) || 0) + 1); };
    for (const v of filas) { sumar(dni, normDocDup(v.dni)); sumar(tel, normTelDup(v.telefono1)); }
    const repetidos = m => Object.fromEntries([...m].filter(([, n]) => n > 1));
    const data = { ok: true, dni: repetidos(dni), tel: repetidos(tel) };
    cacheDuplicados = { en: Date.now(), data };
    res.json(data);
  } catch (e) {
    console.error('[GET /ventas/duplicados]', e.message || e);
    res.status(500).json({ ok: false, mensaje: 'Error al revisar duplicados' });
  }
});

router.get('/validacion-listado', auth(['validacion','jefatura']), async (req, res) => {
  try {
    // Resolver el último estado en bloque. La subconsulta correlacionada anterior
    // recorría venta_historial una vez por cada venta y terminaba bloqueando el
    // endpoint cuando crecía el historial.
    const [data] = await db.query(`
      SELECT v.*, COALESCE(u.nombre, v.asesor_nombre) AS asesor_nombre, COALESCE(NULLIF(v.sala_atribucion, ''), u.sala) AS sala,
             COALESCE(LOWER(cv.valor_nuevo), 'venta') AS estado_validacion,
             tv.usuario_nombre AS validador_nombre, tv.created_at AS fecha_validador
        FROM ventas v
        LEFT JOIN usuarios u ON v.asesor_id = u.id
        LEFT JOIN (
          SELECT vh.venta_id, vh.valor_nuevo
            FROM venta_historial vh
            INNER JOIN (
              SELECT venta_id, MAX(id) AS ultimo_id
                FROM venta_historial
               WHERE campo = 'estado'
                 AND tipo = 'CAMBIO_VALIDACION'
               GROUP BY venta_id
            ) ult ON ult.ultimo_id = vh.id
        ) cv ON cv.venta_id = v.id
        LEFT JOIN (
          -- Validador: quien hizo la última tipificación/observación en Validación
          SELECT vh.venta_id, vh.usuario_nombre, vh.created_at
            FROM venta_historial vh
            INNER JOIN (
              SELECT venta_id, MAX(id) AS ultimo_id
                FROM venta_historial
               WHERE campo = 'obs_validacion'
                 AND tipo = 'CAMBIO_VALIDACION'
               GROUP BY venta_id
            ) ultv ON ultv.ultimo_id = vh.id
        ) tv ON tv.venta_id = v.id
       ORDER BY v.created_at DESC
    `);
    res.json({ ok: true, data });
  } catch (e) {
    console.error('[GET /ventas/validacion-listado]', e.message || e);
    res.status(500).json({ ok: false, mensaje: 'Error al obtener ventas para Validación' });
  }
});

// Historial completo de tipificaciones de Validación. obs_validacion se limpia
// al VALIDAR/AGENDAR, pero cada tipificación queda en venta_historial.
router.get('/:id/historial-validacion', auth(['validacion','jefatura']), async (req, res) => {
  const ventaId = Number(req.params.id);
  if (!Number.isInteger(ventaId) || ventaId <= 0) return res.status(400).json({ ok: false, mensaje: 'Venta no válida.' });
  try {
    const [data] = await db.query(`
      SELECT descripcion, usuario_nombre, created_at
        FROM venta_historial
       WHERE venta_id = ? AND tipo = 'CAMBIO_VALIDACION' AND campo IN ('obs_validacion', 'full_claro')
       ORDER BY id`, [ventaId]);
    res.json({ ok: true, data });
  } catch (e) {
    console.error('[GET /ventas/:id/historial-validacion]', e.message || e);
    res.status(500).json({ ok: false, mensaje: 'No se pudo obtener el historial' });
  }
});

// ===== GET /api/ventas =====
// GET /api/ventas/equipos-campo → jerarquía de los equipos de campo de Grupo
// Futura (Jefe Comercial → Jefe de Área → Supervisor) para el Dashboard.
router.get('/equipos-campo', auth(['jefatura','usuarios']), async (req, res) => {
  try {
    const equipos = await require('../utils/salasGrupoFutura').equiposCampoGrupoFutura();
    res.json({ ok: true, equipos: equipos || [] });
  } catch (e) {
    res.json({ ok: true, equipos: [] });
  }
});

router.get('/', auth(ROLES_VENTAS), async (req, res) => {
  try {
    const { dni, estado, desde, hasta, asesor_id, programacion, alcance, area, seguimiento_campo } = req.query;
    const permisosUsuario = Array.isArray(req.user.permisos) ? req.user.permisos : [];
    if (area && area !== req.user.cargo && !permisosUsuario.includes(area)) {
      return res.status(403).json({ ok: false, mensaje: 'Sin permiso para consultar esta área' });
    }
    const cargoEfectivo = area || req.user.cargo;
    // Aislamiento estricto por usuario, cargo, permisos y consulta completa.
    // Evita ráfagas duplicadas de focus/poll sin mezclar respuestas privadas.
    const cacheClave = `${req.user.id}|${req.user.cargo}|${JSON.stringify(permisosUsuario)}|${req.originalUrl}`;
    const cacheHit = cacheVentasGet(cacheClave);
    if (cacheHit) return res.json(cacheHit);

    // Una venta PROGRAMADA espera como máximo dos horas la decisión de
    // Sup. Grabaciones. Al vencer vuelve a la cola de Grabaciones.
    await expirarProgramacionesVencidas();

    const errores = validar([
      errorFecha(desde, 'desde'),
      errorFecha(hasta, 'hasta'),
      asesor_id ? errorId(asesor_id, 'asesor_id') : null,
    ]);
    if (errores) return res.status(400).json({ ok: false, mensaje: errores[0] });

    // fecha_programado: momento real (venta_historial) en que Programación
    // puso estado=PROGRAMADO — no la hora del servidor. Agregado en una sola
    // subconsulta agrupada (no una consulta por fila) para que Super de
    // Grabaciones pueda mostrar "PROGRAMADO: HH:mm / DD/MM/YYYY" cuando el
    // audio todavía no está subido.
    let sql = `SELECT v.*, COALESCE(u.nombre, v.asesor_nombre) as asesor_nombre,
               COALESCE(NULLIF(v.sala_atribucion, ''), u.sala) AS sala,
               u.sala AS asesor_sala_actual,
               u.cargo AS asesor_cargo,
               COALESCE(g.nombre, v.grabando_por_nombre) as grabando_por_nombre,
               -- Quién la marcó GRABADO (último cambio en historial; usa idx_vh_campo_venta_fecha)
               (SELECT vh.usuario_nombre FROM venta_historial vh
                 WHERE vh.campo = 'estado_grab' AND vh.venta_id = v.id AND LOWER(vh.valor_nuevo) = 'grabado'
                 ORDER BY vh.created_at DESC, vh.id DESC LIMIT 1) AS grabado_por_nombre,
               -- Back encargado: quien hizo la última tipificación en Validación
               (SELECT vh.usuario_nombre FROM venta_historial vh
                 WHERE vh.campo = 'obs_validacion' AND vh.venta_id = v.id AND vh.tipo = 'CAMBIO_VALIDACION'
                 ORDER BY vh.created_at DESC, vh.id DESC LIMIT 1) AS validador_nombre,
               ph.fecha_programado,
               ph_prog.estado_prog, ph_prog.usuario_prog, ph_prog.fecha_prog,
               ph_sup.fecha_sup_resultado,
               ph_inst.fecha_instalado,
               ph_caida.fecha_caida,
               ph_wa.fecha_whatsapp_enviado,
               ph_seg.tipificado_seg_por, ph_seg.fecha_tipif_seg,
               COALESCE(LOWER(cv.estado_validacion), 'venta') AS estado_validacion,
               (SELECT l.campana FROM leads l
                  WHERE l.n1_normalizado = REPLACE(REPLACE(REPLACE(REPLACE(REPLACE(REPLACE(v.telefono1, ' ', ''), '-', ''), '(', ''), ')', ''), '+', ''), '.', '')
                  ORDER BY ABS(DATEDIFF(l.fecha, DATE(v.created_at))) ASC, l.created_at DESC
                  LIMIT 1) AS campana
               FROM ventas v
               LEFT JOIN usuarios u ON v.asesor_id = u.id
               LEFT JOIN usuarios g ON v.grabando_por_id = g.id
               LEFT JOIN (
                 SELECT venta_id, MAX(created_at) AS fecha_programado
                 FROM venta_historial
                 WHERE campo = 'estado' AND UPPER(valor_nuevo) = 'PROGRAMADO'
                 GROUP BY venta_id
               ) ph ON ph.venta_id = v.id
               LEFT JOIN (
                 -- Ultima vez que el estado paso a un valor de instalacion.
                 SELECT venta_id, MAX(created_at) AS fecha_instalado
                 FROM venta_historial
                 WHERE campo = 'estado'
                   AND REPLACE(UPPER(valor_nuevo), '_', ' ') IN ('INSTALADO', 'INSTALADO NO VALIDADO', 'REASIGNACION')
                 GROUP BY venta_id
               ) ph_inst ON ph_inst.venta_id = v.id
               LEFT JOIN (
                 -- Ultima vez que el estado paso a un valor de caida/rechazo.
                 SELECT venta_id, MAX(created_at) AS fecha_caida
                 FROM venta_historial
                 WHERE campo = 'estado'
                   AND REPLACE(UPPER(valor_nuevo), '_', ' ') IN
                       ('CAIDA', 'RECHAZO', 'RECHAZO CAMPO', 'RECHAZO MESA', 'RECHAZADA', 'RECHAZADO', 'ANULADA', 'SERVICIO ACTIVO')
                 GROUP BY venta_id
               ) ph_caida ON ph_caida.venta_id = v.id
               LEFT JOIN (
                 SELECT venta_id, created_at AS fecha_whatsapp_enviado, valor_nuevo AS plantilla_whatsapp_enviado
                 FROM (
                   SELECT venta_id, created_at, valor_nuevo,
                          ROW_NUMBER() OVER (PARTITION BY venta_id ORDER BY created_at DESC) AS rn
                   FROM venta_historial
                   WHERE tipo = 'WHATSAPP'
                 ) x
                 WHERE rn = 1
               ) ph_wa ON ph_wa.venta_id = v.id
               LEFT JOIN (
                 SELECT h1.venta_id, h1.valor_nuevo AS estado_prog,
                        h1.usuario_nombre AS usuario_prog, h1.created_at AS fecha_prog
                 FROM venta_historial h1
                 INNER JOIN (
                   SELECT venta_id, MAX(id) AS max_id
                   FROM venta_historial
                   WHERE campo = 'estado'
                     AND (modulo = 'Programación' OR UPPER(valor_nuevo) = 'PROGRAMADO')
                   GROUP BY venta_id
                 ) h2 ON h1.id = h2.max_id
               ) ph_prog ON ph_prog.venta_id = v.id
               LEFT JOIN (
                 SELECT h1.venta_id, h1.created_at AS fecha_sup_resultado
                 FROM venta_historial h1
                 INNER JOIN (
                   SELECT venta_id, MAX(id) AS max_id
                   FROM venta_historial
                   WHERE campo = 'estado_supgrab'
                     AND LOWER(valor_nuevo) IN ('no_conforme', 'observado')
                   GROUP BY venta_id
                 ) h2 ON h1.id = h2.max_id
               ) ph_sup ON ph_sup.venta_id = v.id
               LEFT JOIN (
                 SELECT vh.venta_id, vh.valor_nuevo AS estado_validacion
                 FROM venta_historial vh
                 INNER JOIN (
                   SELECT venta_id, MAX(id) AS max_id
                   FROM venta_historial
                   WHERE campo = 'estado' AND tipo = 'CAMBIO_VALIDACION'
                   GROUP BY venta_id
                 ) lcv ON vh.id = lcv.max_id
               ) cv ON cv.venta_id = v.id
               LEFT JOIN (
                 -- Back de Seguimiento: quién hizo la última tipificación (cambio de estado)
                 SELECT h1.venta_id, h1.usuario_nombre AS tipificado_seg_por, h1.created_at AS fecha_tipif_seg
                 FROM venta_historial h1
                 INNER JOIN (
                   SELECT venta_id, MAX(id) AS max_id
                   FROM venta_historial
                   WHERE modulo = 'Seguimiento' AND campo = 'estado'
                   GROUP BY venta_id
                 ) h2 ON h1.id = h2.max_id
               ) ph_seg ON ph_seg.venta_id = v.id
               WHERE 1=1`;
    const params = [];

    if (esCargoAsesor(cargoEfectivo)) {
      sql += ` AND v.asesor_id = ?`; params.push(req.user.id);
    } else if (asesor_id) {
      sql += ` AND v.asesor_id = ?`; params.push(asesor_id);
    }

    if (alcance === 'sala') {
      const actor = await obtenerActor(db, req.user.id);
      const permisos = Array.isArray(req.user.permisos) ? req.user.permisos : [];
      if (!actor || (!['supervisor','supcampo'].includes(req.user.cargo) && !permisos.includes('supervisor') && !permisos.includes('supcampo'))) {
        return res.status(403).json({ ok: false, mensaje: 'Sin permiso para consultar ventas por sala' });
      }
      if (!salaNormalizada(actor.sala)) {
        return res.json({ ok: true, data: [] });
      }
      sql += ` AND UPPER(TRIM(COALESCE(NULLIF(v.sala_atribucion, ''), u.sala, ''))) = ?`;
      params.push(salaNormalizada(actor.sala));
    }

    if (cargoEfectivo === 'grabaciones') {
      // VALIDADO (por grabar) y las que regresan de Programación como
      // PROGRAMADO, para revisarlas igual que Super de Grabaciones.
      sql += ` AND (UPPER(v.estado) = 'VALIDADO'
                OR LOWER(TRIM(COALESCE(v.estado_supgrab, ''))) = 'programado')`;
    }

    if (cargoEfectivo === 'seguimiento') {
      sql += ` AND (LOWER(TRIM(COALESCE(v.estado_supgrab, ''))) = 'conforme'
                    OR v.seguimiento_ingresado_at IS NOT NULL)`;
    }

    if (seguimiento_campo === '1') {
      sql += ` AND UPPER(TRIM(v.estado)) IN ('EN_EJECUCION','INSTALADO','CAIDA','RECHAZO_CAMPO','TECNICO_CASA','LEVANTAR_SOT','TECNICOS_CAMINO','INSTALADO_NO_VALIDADO','REASIGNACION','DERIVADO_PLANTA_EXTERNA','SERVICIO_ACTIVO','RECHAZO_MESA')`;
    }

    if (cargoEfectivo === 'programacion' || programacion === '1') {
      // Flujo actual: al marcar GRABADO la venta pasa directo a Programación
      // (ya no espera la aprobación previa de Super de Grabaciones). Super y
      // Grabaciones revisan después, cuando la venta vuelve como PROGRAMADO.
      // estado GRABADO: ventas que Programación guardó sin elegir estado
      // (antes la pantalla enviaba el estado visible GRABADO); siguen en cola.
      // Las que Programación ya tipificó siguen en su lista aunque Seguimiento
      // las haya movido después (EN EJECUCIÓN, TÉCNICO EN CASA, etc.).
      sql += ` AND (UPPER(v.estado) IN (${ESTADOS_PROGRAMACION.map(() => '?').join(',')})
                OR ph_prog.estado_prog IS NOT NULL
                OR (UPPER(v.estado) IN ('VALIDADO', 'GRABADO')
                    AND LOWER(v.estado_grab) = 'grabado'
                    AND LOWER(COALESCE(v.estado_supgrab, 'sin_revisar')) IN ('sin_revisar', 'aprobado')))`;
      params.push(...ESTADOS_PROGRAMACION);
    }

    if (dni)    { sql += ` AND v.dni LIKE ?`;              params.push(`%${dni}%`); }
    if (estado) { sql += ` AND LOWER(v.estado) = ?`;       params.push(estado.toLowerCase()); }
    if (desde)  { sql += ` AND DATE(v.created_at) >= ?`;   params.push(desde); }
    if (hasta)  { sql += ` AND DATE(v.created_at) <= ?`;   params.push(hasta); }

    sql += ` ORDER BY v.created_at DESC`;
    const [data] = await db.query(sql, params);
    const payload = { ok: true, data };
    cacheVentasSet(cacheClave, payload);
    res.json(payload);
  } catch(e) {
    console.error(e);
    res.status(500).json({ ok: false, mensaje: 'Error al obtener ventas' });
  }
});

// ===== PATCH /api/ventas/:id/reasignar =====
router.patch('/:id/reasignar', auth(['supervisor','supcampo','jefatura']), async (req, res) => {
  const ventaId = Number(req.params.id);
  const asesorNuevoId = Number(req.body?.asesor_id);
  if (!Number.isInteger(ventaId) || ventaId <= 0 || !Number.isInteger(asesorNuevoId) || asesorNuevoId <= 0) {
    return res.status(400).json({ ok: false, mensaje: 'Venta o asesor no válido.' });
  }

  const conn = await db.getConnection();
  try {
    await conn.beginTransaction();
    const actor = await obtenerActor(conn, req.user.id);
    if (!actor || !actor.activo || !['supervisor','supcampo','jefatura'].includes(actor.cargo)) {
      await conn.rollback();
      return res.status(403).json({ ok: false, mensaje: 'No tienes permiso para reasignar ventas.' });
    }

    const venta = await obtenerVentaConAsesor(conn, ventaId, true);
    if (!venta) {
      await conn.rollback();
      return res.status(404).json({ ok: false, mensaje: 'Venta no encontrada.' });
    }

    const [destinos] = await conn.query(`
      SELECT id, nombre, usuario, sala, activo
        FROM usuarios
       WHERE id = ? AND cargo IN ('asesor', 'campo')
       LIMIT 1
    `, [asesorNuevoId]);
    const destino = destinos[0];
    if (!destino || !destino.activo) {
      await conn.rollback();
      return res.status(400).json({ ok: false, mensaje: 'El asesor seleccionado no existe o está inactivo.' });
    }
    if (Number(venta.asesor_id) === asesorNuevoId) {
      await conn.rollback();
      return res.status(400).json({ ok: false, mensaje: 'La venta ya pertenece a ese asesor.' });
    }

    if (['supervisor','supcampo'].includes(actor.cargo)) {
      if (!supervisorPuedeGestionar(actor, venta)) {
        await conn.rollback();
        return res.status(403).json({ ok: false, mensaje: 'Solo puedes gestionar ventas de tu sala.' });
      }
      if (salaNormalizada(actor.sala) !== salaNormalizada(destino.sala)) {
        await conn.rollback();
        return res.status(403).json({ ok: false, mensaje: 'Solo puedes reasignar a asesores de tu misma sala.' });
      }
    }

    const anteriorNombre = venta.asesor_actual_nombre || venta.asesor_nombre || 'Sin asignar';
    await conn.query(
      `UPDATE ventas SET asesor_id = ?, asesor_nombre = ?, sala_atribucion = ? WHERE id = ?`,
      [destino.id, destino.nombre, destino.sala || null, ventaId]
    );
    await conn.query(`
      INSERT INTO venta_asignaciones (
        venta_id, asesor_anterior_id, asesor_anterior_nombre, asesor_anterior_sala,
        asesor_nuevo_id, asesor_nuevo_nombre, asesor_nuevo_sala,
        cambiado_por_id, cambiado_por_nombre, cambiado_por_cargo
      ) VALUES (?,?,?,?,?,?,?,?,?,?)
    `, [
      ventaId, venta.asesor_id || null, anteriorNombre, venta.asesor_actual_sala || null,
      destino.id, destino.nombre, destino.sala || null,
      actor.id, actor.nombre, actor.cargo,
    ]);
    limpiarCacheVentas();
    await conn.commit();
    res.json({
      ok: true,
      mensaje: `Venta reasignada de ${anteriorNombre} a ${destino.nombre}.`,
      data: { asesor_id: destino.id, asesor_nombre: destino.nombre, sala: destino.sala || '' },
    });
  } catch (e) {
    await conn.rollback().catch(() => {});
    console.error(e);
    res.status(500).json({ ok: false, mensaje: 'Error al reasignar la venta.' });
  } finally {
    conn.release();
  }
});

// ===== PATCH /api/ventas/:id/sala-atribucion =====
router.patch('/:id/sala-atribucion', auth(['jefatura']), async (req, res) => {
  const ventaId = Number(req.params.id);
  const salaNueva = String(req.body?.sala || '').trim().toUpperCase();
  if (!Number.isInteger(ventaId) || ventaId <= 0) {
    return res.status(400).json({ ok: false, mensaje: 'Venta no válida.' });
  }
  if (salaNueva.length > 50) {
    return res.status(400).json({ ok: false, mensaje: 'La sala no puede superar 50 caracteres.' });
  }

  const conn = await db.getConnection();
  try {
    await conn.beginTransaction();
    const actor = await obtenerActor(conn, req.user.id);
    if (!actor || !actor.activo || actor.cargo !== 'jefatura') {
      await conn.rollback();
      return res.status(403).json({ ok: false, mensaje: 'Solo Jefatura puede cambiar la sala atribuida.' });
    }

    const venta = await obtenerVentaConAsesor(conn, ventaId, true);
    if (!venta) {
      await conn.rollback();
      return res.status(404).json({ ok: false, mensaje: 'Venta no encontrada.' });
    }

    const salaAnterior = venta.sala_atribucion || venta.asesor_sala_usuario || venta.asesor_actual_sala || '';
    const salaPersistida = salaNueva || null;
    if (salaNormalizada(salaAnterior) === salaNormalizada(salaPersistida || venta.asesor_sala_usuario || '')) {
      await conn.rollback();
      return res.status(400).json({ ok: false, mensaje: 'La venta ya figura en esa sala.' });
    }

    await conn.query(`UPDATE ventas SET sala_atribucion = ? WHERE id = ?`, [salaPersistida, ventaId]);
    await registrarHistorial(conn, ventaId, actor, {
      tipo: 'REASIGNACION',
      modulo: 'Jefatura',
      campo: 'sala_atribucion',
      valorAnterior: salaAnterior || null,
      valorNuevo: salaPersistida || venta.asesor_sala_usuario || null,
      descripcion: salaPersistida
        ? 'Jefatura cambió la sala atribuida de esta venta sin cambiar el asesor responsable.'
        : 'Jefatura quitó la sala atribuida manual y la venta vuelve a usar la sala actual del asesor.',
    });

    limpiarCacheVentas();
    await conn.commit();
    res.json({
      ok: true,
      mensaje: salaPersistida ? `Venta atribuida a ${salaPersistida}.` : 'Sala atribuida restablecida.',
      data: { sala: salaPersistida || venta.asesor_sala_usuario || '', sala_atribucion: salaPersistida || '' },
    });
  } catch (e) {
    await conn.rollback().catch(() => {});
    console.error(e);
    res.status(500).json({ ok: false, mensaje: 'Error al cambiar la sala atribuida.' });
  } finally {
    conn.release();
  }
});

router.get('/:id/historial-asignaciones', auth(['jefatura']), async (req, res) => {
  const ventaId = Number(req.params.id);
  if (!Number.isInteger(ventaId) || ventaId <= 0) {
    return res.status(400).json({ ok: false, mensaje: 'Venta no válida.' });
  }
  try {
    const actor = await obtenerActor(db, req.user.id);
    const venta = await obtenerVentaConAsesor(db, ventaId);
    if (!venta) return res.status(404).json({ ok: false, mensaje: 'Venta no encontrada.' });
    if (!actor || !actor.activo || actor.cargo !== 'jefatura') {
      return res.status(403).json({ ok: false, mensaje: 'No tienes permiso para ver este historial.' });
    }
    const [data] = await db.query(`
      SELECT id, venta_id,
             asesor_anterior_id, asesor_anterior_nombre, asesor_anterior_sala,
             asesor_nuevo_id, asesor_nuevo_nombre, asesor_nuevo_sala,
             cambiado_por_id, cambiado_por_nombre, cambiado_por_cargo, created_at
        FROM venta_asignaciones
       WHERE venta_id = ?
       ORDER BY created_at ASC, id ASC
    `, [ventaId]);
    res.json({ ok: true, data });
  } catch (e) {
    console.error(e);
    res.status(500).json({ ok: false, mensaje: 'Error al obtener el historial de asignaciones.' });
  }
});

// ===== POST /api/ventas/:id/audio =====
router.post('/:id/audio', auth(ROLES_VENTAS), upload.single('audio'), async (req, res) => {
  try {
    const [rows] = await db.query(`SELECT id, asesor_id, estado, audio_path FROM ventas WHERE id = ?`, [req.params.id]);
    if (!rows.length) return res.status(404).json({ ok: false, mensaje: 'Venta no encontrada' });
    if (!req.file)    return res.status(400).json({ ok: false, mensaje: 'No se recibio archivo' });

    const areaSolicitada = String(req.query.area || '').trim().toLowerCase();
    const permisosUsuario = Array.isArray(req.user.permisos) ? req.user.permisos : [];
    if (areaSolicitada && areaSolicitada !== req.user.cargo && !permisosUsuario.includes(areaSolicitada)) {
      return res.status(403).json({ ok: false, mensaje: 'Sin permiso para operar en esta área' });
    }
    const cargoEfectivo = areaSolicitada || req.user.cargo;

    if (cargoEfectivo === 'grabaciones' && String(rows[0].estado || '').toUpperCase() !== 'VALIDADO') {
      fs.unlinkSync(req.file.path);
      return res.status(403).json({ ok: false, mensaje: 'Solo puedes grabar ventas con estado VALIDADO' });
    }

    // Asesor solo puede subir audio de sus propias ventas
    if (esCargoAsesor(req.user.cargo) && rows[0].asesor_id !== req.user.id) {
      fs.unlinkSync(req.file.path);
      return res.status(403).json({ ok: false, mensaje: 'No puedes subir audio de ventas de otros asesores' });
    }

    // Verificar bytes reales del archivo
    if (!esArchivoMp3Valido(req.file.path)) {
      fs.unlinkSync(req.file.path);
      return res.status(400).json({ ok: false, mensaje: 'El archivo debe ser un MP3 válido' });
    }

    const rutaRelativa = 'uploads/audios/' + req.file.filename;
    await db.query(`UPDATE ventas SET audio_path = ? WHERE id = ?`, [rutaRelativa, req.params.id]);
    const audioAnterior = String(rows[0].audio_path || '').trim();
    if (audioAnterior) {
      const rutaAnterior = path.join(audioDir, path.basename(audioAnterior));
      if (fs.existsSync(rutaAnterior)) {
        try { fs.unlinkSync(rutaAnterior); } catch (e) { console.warn('No se pudo borrar el audio reemplazado:', e.message); }
      }
    }
    const actor = await obtenerActor(db, req.user.id);
    await registrarHistorial(db, req.params.id, actor, {
      tipo: 'ARCHIVO',
      campo: 'audio_path',
      valorAnterior: null,
      valorNuevo: req.file.originalname,
      descripcion: 'Se subió o reemplazó la grabación de audio de la venta.',
    });
    res.json({ ok: true, ruta: rutaRelativa, mensaje: 'Audio guardado' });
  } catch(e) {
    if (req.file && fs.existsSync(req.file.path)) fs.unlinkSync(req.file.path);
    console.error(e);
    res.status(500).json({ ok: false, mensaje: 'Error al guardar audio' });
  }
});

// ===== DELETE /api/ventas/:id/audio =====
// Elimina solo el archivo de audio y reinicia su revisión para permitir reemplazarlo.
router.delete('/:id/audio', auth(ROLES_VENTAS), async (req, res) => {
  try {
    const [rows] = await db.query(
      `SELECT id, asesor_id, audio_path FROM ventas WHERE id = ?`,
      [req.params.id]
    );
    if (!rows.length) return res.status(404).json({ ok: false, mensaje: 'Venta no encontrada' });

    const areaSolicitada = String(req.query.area || '').trim().toLowerCase();
    const permisosUsuario = Array.isArray(req.user.permisos) ? req.user.permisos : [];
    if (areaSolicitada && areaSolicitada !== req.user.cargo && !permisosUsuario.includes(areaSolicitada)) {
      return res.status(403).json({ ok: false, mensaje: 'Sin permiso para operar en esta área' });
    }
    const cargoEfectivo = areaSolicitada || req.user.cargo;
    if (!['grabaciones','jefatura'].includes(cargoEfectivo)) {
      return res.status(403).json({ ok: false, mensaje: 'Solo Grabaciones puede eliminar audios' });
    }

    const audioAnterior = String(rows[0].audio_path || '').trim();
    if (!audioAnterior) return res.status(400).json({ ok: false, mensaje: 'La venta no tiene audio para eliminar' });

    await db.query(
      `UPDATE ventas
          SET audio_path = NULL,
              estado_grab = 'pendiente',
              estado_supgrab = 'sin_revisar'
        WHERE id = ?`,
      [req.params.id]
    );

    const rutaAudio = path.join(audioDir, path.basename(audioAnterior));
    if (fs.existsSync(rutaAudio)) {
      try { fs.unlinkSync(rutaAudio); } catch (e) { console.warn('No se pudo borrar el archivo de audio:', e.message); }
    }

    const actor = await obtenerActor(db, req.user.id);
    await registrarHistorial(db, req.params.id, actor, {
      tipo: 'ARCHIVO',
      campo: 'audio_path',
      valorAnterior: path.basename(audioAnterior),
      valorNuevo: null,
      descripcion: 'Se eliminó la grabación para permitir subir un nuevo archivo MP3.',
    });

    res.json({ ok: true, mensaje: 'Audio eliminado' });
  } catch (e) {
    console.error(e);
    res.status(500).json({ ok: false, mensaje: 'Error al eliminar audio' });
  }
});

// ===== PATCH /api/ventas/:id/tipificar-validacion =====
// Endpoint dedicado para Validación: append al historial server-side,
// control de concurrencia (estadoAnteriorEsperado), usuario desde req.user.
const TIPS_VALIDACION = ['corta_llamada','fraude','no_desea','no_contesta','buzon_voz','servicio_activo','corregir','mala_oferta','venta','validado','agendado','biometria','biometria_aislada','desaprobado'];
const TIP_LABELS_VAL  = {
  corta_llamada:   'CORTA LLAMADA',
  fraude:          'FRAUDE',
  no_desea:        'NO DESEA',
  no_contesta:     'NO CONTESTA',
  buzon_voz:       'BUZÓN DE VOZ',
  servicio_activo: 'SERVICIO ACTIVO',
  corregir:        'CORREGIR',
  mala_oferta:     'MALA OFERTA',
  venta:           'VENTA',
  validado:        'VALIDADO',
  agendado:        'AGENDADO',
  biometria:       'BIOMETRÍA',
  biometria_aislada: 'BIOMETRÍA AISLADA',
  desaprobado:     'DESAPROBADO',
};
// AGENDADO: la venta queda validada y pasa a Grabaciones, pero con la fecha y
// hora en que el cliente pidió que se le grabe el audio.
const TIP_TO_ESTADO_VAL = {
  validado:        'VALIDADO',
  agendado:        'VALIDADO',
  corta_llamada:   'CORTA_LLAMADA',
  fraude:          'FRAUDE',
  no_desea:        'NO_DESEA',
  no_contesta:     'NO_CONTESTA',
  buzon_voz:       'BUZON_VOZ',
  servicio_activo: 'SERVICIO_ACTIVO',
  corregir:        'CORREGIR',
  mala_oferta:     'MALA_OFERTA',
  venta:           'VENTA',
  // BIOMETRÍA: validada con biometría, pasa directo a Programación sin grabar
  biometria:       'VALIDADO',
  // BIOMETRÍA AISLADA: validada, pero SÍ necesita grabación (va a Grabaciones)
  biometria_aislada: 'VALIDADO',
  desaprobado:     'DESAPROBADO',
};

function nowPeruLabel() {
  const now  = new Date();
  const p    = new Date(now.getTime() + (-5 * 3600 * 1000));
  const pad  = n => String(n).padStart(2, '0');
  const hh   = p.getUTCHours();
  const h12  = hh % 12 || 12;
  const ampm = hh >= 12 ? 'p. m.' : 'a. m.';
  return `${pad(p.getUTCDate())}/${pad(p.getUTCMonth()+1)}/${p.getUTCFullYear()}, ${h12}:${pad(p.getUTCMinutes())} ${ampm}`;
}

router.patch('/:id/tipificar-validacion', auth(['validacion','jefatura']), async (req, res) => {
  const ventaId = Number(req.params.id);
  if (!Number.isInteger(ventaId) || ventaId <= 0)
    return res.status(400).json({ ok: false, mensaje: 'ID de venta no válido.' });

  const { tipificacion, observacion, estadoAnteriorEsperado, canal, fechaAgenda, fullClaro } = req.body;
  const obsTexto = String(observacion || '').trim();
  const CANALES_VALIDOS = ['NETCONTACT', 'KELS'];
  const canalNorm = canal ? String(canal).trim().toUpperCase() : null;

  if (tipificacion && !TIPS_VALIDACION.includes(tipificacion))
    return res.status(400).json({ ok: false, mensaje: 'Tipificación inválida.' });
  // ¿Full Claro? lo confirma Validación (mismo dato que cargó el vendedor)
  if (fullClaro && !['Si', 'No'].includes(fullClaro))
    return res.status(400).json({ ok: false, mensaje: 'Full Claro debe ser Sí o No.' });
  if (!tipificacion && !obsTexto && !fullClaro)
    return res.status(400).json({ ok: false, mensaje: 'Selecciona una tipificación o escribe una observación.' });
  if (canalNorm && !CANALES_VALIDOS.includes(canalNorm))
    return res.status(400).json({ ok: false, mensaje: 'Canal inválido.' });
  // fechaAgenda llega del input datetime-local: AAAA-MM-DDTHH:mm (hora Perú).
  const agendaMatch = String(fechaAgenda || '').trim().match(/^(\d{4})-(\d{2})-(\d{2})[T ](\d{2}):(\d{2})$/);
  if (tipificacion === 'agendado' && !agendaMatch)
    return res.status(400).json({ ok: false, mensaje: 'Indica la fecha y hora en que se grabará el audio.' });
  const agendaSql   = agendaMatch ? `${agendaMatch[1]}-${agendaMatch[2]}-${agendaMatch[3]} ${agendaMatch[4]}:${agendaMatch[5]}:00` : null;
  const agendaLabel = agendaMatch ? `${agendaMatch[3]}/${agendaMatch[2]}/${agendaMatch[1]} ${agendaMatch[4]}:${agendaMatch[5]}` : '';

  const conn = await db.getConnection();
  try {
    await conn.beginTransaction();

    const [rows] = await conn.query(
      `SELECT id, estado, obs_validacion, canal, estado_grab, tipo_grabacion, biometria, biometria_tipo, full_claro FROM ventas WHERE id = ? FOR UPDATE`,
      [ventaId]
    );
    if (!rows.length) {
      await conn.rollback();
      return res.status(404).json({ ok: false, mensaje: 'Venta no encontrada.' });
    }
    const venta = rows[0];

    // Guardia: VENTA solo puede aplicarse desde estados propios de Validación
    if (tipificacion === 'venta') {
      const ESTADOS_PROPIOS_VAL = new Set([
        'VENTA','CORTA_LLAMADA','FRAUDE','NO_DESEA','NO_CONTESTA',
        'BUZON_VOZ','SERVICIO_ACTIVO','CORREGIR','MALA_OFERTA',
      ]);
      if (!ESTADOS_PROPIOS_VAL.has((venta.estado || 'VENTA').toUpperCase())) {
        await conn.rollback();
        return res.status(409).json({
          ok: false,
          mensaje: 'Esta venta ya avanzó en el flujo. No se puede revertir a VENTA desde Validación.',
        });
      }
    }

    // El canal (NETCONTACT/KELS) es obligatorio para confirmar VENTA o
    // VALIDADO — define el origen comercial de la venta hacia adelante.
    if (['venta', 'validado', 'agendado', 'biometria', 'biometria_aislada'].includes(tipificacion) && !canalNorm && !venta.canal) {
      await conn.rollback();
      return res.status(400).json({ ok: false, mensaje: 'Selecciona el canal (NETCONTACT o KELS) antes de guardar.' });
    }

    // Control de concurrencia optimista
    if (estadoAnteriorEsperado != null) {
      const estadoActualDB = (venta.estado || 'VENTA').toLowerCase();
      const estadoEsperado = (estadoAnteriorEsperado || 'venta').toLowerCase();
      if (estadoActualDB !== estadoEsperado) {
        await conn.rollback();
        return res.status(409).json({
          ok: false,
          mensaje: 'Esta venta fue modificada por otro validador. Se actualizaron los datos; revisa el historial antes de guardar nuevamente.',
          estadoActual: estadoActualDB,
        });
      }
    }

    const ts           = nowPeruLabel();
    const nombreUsuario = req.user.nombre || req.user.usuario;
    const lineas       = (venta.obs_validacion || '').split('\n').filter(l => l.trim());

    const etiquetaTip = tipificacion === 'agendado' ? `AGENDADO para ${agendaLabel}` : TIP_LABELS_VAL[tipificacion];
    if (tipificacion) lineas.push(`[${ts} - ${nombreUsuario}] ${etiquetaTip}`);
    if (obsTexto)     lineas.push(`[${ts} - ${nombreUsuario}] ${obsTexto}`);

    // VALIDADO cierra las observaciones operativas de Validación. Los cambios
    // anteriores siguen disponibles en venta_historial para auditoría.
    // AGENDADO también cierra las observaciones, pero deja visible para cuándo quedó.
    const nuevoHistorialTexto = (['validado', 'biometria', 'biometria_aislada'].includes(tipificacion)) ? ''
      : tipificacion === 'agendado' ? `[${ts} - ${nombreUsuario}] ${etiquetaTip}`
      : lineas.join('\n');
    const nuevoEstado         = tipificacion ? TIP_TO_ESTADO_VAL[tipificacion] : null;
    const estadoAnterior      = venta.estado || 'VENTA';
    // Venta con biometría: no requiere grabación. Al validarse se da por
    // grabada (biometria / biometria_aislada) y pasa directo a Programación.
    // BIOMETRÍA AISLADA sí necesita grabación: queda validada y va a Grabaciones.
    const esAislada = /AISLADA/i.test(venta.biometria_tipo || '')
    const biometriaDirecta = String(venta.estado_grab || '').toLowerCase() !== 'grabado'
      && (tipificacion === 'biometria'
        || (tipificacion === 'validado' && String(venta.biometria || '').toUpperCase() === 'SI' && !esAislada));
    const tipoBiometria = 'biometria';
    // De BIOMETRÍA a cualquier otra tipificación: deja de darse por grabada (la
    // marcó la biometría, no una grabación real). Con VALIDADO o AGENDADO además
    // deja de ser venta con biometría: necesita grabación (va a Grabaciones).
    const quitarGrabadoBiometria = Boolean(tipificacion) && tipificacion !== 'biometria'
      && String(venta.estado_grab || '').toLowerCase() === 'grabado'
      && String(venta.tipo_grabacion || '').toLowerCase() === 'biometria';

    if (nuevoEstado) {
      await conn.query(
        `UPDATE ventas SET estado = ?, obs_validacion = ?${canalNorm ? ', canal = ?' : ''} WHERE id = ?`,
        canalNorm ? [nuevoEstado, nuevoHistorialTexto, canalNorm, ventaId] : [nuevoEstado, nuevoHistorialTexto, ventaId]
      );
      if (quitarGrabadoBiometria) {
        await conn.query(`UPDATE ventas SET estado_grab = 'pendiente', tipo_grabacion = NULL WHERE id = ?`, [ventaId]);
        if (['validado', 'agendado'].includes(tipificacion)) {
          await conn.query(`UPDATE ventas SET biometria = 'NO', biometria_tipo = NULL WHERE id = ?`, [ventaId]);
        }
      }
      if (tipificacion === 'agendado') {
        await conn.query(`UPDATE ventas SET estado_grab = 'agendado', agenda_grab_at = ? WHERE id = ?`, [agendaSql, ventaId]);
      } else if (['validado', 'biometria', 'biometria_aislada'].includes(tipificacion)) {
        // Si estaba AGENDADO y ahora se valida normal, vuelve a PENDIENTE de grabar.
        await conn.query(
          `UPDATE ventas SET estado_grab = 'pendiente', agenda_grab_at = NULL
            WHERE id = ? AND LOWER(COALESCE(estado_grab, '')) = 'agendado'`, [ventaId]);
      }
      if (biometriaDirecta) {
        await conn.query(`UPDATE ventas SET estado_grab = 'grabado', tipo_grabacion = ?, biometria = 'SI', biometria_tipo = 'BIOMETRIA' WHERE id = ?`, [tipoBiometria, ventaId]);
      }
      if (tipificacion === 'biometria' && !biometriaDirecta) {
        await conn.query(`UPDATE ventas SET biometria = 'SI', biometria_tipo = 'BIOMETRIA' WHERE id = ?`, [ventaId]);
      }
      if (tipificacion === 'biometria_aislada') {
        await conn.query(`UPDATE ventas SET biometria = 'SI', biometria_tipo = 'BIOMETRIA AISLADA' WHERE id = ?`, [ventaId]);
      }
    } else {
      await conn.query(
        `UPDATE ventas SET obs_validacion = ?${canalNorm ? ', canal = ?' : ''} WHERE id = ?`,
        canalNorm ? [nuevoHistorialTexto, canalNorm, ventaId] : [nuevoHistorialTexto, ventaId]
      );
    }

    const actor = await obtenerActor(conn, req.user.id);
    if (!actor) throw new Error('No se encontró el actor autenticado.');

    if (fullClaro && fullClaro !== venta.full_claro) {
      await conn.query('UPDATE ventas SET full_claro = ? WHERE id = ?', [fullClaro, ventaId]);
      const texto = x => (x === 'Si' ? 'SÍ' : String(x || 'sin marcar').toUpperCase());
      await registrarHistorial(conn, ventaId, actor, {
        tipo:          'CAMBIO_VALIDACION',
        campo:         'full_claro',
        etiqueta:      'Full Claro',
        valorAnterior: venta.full_claro,
        valorNuevo:    fullClaro,
        descripcion:   `Full Claro ${texto(fullClaro)} (antes ${texto(venta.full_claro)})`,
      });
    }
    if (nuevoEstado) {
      await registrarHistorial(conn, ventaId, actor, {
        tipo:          'CAMBIO_VALIDACION',
        campo:         'estado',
        etiqueta:      'Estado de la venta',
        valorAnterior: estadoAnterior,
        valorNuevo:    nuevoEstado,
        descripcion:   obsTexto || null,
      });
    }
    if (tipificacion || obsTexto) await registrarHistorial(conn, ventaId, actor, {
      tipo:          'CAMBIO_VALIDACION',
      campo:         'obs_validacion',
      etiqueta:      'Tipificación de Validación',
      valorAnterior: estadoAnterior,
      valorNuevo:    nuevoEstado || estadoAnterior,
      descripcion:   tipificacion
        ? `${etiquetaTip}${obsTexto ? ': ' + obsTexto : ''}`
        : `Observación: ${obsTexto}`,
    });

    if (nuevoEstado && biometriaDirecta) {
      await registrarHistorial(conn, ventaId, actor, {
        tipo:          'CAMBIO_VALIDACION',
        campo:         'estado_grab',
        etiqueta:      'Estado de grabación',
        valorAnterior: venta.estado_grab || 'pendiente',
        valorNuevo:    'grabado',
        descripcion:   `Venta con ${tipoBiometria === 'biometria_aislada' ? 'biometría aislada' : 'biometría'}: pasa directo a Programación sin grabación`,
      });
    }
    if (nuevoEstado && quitarGrabadoBiometria) {
      await registrarHistorial(conn, ventaId, actor, {
        tipo:          'CAMBIO_VALIDACION',
        campo:         'estado_grab',
        etiqueta:      'Estado de grabación',
        valorAnterior: 'grabado',
        valorNuevo:    'pendiente',
        descripcion:   `Cambia de biometría a ${etiquetaTip}: ya no se da por grabada`,
      });
    }
    if (canalNorm && canalNorm !== venta.canal) {
      await registrarHistorial(conn, ventaId, actor, {
        tipo:          'CAMBIO_VALIDACION',
        campo:         'canal',
        etiqueta:      'Canal de la venta',
        valorAnterior: venta.canal || 'SIN CANAL',
        valorNuevo:    canalNorm,
      });
    }

    await conn.commit();

    const [ventaRows] = await conn.query(`
      SELECT v.*, COALESCE(u.nombre, v.asesor_nombre) AS asesor_nombre, COALESCE(NULLIF(v.sala_atribucion, ''), u.sala) AS sala,
             COALESCE(LOWER((
               SELECT vh.valor_nuevo
                 FROM venta_historial vh
                WHERE vh.venta_id = v.id
                  AND vh.campo = 'estado'
                  AND vh.tipo = 'CAMBIO_VALIDACION'
                ORDER BY vh.id DESC
                LIMIT 1
             )), 'venta') AS estado_validacion
        FROM ventas v
        LEFT JOIN usuarios u ON v.asesor_id = u.id
       WHERE v.id = ?
    `, [ventaId]);

    res.json({ ok: true, venta: ventaRows[0] || null, mensaje: 'Tipificación guardada' });
  } catch (e) {
    await conn.rollback().catch(() => {});
    console.error('[PATCH /tipificar-validacion]', e.message || e);
    res.status(500).json({ ok: false, mensaje: 'Error al guardar tipificación.' });
  } finally {
    conn.release();
  }
});

// ===== PATCH /api/ventas/:id =====
router.patch('/:id', auth(ROLES_VENTAS), async (req, res) => {
  const conn = await db.getConnection();
  try {
    let {
      estado, obs_backoffice, observacion,
      obs_programacion, sot, fecha_programada, obs_validacion,
      obs_supgrab, estado_supgrab,
      estado_grab,
      obs_seguimiento, tramo_seguimiento, motivo_seguimiento,
      supervision_supgrab, tipo_grabacion,
      // audio_path no se acepta aquí — solo se actualiza vía POST /:id/audio
    } = req.body;

    const [rows] = await conn.query(`
      SELECT id, asesor_id, estado, obs_backoffice, observacion,
             obs_programacion, sot, fecha_programada, obs_validacion, obs_supgrab,
             estado_supgrab, estado_grab, audio_path, obs_seguimiento,
             tramo_seguimiento, motivo_seguimiento, seguimiento_ingresado_at,
             supervision_supgrab, tipo_grabacion, biometria, biometria_tipo,
             EXISTS (
               SELECT 1 FROM venta_historial vh
                WHERE vh.venta_id = ventas.id
                  AND vh.campo = 'estado'
                  AND UPPER(TRIM(vh.valor_nuevo)) = 'PROGRAMADO'
             ) AS tuvo_programacion
        FROM ventas
       WHERE id = ?
    `, [req.params.id]);
    if (!rows.length) return res.status(404).json({ ok: false, mensaje: 'Venta no encontrada' });

    const areaSolicitada = String(req.query.area || '').trim().toLowerCase();
    const permisosUsuario = Array.isArray(req.user.permisos) ? req.user.permisos : [];
    // Jefatura supervisa todas las areas (ver VentaProgramarModal en
    // Jefatura.jsx): no se le exige tener el cargo exacto ni el permiso
    // puntual del area que este editando.
    if (areaSolicitada && areaSolicitada !== req.user.cargo && req.user.cargo !== 'jefatura' && !permisosUsuario.includes(areaSolicitada)) {
      return res.status(403).json({ ok: false, mensaje: 'Sin permiso para operar en esta área' });
    }
    const cargoEfectivo = areaSolicitada || req.user.cargo;

    // Venta con BIOMETRÍA (no la aislada): no necesita grabación ni la revisión
    // de Grabaciones / Sup. Grabaciones. Al programarla pasa directo a
    // Seguimiento como CONFORME (EN EJECUCIÓN).
    const ventaConBiometriaDirecta = String(rows[0].biometria || '').toUpperCase() === 'SI'
      && !/AISLADA/i.test(rows[0].biometria_tipo || '')
      && String(rows[0].tipo_grabacion || 'biometria').toLowerCase() === 'biometria';
    if (cargoEfectivo === 'programacion' && String(estado || '').toUpperCase() === 'PROGRAMADO' && ventaConBiometriaDirecta) {
      estado = 'EN_EJECUCION';
      estado_supgrab = 'conforme';
      estado_grab = 'grabado';
      if (tipo_grabacion === undefined) tipo_grabacion = 'biometria';
    }

    // Venta que quedó en la bandeja de Grabaciones como PROGRAMADO pero que ya
    // avanzó (está en Seguimiento, instalada, caída…). CONFORME solo cierra la
    // revisión de Grabaciones: no toca el estado de la venta ni la regresa.
    const estadoActualVenta = String(rows[0].estado || '').trim().toUpperCase();
    if (cargoEfectivo === 'grabaciones'
        && String(rows[0].estado_supgrab || '').trim().toLowerCase() === 'programado'
        && String(estado_supgrab || '').trim().toLowerCase() === 'conforme'
        && (rows[0].seguimiento_ingresado_at || !['VALIDADO', 'PROGRAMADO'].includes(estadoActualVenta))) {
      await conn.beginTransaction();
      await conn.query(
        `UPDATE ventas SET estado_supgrab = 'conforme'${obs_supgrab !== undefined ? ', obs_supgrab = ?' : ''} WHERE id = ?`,
        obs_supgrab !== undefined ? [obs_supgrab, req.params.id] : [req.params.id]
      );
      const actor = await obtenerActor(conn, req.user.id);
      await registrarHistorial(conn, req.params.id, actor ? { ...actor, cargo: 'grabaciones' } : actor, {
        tipo: 'ACTUALIZACION', campo: 'estado_supgrab', etiqueta: 'Revisión de Grabaciones',
        valorAnterior: 'programado', valorNuevo: 'conforme',
        descripcion: `CONFORME (la venta ya estaba en ${estadoActualVenta || 'Seguimiento'}; no cambia su estado)`,
      });
      await conn.commit();
      return res.json({ ok: true, mensaje: 'Revisión cerrada: CONFORME' });
    }

    const modificaFlujo = estado !== undefined || estado_supgrab !== undefined ||
      estado_grab !== undefined || fecha_programada !== undefined;
    // Una venta que volvió a VALIDADO (audio rechazado, por regrabar o por
    // programar de nuevo) ya no está en Seguimiento y puede avanzar otra vez.
    const volvioAValidado = String(rows[0].estado || '').trim().toUpperCase() === 'VALIDADO';
    if (rows[0].seguimiento_ingresado_at && cargoEfectivo !== 'seguimiento' && modificaFlujo && !volvioAValidado) {
      return res.status(409).json({
        ok: false,
        mensaje: 'Esta venta ya ingresó a Seguimiento y no puede retroceder a una etapa anterior.',
      });
    }

    const resultadoSuper = String(estado_supgrab || '').trim().toLowerCase();
    // Venta que regresó de Programación: Grabaciones la revisa con los mismos
    // resultados que Super de Grabaciones (CONFORME / NO CONFORME / RECHAZADO).
    const grabacionesRevisaProgramado = cargoEfectivo === 'grabaciones' &&
      String(rows[0].estado_supgrab || '').trim().toLowerCase() === 'programado';
    if (grabacionesRevisaProgramado && !['conforme', 'no_conforme', 'rechazado'].includes(resultadoSuper)) {
      return res.status(409).json({ ok: false, mensaje: 'Esta venta está programada. Selecciona CONFORME, NO CONFORME o RECHAZADO.' });
    }
    // Grabaciones también puede dar CONFORME a una venta devuelta (NO CONFORME)
    // que ya fue programada (tiene SOT y fecha); nunca a una sin programar.
    if (cargoEfectivo === 'grabaciones' && resultadoSuper === 'conforme' && !grabacionesRevisaProgramado
        && !(String(rows[0].sot || '').trim() && rows[0].fecha_programada)) {
      return res.status(409).json({ ok: false, mensaje: 'Solo una venta ya programada (con SOT y fecha) puede pasar a CONFORME.' });
    }
    if (
      cargoEfectivo === 'supgrabaciones' &&
      rows[0].tuvo_programacion &&
      ['aprobado', 'observado'].includes(resultadoSuper)
    ) {
      return res.status(409).json({
        ok: false,
        mensaje: 'Esta venta está en el segundo ciclo. Selecciona CONFORME, NO CONFORME o RECHAZADO.',
      });
    }

    if (cargoEfectivo === 'grabaciones' && !grabacionesRevisaProgramado && String(rows[0].estado || '').toUpperCase() !== 'VALIDADO') {
      return res.status(403).json({ ok: false, mensaje: 'Solo puedes gestionar ventas con estado VALIDADO' });
    }

    if (
      cargoEfectivo === 'seguimiento' &&
      String(rows[0].estado_supgrab || '').trim().toLowerCase() !== 'conforme' &&
      !rows[0].seguimiento_ingresado_at
    ) {
      return res.status(403).json({ ok: false, mensaje: 'La venta todavía no ha ingresado a Seguimiento' });
    }

    // Asesor solo puede modificar sus propias ventas
    if (esCargoAsesor(req.user.cargo) && rows[0].asesor_id !== req.user.id) {
      return res.status(403).json({ ok: false, mensaje: 'No puedes modificar ventas de otros asesores' });
    }

    // Asesor no puede cambiar el estado — eso corresponde a validacion, programacion, etc.
    if (esCargoAsesor(req.user.cargo) && estado !== undefined) {
      return res.status(403).json({ ok: false, mensaje: 'No tienes permiso para cambiar el estado de una venta' });
    }

    if (estado !== undefined && !ESTADOS_VALIDOS_PATCH.includes(estado.toUpperCase()))
      return res.status(400).json({ ok: false, mensaje: 'Estado inválido.' });

    if (estado_grab !== undefined && !ESTADOS_GRAB_OK.includes(String(estado_grab).toLowerCase()))
      return res.status(400).json({ ok: false, mensaje: 'estado_grab inválido' });
    if (estado_supgrab !== undefined && !ESTADOS_SUPGRAB_OK.includes(String(estado_supgrab).toLowerCase()))
      return res.status(400).json({ ok: false, mensaje: 'estado_supgrab inválido' });

    if (tipo_grabacion !== undefined && !TIPOS_GRABACION_OK.includes(String(tipo_grabacion).toLowerCase()))
      return res.status(400).json({ ok: false, mensaje: 'tipo_grabacion inválido' });
    const tipoGrabacionFinal = String(tipo_grabacion ?? rows[0].tipo_grabacion ?? '').toLowerCase();
    if (estado_grab !== undefined
        && String(estado_grab).toLowerCase() === 'grabado'
        && !tipoGrabacionFinal.startsWith('biometria')
        && !String(rows[0].audio_path || '').trim()) {
      return res.status(400).json({ ok: false, mensaje: 'Debes subir un archivo MP3 antes de marcar la venta como GRABADO' });
    }

    if (supervision_supgrab !== undefined) {
      if (cargoEfectivo !== 'supgrabaciones')
        return res.status(403).json({ ok: false, mensaje: 'Solo Supervisión de grabaciones puede aprobar o desaprobar la grabación' });
      if (!SUPERVISION_SUPGRAB_OK.includes(String(supervision_supgrab).toLowerCase()))
        return res.status(400).json({ ok: false, mensaje: 'supervision_supgrab inválido' });
    }

    if (tramo_seguimiento !== undefined && tramo_seguimiento !== '' && !TRAMOS_SEGUIMIENTO_OK.includes(tramo_seguimiento))
      return res.status(400).json({ ok: false, mensaje: 'tramo_seguimiento inválido' });

    const errObs = validar([
      errorTexto(obs_backoffice,   'obs_backoffice',   { max: 1000 }),
      errorTexto(observacion,      'observacion',      { max: 1000 }),
      errorTexto(obs_programacion, 'obs_programacion', { max: 1000 }),
      errorTexto(sot,              'sot',              { max: 100 }),
      errorFecha(fecha_programada, 'fecha_programada'),
      errorTexto(obs_validacion,   'obs_validacion',   { max: 1000 }),
      errorTexto(obs_supgrab,      'obs_supgrab',      { max: 1000 }),
      errorTexto(obs_seguimiento,    'obs_seguimiento',    { max: 1000 }),
      errorTexto(motivo_seguimiento, 'motivo_seguimiento', { max: 150 }),
    ]);
    if (errObs) return res.status(400).json({ ok: false, mensaje: errObs[0] });

    const campos = [], vals = [], cambios = [];
    const agregarCambio = (campo, valor) => {
      if (valor === undefined) return;
      const normalizado = campo === 'estado' ? String(valor).toUpperCase() : valor;
      campos.push(`${campo} = ?`);
      vals.push(normalizado);
      if (valorHistorial(rows[0][campo]) !== valorHistorial(normalizado)) {
        cambios.push({ campo, valorAnterior: rows[0][campo], valorNuevo: normalizado });
      }
    };
    // CAMBIO 5: al marcar conforme, no pisar estado si la venta ya avanzó más allá de VALIDADO
    let _estadoAplicar = estado;
    if (
      estado !== undefined &&
      String(estado).toUpperCase() === 'EN_EJECUCION' &&
      estado_supgrab !== undefined &&
      String(estado_supgrab).toLowerCase() === 'conforme'
    ) {
      const estadoActual = String(rows[0].estado || '').toUpperCase();
      const PRE_EJECUCION = new Set(['VENTA','GRABADO','APROBADO','VALIDADO','PROGRAMADO']);
      if (!PRE_EJECUCION.has(estadoActual)) _estadoAplicar = undefined;
    }
    // Guardia no_conforme: solo revertir a VALIDADO si la venta está en VALIDADO o APROBADO
    if (
      estado !== undefined &&
      String(estado).toUpperCase() === 'VALIDADO' &&
      estado_supgrab !== undefined &&
      String(estado_supgrab).toLowerCase() === 'no_conforme' &&
      cargoEfectivo !== 'programacion'
    ) {
      const estadoActual = String(rows[0].estado || '').toUpperCase();
      const PRE_NOCONFORME = new Set(['VALIDADO', 'APROBADO', 'PROGRAMADO']);
      if (!PRE_NOCONFORME.has(estadoActual)) _estadoAplicar = undefined;
    }
    // Guardia RECHAZADO de Programación: solo revertir a VALIDADO si la venta está en un estado de Programación
    if (
      estado !== undefined &&
      String(estado).toUpperCase() === 'VALIDADO' &&
      cargoEfectivo === 'programacion' &&
      estado_supgrab !== undefined &&
      ['sin_revisar', 'no_conforme'].includes(String(estado_supgrab).toLowerCase())
    ) {
      const estadoActual = String(rows[0].estado || '').toUpperCase();
      const ESTADOS_PROG_VAL = new Set(['VALIDADO','GRABADO','APROBADO','PROGRAMADO','PENDIENTE','BLOQUEADO','SIN_AGENDA','CARACTER_ESPECIAL']);
      if (!ESTADOS_PROG_VAL.has(estadoActual)) _estadoAplicar = undefined;
    }
    agregarCambio('estado', _estadoAplicar);
    agregarCambio('obs_backoffice', obs_backoffice);
    agregarCambio('observacion', observacion);
    agregarCambio('obs_programacion', obs_programacion);
    agregarCambio('sot', sot);
    agregarCambio('fecha_programada', fecha_programada);
    agregarCambio('obs_validacion', obs_validacion);
    agregarCambio('obs_supgrab', obs_supgrab);
    agregarCambio('estado_supgrab', estado_supgrab);
    if (estado_supgrab !== undefined && ['conforme', 'rechazado'].includes(String(estado_supgrab).toLowerCase())) {
      campos.push('seguimiento_ingresado_at = COALESCE(seguimiento_ingresado_at, NOW())');
    } else if (rows[0].seguimiento_ingresado_at && volvioAValidado && cargoEfectivo !== 'seguimiento' && modificaFlujo) {
      // Sale de Seguimiento: vuelve a recorrer Grabaciones / Programación.
      campos.push('seguimiento_ingresado_at = NULL');
    }
    // Venta con biometría: no requiere grabación. Al quedar VALIDADO se da por
    // grabada (tipo biometria / biometria_aislada) y pasa directo a Programación.
    let estadoGrabAplicar = estado_grab;
    let tipoGrabacionAplicar = tipo_grabacion === undefined ? undefined : String(tipo_grabacion).toLowerCase();
    if (
      String(_estadoAplicar || '').toUpperCase() === 'VALIDADO' &&
      String(rows[0].estado || '').toUpperCase() !== 'VALIDADO' &&
      estado_grab === undefined && tipo_grabacion === undefined && estado_supgrab === undefined &&
      String(rows[0].biometria || '').toUpperCase() === 'SI' &&
      !/AISLADA/i.test(rows[0].biometria_tipo || '') &&
      String(rows[0].estado_grab || '').toLowerCase() !== 'grabado'
    ) {
      estadoGrabAplicar = 'grabado';
      tipoGrabacionAplicar = /AISLADA/i.test(rows[0].biometria_tipo || '') ? 'biometria_aislada' : 'biometria';
    }
    agregarCambio('estado_grab', estadoGrabAplicar);
    agregarCambio('tipo_grabacion', tipoGrabacionAplicar);
    agregarCambio('supervision_supgrab', supervision_supgrab === undefined ? undefined : String(supervision_supgrab).toLowerCase());
    agregarCambio('obs_seguimiento', obs_seguimiento);
    agregarCambio('tramo_seguimiento', tramo_seguimiento);
    agregarCambio('motivo_seguimiento', motivo_seguimiento);

    if (estado !== undefined && String(estado).toUpperCase() === 'PROGRAMADO') {
      if (estado_supgrab === undefined) campos.push("estado_supgrab = 'programado'");
      if (estado_grab === undefined) campos.push("estado_grab = 'grabado'");
      campos.push('programacion_expira_at = DATE_ADD(NOW(), INTERVAL 2 HOUR)');
    } else if (estado !== undefined && String(estado).toUpperCase() === 'PENDIENTE') {
      campos.push('programacion_expira_at = NULL');
    } else if (estado_supgrab !== undefined && ['conforme', 'no_conforme', 'rechazado'].includes(String(estado_supgrab).toLowerCase())) {
      campos.push('programacion_expira_at = NULL');
    }

    // Responsable de "GRABANDO": SIEMPRE server-side desde el usuario
    // autenticado del token. grabando_por_id NUNCA se lee de req.body — el
    // frontend no puede enviarlo, y aunque lo enviara, arriba no se
    // desestructura, así que se ignora.
    // Cada usuario de Grabaciones que marque GRABANDO toma la venta. Así,
    // si Brito continúa una venta que antes tenía Iris, todos verán
    // inmediatamente "GRABANDO BRITO" en la cola compartida.
    // La devolución de Super de Grabaciones (observado) envía SIEMPRE
    // estado_grab:'grabando' junto con estado_supgrab:'observado' en el
    // mismo PATCH (ver SupGrabaciones.jsx guardarRevision) — se detecta por
    // esa combinación, no por el cargo del usuario (un cargo con permiso
    // delegado de supgrabaciones podría no coincidir con el check de rol).
    // Así, en el caso borde de una venta histórica sin responsable
    // registrado, jamás queda atribuida a quien la está revisando.
    const esDevolucionSuper = estado_supgrab !== undefined && (
      String(estado_supgrab).toLowerCase() === 'observado' ||
      (String(estado_supgrab).toLowerCase() === 'no_conforme' && String(rows[0].estado || '').toUpperCase() === 'PROGRAMADO')
    );
    if (estado_grab !== undefined && String(estado_grab).toLowerCase() === 'grabando' && !esDevolucionSuper) {
      campos.push('grabando_por_id = ?'); vals.push(req.user.id);
      campos.push('grabando_por_nombre = ?'); vals.push(req.user.nombre || req.user.usuario || 'Grabaciones');
    }

    if (!campos.length) return res.status(400).json({ ok: false, mensaje: 'Nada que actualizar' });

    await conn.beginTransaction();
    vals.push(req.params.id);
    await conn.query(`UPDATE ventas SET ${campos.join(', ')} WHERE id = ?`, vals);
    const actor = await obtenerActor(conn, req.user.id);
    const actorDelArea = actor ? { ...actor, cargo: cargoEfectivo } : actor;
    for (const cambio of cambios) {
      await registrarHistorial(conn, req.params.id, actorDelArea, cambio);
    }
    await conn.commit();
    res.json({ ok: true, mensaje: 'Venta actualizada' });
  } catch(e) {
    await conn.rollback().catch(() => {});
    console.error(e);
    res.status(500).json({ ok: false, mensaje: 'Error al actualizar venta' });
  } finally {
    conn.release();
  }
});

// ===== PATCH /api/ventas/:id/datos — editar datos básicos del cliente =====
// Solo modifica campos del cliente (nombre, DNI, teléfono, dirección, paquete, etc.)
// No toca: estado, estado_grab, estado_supgrab, observaciones operativas, audio.
router.patch('/:id/datos', auth(['supervisor','supcampo','jefatura','seguimiento','usuarios','validacion']), async (req, res) => {
  const conn = await db.getConnection();
  try {
    const ventaId = Number(req.params.id);
    if (!Number.isInteger(ventaId) || ventaId <= 0)
      return res.status(400).json({ ok: false, mensaje: 'ID de venta inválido.' });

    const {
      nombre, tipoDoc, dni, email,
      telefono1, telefono2,
      departamento, provincia, distrito, direccion, coordenadas,
      paquete, cuotaInstalacion, hogar, predio, tec, full, plano,
      fechaNac, lugarNac, padre, madre,
      cantDecos, cantMesh,
      observacion, canal,
      biometria, biometriaTipo, tipoOferta,
    } = req.body;
    const CANALES_VALIDOS_DATOS = ['NETCONTACT', 'KELS'];
    const canalNormDatos = canal !== undefined ? (canal ? String(canal).trim().toUpperCase() : '') : undefined;
    if (canalNormDatos && !CANALES_VALIDOS_DATOS.includes(canalNormDatos))
      return res.status(400).json({ ok: false, mensaje: 'Canal inválido.' });

    const errores = validar([
      errorTexto(nombre,         'nombre',         { max: 150 }),
      errorTexto(dni,            'dni',            { max: 20  }),
      errorTexto(email,          'email',          { max: 150 }),
      errorTexto(telefono1,      'telefono1',      { max: 20  }),
      errorTexto(telefono2,      'telefono2',      { max: 20  }),
      errorTexto(departamento,   'departamento',   { max: 100 }),
      errorTexto(provincia,      'provincia',      { max: 100 }),
      errorTexto(distrito,       'distrito',       { max: 100 }),
      errorTexto(direccion,      'direccion',      { max: 1000}),
      errorTexto(coordenadas,    'coordenadas',    { max: 255 }),
      errorTexto(paquete,        'paquete',        { max: 100 }),
      errorTexto(cuotaInstalacion,'cuotaInstalacion',{ max: 100}),
      errorTexto(hogar,          'hogar',          { max: 100 }),
      predio !== undefined ? errorEnum(predio, 'predio', ['HORIZONTAL', 'VERTICAL']) : null,
      errorTexto(tec,            'tec',            { max: 50  }),
      errorTexto(full,           'full',           { max: 50  }),
      errorTexto(plano,          'plano',          { max: 255 }),
      errorTexto(fechaNac,       'fechaNac',       { max: 10  }),
      errorTexto(lugarNac,       'lugarNac',       { max: 150 }),
      errorTexto(padre,          'padre',          { max: 150 }),
      errorTexto(madre,          'madre',          { max: 150 }),
      errorTexto(observacion,    'observacion',    { max: 1000}),
      tipoDoc !== undefined ? errorEnum(tipoDoc, 'tipoDoc', TIPO_DOC_OK) : null,
    ]);
    if (errores) return res.status(400).json({ ok: false, mensaje: errores[0] });

    const venta = await obtenerVentaConAsesor(conn, ventaId);
    if (!venta) return res.status(404).json({ ok: false, mensaje: 'Venta no encontrada.' });

    if (['supervisor','supcampo'].includes(req.user.cargo)) {
      const actor = await obtenerActor(conn, req.user.id);
      if (!supervisorPuedeGestionar(actor, venta))
        return res.status(403).json({ ok: false, mensaje: 'Solo puedes editar ventas de tu sala.' });
    }

    const errOferta = errorOferta(tipoOferta, predio !== undefined ? predio : venta.predio);
    if (errOferta) return res.status(400).json({ ok: false, mensaje: errOferta });

    const campos = [], vals = [], cambios = [];
    const agregar = (col, valorNuevo) => {
      if (valorNuevo === undefined) return;
      campos.push(`${col} = ?`);
      vals.push(valorNuevo === '' ? null : valorNuevo);
      if (valorHistorial(venta[col]) !== valorHistorial(valorNuevo === '' ? null : valorNuevo)) {
        cambios.push({ campo: col, valorAnterior: venta[col], valorNuevo: valorNuevo === '' ? null : valorNuevo });
      }
    };
    agregar('nombre',      nombre);
    agregar('tipo_doc',    tipoDoc);
    agregar('dni',         dni);
    agregar('email',       email);
    agregar('telefono1',   telefono1);
    agregar('telefono2',   telefono2);
    agregar('departamento',departamento);
    agregar('provincia',   provincia);
    agregar('distrito',    distrito);
    agregar('direccion',   direccion);
    agregar('coordenadas', coordenadas);
    agregar('paquete',     paquete);
    agregar('tipo_oferta', tipoOferta || undefined);
    agregar('cuota_inst',  cuotaInstalacion);
    agregar('claro_hogar', hogar);
    agregar('predio',      predio);
    agregar('tecnologia',  tec);
    agregar('full_claro',  full);
    agregar('plano',       plano);
    if (biometria !== undefined) {
      const bio = biometria ? String(biometria).toUpperCase() : null;
      if (bio && !BIOMETRIA_OK.includes(bio)) return res.status(400).json({ ok:false, mensaje:'Biometría inválida.' });
      const tipo = bio === 'SI' && biometriaTipo ? String(biometriaTipo).toUpperCase() : null;
      if (tipo && !BIOMETRIA_TIPOS_OK.includes(tipo)) return res.status(400).json({ ok:false, mensaje:'Tipo de biometría inválido.' });
      agregar('biometria',      bio);
      agregar('biometria_tipo', tipo);
    }
    agregar('fecha_nac',   fechaNac);
    agregar('lugar_nac',   lugarNac);
    agregar('padre',       padre);
    agregar('madre',       madre);
    agregar('cant_decos',  cantDecos !== undefined ? (parseInt(cantDecos) || 0) : undefined);
    agregar('cant_mesh',   cantMesh  !== undefined ? (parseInt(cantMesh)  || 0) : undefined);
    agregar('observacion', observacion);
    agregar('canal',       canalNormDatos);

    if (!campos.length) return res.status(400).json({ ok: false, mensaje: 'Nada que actualizar.' });

    await conn.beginTransaction();
    vals.push(ventaId);
    await conn.query(`UPDATE ventas SET ${campos.join(', ')} WHERE id = ?`, vals);
    const actor = await obtenerActor(conn, req.user.id);
    for (const cambio of cambios) {
      await registrarHistorial(conn, ventaId, actor, { ...cambio, tipo: 'ACTUALIZACION' });
    }
    let leadsSincronizados = 0;
    if (dni !== undefined || tipoDoc !== undefined) {
      leadsSincronizados = await sincronizarDocumentoConBackData(conn, venta, tipoDoc, dni, telefono1);
    }
    await conn.commit();
    res.json({ ok: true, leads_sincronizados:leadsSincronizados, mensaje:'Datos de la venta y Back Data actualizados.' });
  } catch (e) {
    await conn.rollback().catch(() => {});
    console.error(e);
    res.status(500).json({ ok: false, mensaje: 'Error al actualizar los datos de la venta.' });
  } finally {
    conn.release();
  }
});

// Plantillas de WhatsApp de seguimiento aprobadas en Meta para la cuenta SEGUIMIENTO.
// 'seguimiento_agosto' arma dia/hora desde fecha_programada + tramo_seguimiento;
// las otras dos solo necesitan {{nombre}}.
const PLANTILLAS_SEGUIMIENTO_WA = {
  seguimiento_agosto:                 { requiereProgramacion: true,  etiqueta: 'SEGUIMIENTO' },
  seguimiento_del_tecnico:             { requiereProgramacion: false, etiqueta: 'SEGUIMIENTO TECNICO' },
  instalacin_no_concretada__rechazada: { requiereProgramacion: false, etiqueta: 'INST RECHAZADA' },
};

// ===== POST /:id/enviar-seguimiento-whatsapp =====
// Envía una de las plantillas de PLANTILLAS_SEGUIMIENTO_WA (cuenta SEGUIMIENTO
// de leads-api) según req.body.plantilla.
router.post('/:id/enviar-seguimiento-whatsapp', auth(['seguimiento', 'jefatura']), async (req, res) => {
  const ventaId = Number(req.params.id);
  if (!Number.isInteger(ventaId) || ventaId <= 0)
    return res.status(400).json({ ok: false, mensaje: 'ID de venta inválido.' });

  const plantilla = String(req.body?.plantilla || '').trim();
  const config = PLANTILLAS_SEGUIMIENTO_WA[plantilla];
  if (!config) return res.status(400).json({ ok: false, mensaje: 'Plantilla de WhatsApp inválida.' });

  try {
    const [rows] = await db.query(
      `SELECT id, nombre, telefono1, fecha_programada, tramo_seguimiento FROM ventas WHERE id = ? LIMIT 1`,
      [ventaId]
    );
    const venta = rows[0];
    if (!venta) return res.status(404).json({ ok: false, mensaje: 'Venta no encontrada.' });
    if (!venta.telefono1) return res.status(400).json({ ok: false, mensaje: 'La venta no tiene teléfono registrado.' });

    let valores = { nombre: venta.nombre };
    let detalleDescripcion = '';

    if (config.requiereProgramacion) {
      if (!venta.fecha_programada) return res.status(400).json({ ok: false, mensaje: 'La venta no tiene fecha programada.' });

      const tramo = String(venta.tramo_seguimiento || '').trim().toUpperCase();
      const horaTexto = tramo === 'AM' ? '9 AM a 1 PM' : tramo === 'PM' ? '2 PM a 6 PM' : tramo === 'PM 3' ? '6 PM a 8 PM' : null;
      if (!horaTexto) return res.status(400).json({ ok: false, mensaje: 'La venta no tiene tramo de seguimiento (AM/PM) definido.' });

      // No usar new Date(string): "YYYY-MM-DD" se interpreta como medianoche UTC y
      // al convertir a hora de Peru (UTC-5) retrocede un dia. Se extrae directo del texto.
      const partesFecha = String(venta.fecha_programada).match(/^(\d{4})-(\d{2})-(\d{2})/);
      if (!partesFecha) return res.status(400).json({ ok: false, mensaje: 'Fecha programada inválida.' });
      const dia = `${partesFecha[3]}/${partesFecha[2]}`;

      valores = { nombre: venta.nombre, dia, hora: horaTexto };
      detalleDescripcion = ` — horario ${horaTexto}, fecha ${dia}`;
    }

    let data;
    try {
      const resp = await fetch(`${process.env.LEADS_API_URL}/api/interno/enviar-mensaje-personalizado`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', 'X-Internal-Key': process.env.INTERNAL_FUTURA_KEY },
        body: JSON.stringify({
          cuenta: 'SEGUIMIENTO',
          telefono: venta.telefono1,
          plantilla,
          valores,
        }),
      });
      data = await resp.json().catch(() => ({}));
      if (!resp.ok || !data.ok) {
        return res.status(502).json({ ok: false, mensaje: data.error || 'No se pudo enviar el mensaje de WhatsApp.' });
      }
    } catch (e) {
      console.error('[enviar-seguimiento-whatsapp] Error de conexión con leads-api:', e.message);
      return res.status(502).json({ ok: false, mensaje: 'No se pudo contactar el servicio de WhatsApp.' });
    }

    const actor = await obtenerActor(db, req.user.id);
    await registrarHistorial(db, ventaId, actor, {
      tipo: 'WHATSAPP',
      campo: 'plantilla_whatsapp',
      valorNuevo: plantilla,
      descripcion: `Mensaje de WhatsApp (${config.etiqueta}) enviado a ${venta.telefono1}${detalleDescripcion}`,
    });

    res.json({ ok: true, mensaje: 'Mensaje de WhatsApp enviado.', whatsapp_message_id: data.whatsapp_message_id || null });
  } catch (e) {
    console.error(e);
    res.status(500).json({ ok: false, mensaje: 'Error al enviar el mensaje de WhatsApp.' });
  }
});

// Parsea líneas de historial con formato "[dd/mm/yyyy, hh:mm - usuario] texto"
// (mismo formato que ya generan Validacion.jsx y SupGrabaciones.jsx al hacer
// append de cada tipificación). Devuelve fecha en "YYYY-MM-DD HH:MM:00" para
// que el frontend (textoFecha en VentaAssignmentModal.jsx) la formatee igual
// que un DATETIME real de MySQL. Líneas que no calcen con el formato se
// ignoran — no se les inventa fecha.
router.get('/:id/historial', auth(['jefatura', 'seguimiento']), async (req, res) => {
  const ventaId = Number(req.params.id);
  if (!Number.isInteger(ventaId) || ventaId <= 0) {
    return res.status(400).json({ ok: false, mensaje: 'Venta no válida.' });
  }
  try {
    const actor = await obtenerActor(db, req.user.id);
    // Jefatura y Seguimiento (cargo principal o adicional) ven el historial completo
    const permisosActor = Array.isArray(req.user.permisos) ? req.user.permisos : [];
    const puedeVer = actor && ['jefatura', 'seguimiento'].includes(actor.cargo)
      || permisosActor.includes('jefatura') || permisosActor.includes('seguimiento');
    if (!actor || !actor.activo || !puedeVer) {
      return res.status(403).json({ ok: false, mensaje: 'El historial completo es solo para Jefatura y Seguimiento.' });
    }
    const [ventas] = await db.query(`
      SELECT v.id, v.estado, v.created_at, v.asesor_id,
             COALESCE(u.nombre, v.asesor_nombre) AS asesor_nombre,
             COALESCE(NULLIF(v.sala_atribucion, ''), u.sala) AS asesor_sala
        FROM ventas v LEFT JOIN usuarios u ON u.id = v.asesor_id
       WHERE v.id = ? LIMIT 1
    `, [ventaId]);
    const venta = ventas[0];
    if (!venta) return res.status(404).json({ ok: false, mensaje: 'Venta no encontrada.' });
    const [cambios] = await db.query(`
      SELECT id, venta_id, tipo, modulo, campo, etiqueta, valor_anterior, valor_nuevo,
             descripcion, usuario_id, usuario_nombre, usuario_cargo, usuario_sala, created_at
        FROM venta_historial WHERE venta_id = ?
    `, [ventaId]);
    const [asignaciones] = await db.query(`
      SELECT id, asesor_anterior_nombre, asesor_anterior_sala, asesor_nuevo_nombre,
             asesor_nuevo_sala, cambiado_por_id, cambiado_por_nombre,
             cambiado_por_cargo, created_at
        FROM venta_asignaciones WHERE venta_id = ?
    `, [ventaId]);
    const historial = [{
      id: `creacion-${venta.id}`, tipo: 'CREACION', modulo: 'Asesor', campo: 'estado',
      etiqueta: 'Venta registrada', valor_anterior: null, valor_nuevo: venta.estado || 'VENTA',
      descripcion: 'Registro inicial de la venta en el sistema.', usuario_id: venta.asesor_id,
      usuario_nombre: venta.asesor_nombre || 'Usuario original', usuario_cargo: 'asesor',
      usuario_sala: venta.asesor_sala, created_at: venta.created_at,
    }, ...cambios, ...asignaciones.map(item => ({
      id: `asignacion-${item.id}`, tipo: 'REASIGNACION',
      modulo: MODULOS_POR_CARGO[item.cambiado_por_cargo] || item.cambiado_por_cargo || 'Jefatura',
      campo: 'asesor_id', etiqueta: 'Asesor responsable',
      valor_anterior: `${item.asesor_anterior_nombre || 'Sin asignar'} · ${item.asesor_anterior_sala || 'Sin sala'}`,
      valor_nuevo: `${item.asesor_nuevo_nombre || 'Sin asignar'} · ${item.asesor_nuevo_sala || 'Sin sala'}`,
      descripcion: 'La venta fue reasignada a otro asesor.', usuario_id: item.cambiado_por_id,
      usuario_nombre: item.cambiado_por_nombre, usuario_cargo: item.cambiado_por_cargo,
      usuario_sala: null, created_at: item.created_at,
    }))].sort((a, b) => String(a.created_at || '').localeCompare(String(b.created_at || '')) ||
      String(a.id).localeCompare(String(b.id)));
    res.json({ ok: true, data: historial });
  } catch(e) {
    console.error(e);
    res.status(500).json({ ok: false, mensaje: 'Error al obtener el historial completo de la venta.' });
  }
});

// ===== GET /api/ventas/:id/fotos =====
router.get('/:id/fotos', auth(ROLES_VENTAS), async (req, res) => {
  try {
    // Mismo control de propiedad que ya exigia el POST: sin esto, cualquier
    // asesor autenticado podia enumerar ventas ajenas (id secuencial) y leer
    // la ruta real de documentos/fotos de clientes que no le pertenecen.
    if (esCargoAsesor(req.user.cargo)) {
      const [rows] = await db.query(`SELECT asesor_id FROM ventas WHERE id = ?`, [req.params.id]);
      if (!rows.length) return res.status(404).json({ ok: false, mensaje: 'Venta no encontrada' });
      if (rows[0].asesor_id !== req.user.id) {
        return res.status(403).json({ ok: false, mensaje: 'No puedes ver fotos de ventas de otros asesores' });
      }
    }
    const [fotos] = await db.query(`SELECT * FROM venta_fotos WHERE venta_id = ? ORDER BY created_at ASC`, [req.params.id]);
    res.json({ ok: true, data: fotos });
  } catch(e) {
    res.status(500).json({ ok: false, mensaje: 'Error al obtener fotos' });
  }
});

// ===== POST /api/ventas/:id/fotos =====
router.post('/:id/fotos', auth(ROLES_VENTAS), uploadFoto.single('foto'), async (req, res) => {
  try {
    const [rows] = await db.query(`SELECT id, asesor_id FROM ventas WHERE id = ?`, [req.params.id]);
    if (!rows.length) return res.status(404).json({ ok: false, mensaje: 'Venta no encontrada' });
    if (!req.file)    return res.status(400).json({ ok: false, mensaje: 'No se recibió archivo' });

    // Asesor solo puede subir fotos de sus propias ventas
    if (esCargoAsesor(req.user.cargo) && rows[0].asesor_id !== req.user.id) {
      fs.unlinkSync(req.file.path);
      return res.status(403).json({ ok: false, mensaje: 'No puedes subir fotos de ventas de otros asesores' });
    }

    const ruta = 'uploads/fotos/' + req.file.filename;
    // Guardamos el nombre original saneado (sin rutas)
    const nombreSeguro = path.basename(req.file.originalname);
    await db.query(`INSERT INTO venta_fotos (venta_id, nombre, ruta, mimetype) VALUES (?,?,?,?)`,
      [req.params.id, nombreSeguro, ruta, req.file.mimetype]);
    const actor = await obtenerActor(db, req.user.id);
    await registrarHistorial(db, req.params.id, actor, {
      tipo: 'ARCHIVO',
      campo: 'foto',
      etiqueta: 'Foto o documento',
      valorAnterior: null,
      valorNuevo: nombreSeguro,
      descripcion: 'Se agregó un archivo a la venta.',
    });
    res.json({ ok: true, ruta, nombre: nombreSeguro, mensaje: 'Foto guardada' });
  } catch(e) {
    if (req.file && fs.existsSync(req.file.path)) fs.unlinkSync(req.file.path);
    res.status(500).json({ ok: false, mensaje: 'Error al guardar foto' });
  }
});

// ===== DELETE /api/ventas/:id/fotos/:fotoId =====
router.delete('/:id/fotos/:fotoId', auth(ROLES_VENTAS), async (req, res) => {
  try {
    const [rows] = await db.query(`SELECT * FROM venta_fotos WHERE id = ? AND venta_id = ?`, [req.params.fotoId, req.params.id]);
    if (!rows.length) return res.status(404).json({ ok: false, mensaje: 'Foto no encontrada' });
    try {
      const filePath = path.join(__dirname, '..', rows[0].ruta);
      if (fs.existsSync(filePath)) fs.unlinkSync(filePath);
    } catch(e) {}
    await db.query(`DELETE FROM venta_fotos WHERE id = ?`, [req.params.fotoId]);
    const actor = await obtenerActor(db, req.user.id);
    await registrarHistorial(db, req.params.id, actor, {
      tipo: 'ARCHIVO',
      campo: 'foto',
      etiqueta: 'Foto o documento',
      valorAnterior: rows[0].nombre,
      valorNuevo: 'Eliminado',
      descripcion: 'Se eliminó un archivo de la venta.',
    });
    res.json({ ok: true, mensaje: 'Foto eliminada' });
  } catch(e) {
    res.status(500).json({ ok: false, mensaje: 'Error al eliminar foto' });
  }
});

// ===== DELETE /api/ventas/:id =====
router.delete('/:id', auth(['supervisor','supcampo','jefatura']), async (req, res) => {
  try {
    const actor = await obtenerActor(db, req.user.id);
    const venta = await obtenerVentaConAsesor(db, req.params.id);
    if (!venta) return res.status(404).json({ ok: false, mensaje: 'Venta no encontrada' });
    if (!actor || !actor.activo || !['supervisor','supcampo','jefatura'].includes(actor.cargo)) {
      return res.status(403).json({ ok: false, mensaje: 'No tienes permiso para eliminar ventas.' });
    }
    if (['supervisor','supcampo'].includes(actor.cargo) && !supervisorPuedeGestionar(actor, venta)) {
      return res.status(403).json({ ok: false, mensaje: 'Solo puedes eliminar ventas de tu sala.' });
    }

    await db.query(`DELETE FROM ventas WHERE id = ?`, [req.params.id]);
    await db.query(
      `INSERT INTO eliminaciones
        (actor_id, actor_nombre, actor_cargo, tipo, registro_id, detalle, snapshot_json)
       VALUES (?, ?, ?, 'VENTA', ?, ?, ?)`,
      [
        actor.id,
        actor.nombre || 'Usuario',
        actor.cargo || '',
        String(req.params.id),
        `${venta.nombre || 'Sin nombre'} · DNI ${venta.dni || '—'} · Asesor ${venta.asesor_nombre || '—'}`,
        JSON.stringify(venta),
      ]
    );
    res.json({ ok: true, mensaje: 'Venta eliminada' });
  } catch(e) {
    res.status(500).json({ ok: false, mensaje: 'Error al eliminar venta' });
  }
});

module.exports = router;
