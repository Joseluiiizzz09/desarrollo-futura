const express = require('express');
const router  = express.Router();
const db      = require('../database');
const verificarClaveInternaPrizma = require('../middleware/verificarClaveInternaPrizma');
const verificarClaveInternaGrupoFutura = require('../middleware/verificarClaveInternaGrupoFutura');
const verificarClaveInternaWhatsapp = require('../middleware/verificarClaveInternaWhatsapp');
const crypto  = require('crypto');
const bcrypt  = require('bcryptjs');
const { validar, errorTexto, errorEmail, errorDni, errorFecha, errorEnteroPositivo, errorEnum, TIPO_DOC_OK } = require('../middleware/validar');

function fechaPeruHoy() {
  const ahora = new Date();
  const peru  = new Date(ahora.getTime() + ahora.getTimezoneOffset()*60000 + (-5*60*60000));
  return peru.getFullYear()+'-'+String(peru.getMonth()+1).padStart(2,'0')+'-'+String(peru.getDate()).padStart(2,'0');
}
function horaPeruAhora() {
  const ahora = new Date();
  const peru  = new Date(ahora.getTime() + ahora.getTimezoneOffset()*60000 + (-5*60*60000));
  return String(peru.getHours()).padStart(2,'0')+':'+String(peru.getMinutes()).padStart(2,'0');
}
function normalizarN1(valor) {
  return String(valor || '').replace(/\D+/g, '');
}

// POST /api/interno/lead-prizma
// Crea un lead nuevo (sin tipificar, sin asignar) a partir de un numero
// sincronizado automaticamente desde Prizma. Protegido por X-Internal-Key.
// Body: { n1, campana }
router.post('/lead-prizma', verificarClaveInternaPrizma, async (req, res) => {
  try {
    const n1 = normalizarN1(req.body?.n1);
    if (!n1) return res.status(400).json({ ok: false, mensaje: 'Falta el numero (n1)' });

    const campana  = String(req.body?.campana || 'YOPI').trim() || 'YOPI';
    const fechaHoy = fechaPeruHoy();

    const [existentes] = await db.query(`
      SELECT id FROM leads
      WHERE n1_normalizado = ?
        AND fecha = ? AND campana = ?
      LIMIT 1
    `, [n1, fechaHoy, campana]);
    if (existentes.length) {
      return res.json({ ok: true, ya_existia: true, id: existentes[0].id });
    }

    const historial = JSON.stringify([{
      tipo: 'CARGA', cargadoPor: 'Sistema Prizma', hora: horaPeruAhora(),
      fecha: fechaHoy, motivo: 'Sincronizacion automatica desde Prizma (SIN COBERTURA)',
    }]);

    const [result] = await db.query(`
      INSERT INTO leads (campana, n1, fecha, sin_asignar, historial, rotaciones, creado_por_nombre, creado_por_usuario)
      VALUES (?, ?, ?, 1, ?, 0, 'Sistema Prizma', 'sistema-prizma')
    `, [campana, n1, fechaHoy, historial]);

    res.json({ ok: true, id: result.insertId });
  } catch (e) {
    console.error('[interno/lead-prizma] Error:', e);
    res.status(500).json({ ok: false, mensaje: 'Error al crear el lead' });
  }
});

// POST /api/interno/lead-whatsapp
// Lo llama el servicio de WhatsApp (whatsapp-service) cuando un cliente escribe
// en vivo: lo registra en la Base (sin tipificar, sin asignar) por numero y/o
// @usuario, con la campana de la linea por la que escribio.
// Protegido por X-Internal-Key. Body: { n1?, usuario_whatsapp?, campana }
// Columnas del anuncio de Meta del que vino el lead (se crean solas)
let columnasAnuncio = null;
function asegurarColumnasAnuncio() {
  if (!columnasAnuncio) {
    columnasAnuncio = (async () => {
      const [c] = await db.query("SHOW COLUMNS FROM leads LIKE 'anuncio_%'");
      const hay = new Set(c.map(x => x.Field));
      if (!hay.has('anuncio_id')) await db.query('ALTER TABLE leads ADD COLUMN anuncio_id VARCHAR(64) NULL');
      if (!hay.has('anuncio_titulo')) await db.query('ALTER TABLE leads ADD COLUMN anuncio_titulo VARCHAR(255) NULL');
      if (!hay.has('anuncio_url')) await db.query('ALTER TABLE leads ADD COLUMN anuncio_url VARCHAR(500) NULL');
      if (!hay.has('anuncio_origen')) await db.query('ALTER TABLE leads ADD COLUMN anuncio_origen VARCHAR(60) NULL');
    })().catch(e => { columnasAnuncio = null; console.error('[leads anuncio]', e.message || e); });
  }
  return columnasAnuncio;
}
asegurarColumnasAnuncio();

router.post('/lead-whatsapp', verificarClaveInternaWhatsapp, async (req, res) => {
  try {
    const anuncio = {
      id: String(req.body?.anuncio_id || '').trim().substring(0, 64),
      titulo: String(req.body?.anuncio_titulo || '').trim().substring(0, 255),
      url: String(req.body?.anuncio_url || '').trim().substring(0, 500),
      origen: String(req.body?.anuncio_origen || '').trim().substring(0, 60),
    };
    const hayAnuncio = Boolean(anuncio.id || anuncio.titulo || anuncio.url || anuncio.origen);
    if (hayAnuncio) await asegurarColumnasAnuncio();
    let n1 = normalizarN1(req.body?.n1);
    // La Base guarda el celular peruano de 9 digitos: se quita el 51 del codigo de pais
    if (n1.length === 11 && n1.startsWith('51')) n1 = n1.slice(2);
    n1 = n1.substring(0, 20);
    const usuario = String(req.body?.usuario_whatsapp || '').trim().replace(/^@+/, '').substring(0, 100);
    if (!n1 && !usuario) {
      return res.status(400).json({ ok: false, mensaje: 'Falta el numero (n1) o el usuario de WhatsApp' });
    }
    const campana = String(req.body?.campana || '').trim().substring(0, 100);
    if (!campana) return res.status(400).json({ ok: false, mensaje: 'Falta la campana' });

    const fechaHoy = fechaPeruHoy();

    // Mismo criterio de duplicado que la Base: mismo dia y misma campana
    const [existentes] = n1
      ? await db.query(`
          SELECT id FROM leads
          WHERE n1_normalizado = ? AND fecha = ? AND campana = ?
          LIMIT 1
        `, [n1, fechaHoy, campana])
      : await db.query(`
          SELECT id FROM leads
          WHERE usuario_whatsapp = ? AND fecha = ? AND campana = ?
          LIMIT 1
        `, [usuario, fechaHoy, campana]);
    if (existentes.length) {
      if (hayAnuncio) await db.query(`UPDATE leads SET anuncio_id = COALESCE(anuncio_id, ?), anuncio_titulo = COALESCE(anuncio_titulo, ?),
        anuncio_url = COALESCE(anuncio_url, ?), anuncio_origen = COALESCE(anuncio_origen, ?) WHERE id = ?`,
        [anuncio.id || null, anuncio.titulo || null, anuncio.url || null, anuncio.origen || null, existentes[0].id]).catch(() => {});
      return res.json({ ok: true, ya_existia: true, id: existentes[0].id });
    }

    const historial = JSON.stringify([{
      tipo: 'CARGA', cargadoPor: 'WhatsApp', hora: horaPeruAhora(),
      fecha: fechaHoy, motivo: 'Ingreso automatico desde WhatsApp',
      origenCarga: 'WhatsApp', origenUsuario: 'sistema-whatsapp',
    }]);

    const [result] = await db.query(`
      INSERT INTO leads (campana, n1, usuario_whatsapp, fecha, sin_asignar, historial, rotaciones,
                         creado_por_nombre, creado_por_usuario)
      VALUES (?, ?, ?, ?, 1, ?, 0, 'WhatsApp', 'sistema-whatsapp')
    `, [campana, n1, usuario, fechaHoy, historial]);
    if (hayAnuncio) await db.query('UPDATE leads SET anuncio_id = ?, anuncio_titulo = ?, anuncio_url = ?, anuncio_origen = ? WHERE id = ?',
      [anuncio.id || null, anuncio.titulo || null, anuncio.url || null, anuncio.origen || null, result.insertId]).catch(() => {});

    res.json({ ok: true, id: result.insertId });
  } catch (e) {
    console.error('[interno/lead-whatsapp] Error:', e);
    res.status(500).json({ ok: false, mensaje: 'Error al crear el lead' });
  }
});

// ==================== VENTAS CLARO DESDE GRUPO FUTURA ====================
// Grupo Futura (WIN) registra ventas con operador CLARO y las envía aquí: entran
// en estado VENTA (bandeja de Validación). Se asignan al usuario de FUTURA con
// el mismo `usuario` que quien la cargó; si no existe, se crea. Cada venta
// guarda origen_grupo_futura_id para no duplicarse si Grupo Futura reintenta.
let promesaColumnaOrigen;
function asegurarColumnaOrigen() {
  if (!promesaColumnaOrigen) {
    promesaColumnaOrigen = (async () => {
      await db.query(`ALTER TABLE ventas ADD COLUMN origen_grupo_futura_id INT NULL`)
        .catch(err => { if (err.code !== 'ER_DUP_FIELDNAME') throw err; });
      await db.query(`ALTER TABLE ventas ADD UNIQUE INDEX uq_ventas_origen_grupo_futura (origen_grupo_futura_id)`)
        .catch(err => { if (err.code !== 'ER_DUP_KEYNAME') throw err; });
    })().catch(error => { promesaColumnaOrigen = null; throw error; });
  }
  return promesaColumnaOrigen;
}
asegurarColumnaOrigen().catch(e => console.error('[interno/venta-grupo-futura] columna origen:', e.message || e));

function normalizarNombrePersonal(nombre) {
  return String(nombre || '').trim().replace(/\s+/g, ' ').toUpperCase();
}

// POST /api/interno/venta-grupo-futura
// Body: { origenId, asesor:{ usuario, nombre, cargo, genero }, venta:{ ...campos del formulario Claro } }
router.post('/venta-grupo-futura', verificarClaveInternaGrupoFutura, async (req, res) => {
  let conn;
  try {
    await asegurarColumnaOrigen();
    const origenId = Number(req.body?.origenId);
    const asesor = req.body?.asesor || {};
    const v = req.body?.venta || {};
    if (!Number.isInteger(origenId) || origenId <= 0) return res.status(400).json({ ok: false, mensaje: 'origenId inválido' });
    const usuario = String(asesor.usuario || '').trim().toLowerCase().substring(0, 100);
    const nombreAsesor = normalizarNombrePersonal(asesor.nombre).substring(0, 150);
    if (!usuario || !nombreAsesor) return res.status(400).json({ ok: false, mensaje: 'Falta el usuario o nombre de quien cargó la venta' });

    // Mismos campos obligatorios que el formulario de venta de FUTURA
    const errores = validar([
      errorTexto(v.nombre, 'nombre', { requerido: true, max: 150 }),
      errorTexto(v.dni, 'dni', { requerido: true }),
      errorDni(v.dni, v.tipoDoc || 'DNI'),
      errorTexto(v.email, 'email', { requerido: true, max: 150 }),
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
      errorTexto(v.tec, 'tecnologia', { requerido: true, max: 100 }),
      errorTexto(v.paquete, 'paquete', { requerido: true, max: 255 }),
      errorTexto(v.full, 'fullClaro', { requerido: true, max: 20 }),
      errorTexto(v.plano, 'plano', { requerido: true, max: 100 }),
      errorTexto(v.obs, 'observacion', { max: 1000 }),
      errorEnteroPositivo(v.cantDecos, 'cantDecos', { max: 10 }),
      errorEnteroPositivo(v.cantMesh, 'cantMesh', { max: 10 }),
    ]);
    if (errores) return res.status(400).json({ ok: false, mensaje: errores[0], errores });

    conn = await db.getConnection();
    await conn.beginTransaction();

    // Ya se recibió antes (reintento de Grupo Futura): se devuelve la misma
    const [previas] = await conn.query('SELECT id, asesor_id FROM ventas WHERE origen_grupo_futura_id = ? LIMIT 1', [origenId]);
    if (previas.length) {
      await conn.commit();
      return res.json({ ok: true, id: previas[0].id, asesor_id: previas[0].asesor_id, ya_existia: true });
    }

    // Usuario de FUTURA con el mismo `usuario` (sin importar su cargo). Si no
    // existe NO se crea: la venta queda a nombre del vendedor de Grupo Futura
    // (asesor_nombre) sin asesor_id.
    const [usuarios] = await conn.query('SELECT id, nombre, sala FROM usuarios WHERE usuario = ? LIMIT 1', [usuario]);
    const dueno = usuarios[0] || { id: null, nombre: nombreAsesor, sala: null };
    const usuarioCreado = false;

    const [result] = await conn.query(`
      INSERT INTO ventas (
        asesor_id, asesor_nombre, tipo_doc, dni, nombre, email,
        telefono1, telefono2, departamento, provincia, distrito,
        direccion, coordenadas, fecha_nac, lugar_nac, padre, madre,
        cuota_inst, claro_hogar, predio, tecnologia, paquete,
        full_claro, cant_decos, cant_mesh, plano, estado, observacion,
        sala_atribucion, origen_grupo_futura_id
      ) VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)
    `, [
      dueno.id, dueno.nombre || nombreAsesor, v.tipoDoc || 'DNI', v.dni || null, v.nombre || null, v.email || null,
      v.telefono1 || null, v.telefono2 || null, v.departamento || null,
      v.provincia || null, v.distrito || null, v.direccion || null,
      v.coordenadas || null, v.fechaNac || null, v.lugarNac || null,
      v.padre || null, v.madre || null,
      v.cuotaInstalacion || null, v.hogar || null, v.predio || null, v.tec || null,
      v.paquete || null, v.full || null,
      parseInt(v.cantDecos) || 0, parseInt(v.cantMesh) || 0,
      v.plano || null, 'VENTA', `[Grupo Futura] ${String(v.obs || '').trim()}`.substring(0, 1000),
      // Sin sala en FUTURA: su equipo de campo en Grupo Futura ("SUP. CAMPO …")
      dueno.sala || String(asesor.equipo || '').trim().toUpperCase().substring(0, 50) || null, origenId,
    ]);

    await conn.commit();
    console.log(`[interno/venta-grupo-futura] venta ${result.insertId} (GF ${origenId}) -> ${usuario}${usuarioCreado ? ' (usuario creado)' : ''}`);
    res.json({ ok: true, id: result.insertId, asesor_id: dueno.id, usuario_creado: usuarioCreado });
  } catch (e) {
    if (conn) await conn.rollback().catch(() => {});
    console.error('[interno/venta-grupo-futura] Error:', e);
    res.status(500).json({ ok: false, mensaje: 'Error al registrar la venta' });
  } finally {
    conn?.release();
  }
});

// POST /api/interno/desbloquear-formulario  Body: { usuario }
// Grupo Futura lo llama al desbloquear a un usuario: reinicia sus intentos
// fallidos en el formulario público de ventas (que vive en FUTURA).
router.post('/desbloquear-formulario', verificarClaveInternaGrupoFutura, (req, res) => {
  const usuario = String(req.body?.usuario || '').trim().toLowerCase().substring(0, 100);
  if (!usuario) return res.status(400).json({ ok: false, mensaje: 'Falta el usuario' });
  require('../security/loginRateLimit').desbloquearFormulario(usuario);
  res.json({ ok: true });
});

// ==================== BASE DE GRUPO FUTURA ====================
// Grupo Futura envía aquí los números de su Base que no terminaron en venta
// (todo menos VENTA CERRADA e INSTALADO) con un día de espera. Entran como
// números nuevos del día, sin asesor y sin tipificar, para que Back Data los
// asigne. La última tipificación de Grupo Futura queda en el historial.
// Si el número ya está en la Base de FUTURA (cualquier fecha) no se agrega.
const CAMPANA_GF = 'CRL';
let promesaColumnaOrigenLead;
function asegurarColumnaOrigenLead() {
  if (!promesaColumnaOrigenLead) {
    promesaColumnaOrigenLead = (async () => {
      await db.query(`ALTER TABLE leads ADD COLUMN origen_gf_lead_id INT NULL`)
        .catch(err => { if (err.code !== 'ER_DUP_FIELDNAME') throw err; });
      await db.query(`ALTER TABLE leads ADD UNIQUE INDEX uq_leads_origen_gf (origen_gf_lead_id)`)
        .catch(err => { if (err.code !== 'ER_DUP_KEYNAME') throw err; });
      // Todos los números que vienen de Grupo Futura van en la campaña CRL
      await db.query(`UPDATE leads SET campana = ? WHERE origen_gf_lead_id IS NOT NULL AND campana <> ?`, [CAMPANA_GF, CAMPANA_GF]);
    })().catch(error => { promesaColumnaOrigenLead = null; throw error; });
  }
  return promesaColumnaOrigenLead;
}
asegurarColumnaOrigenLead().catch(e => console.error('[interno/leads-grupo-futura] columna origen:', e.message || e));

function normalizarNumeroBase(valor) {
  return String(valor || '').replace(/[\s\-()+.]/g, '');
}

// POST /api/interno/leads-grupo-futura
// Body: { leads: [{ origenId, campana, distrito, n1, n2, usuario_whatsapp, tipo_contacto,
//                   direccion, coordenadas, fecha, tipif_vend, asesor_nombre }] }
// Respuesta: { ok, resultados: [{ origenId, estado: 'creado'|'duplicado'|'invalido', id? }] }
router.post('/leads-grupo-futura', verificarClaveInternaGrupoFutura, async (req, res) => {
  try {
    const lista = Array.isArray(req.body?.leads) ? req.body.leads : null;
    if (!lista || !lista.length) return res.status(400).json({ ok: false, mensaje: 'Faltan los leads' });
    if (lista.length > 200) return res.status(400).json({ ok: false, mensaje: 'Máximo 200 leads por envío' });
    await asegurarColumnaOrigenLead();

    const texto = (x, max) => String(x ?? '').trim().substring(0, max);
    const fechaHoy = fechaPeruHoy();
    const hora = horaPeruAhora();
    const vistosN1 = new Set();
    const vistosUsuario = new Set();
    const resultados = [];

    for (const l of lista) {
      const origenId = Number(l?.origenId);
      if (!Number.isInteger(origenId) || origenId <= 0) { resultados.push({ origenId: l?.origenId, estado: 'invalido' }); continue; }
      const n1 = texto(l.n1, 20);
      const n1Norm = normalizarNumeroBase(n1);
      const usuario = texto(l.usuario_whatsapp, 100).replace(/^@+/, '');
      if (!n1Norm && !usuario) { resultados.push({ origenId, estado: 'invalido' }); continue; }

      // Ya llegó antes (reintento de Grupo Futura)
      const [previo] = await db.query('SELECT id FROM leads WHERE origen_gf_lead_id = ? LIMIT 1', [origenId]);
      if (previo.length) { resultados.push({ origenId, estado: 'creado', id: previo[0].id }); continue; }

      // Duplicado: el número (o el usuario de WhatsApp) ya está en la Base
      let duplicado = false;
      if (n1Norm) {
        if (vistosN1.has(n1Norm)) duplicado = true;
        else {
          const [ex] = await db.query('SELECT id FROM leads WHERE n1_normalizado = ? LIMIT 1', [n1Norm]);
          duplicado = ex.length > 0;
        }
      } else {
        if (vistosUsuario.has(usuario.toLowerCase())) duplicado = true;
        else {
          const [ex] = await db.query('SELECT id FROM leads WHERE usuario_whatsapp = ? LIMIT 1', [usuario]);
          duplicado = ex.length > 0;
        }
      }
      if (n1Norm) vistosN1.add(n1Norm); else vistosUsuario.add(usuario.toLowerCase());
      if (duplicado) { resultados.push({ origenId, estado: 'duplicado' }); continue; }

      const tipifGF = texto(l.tipif_vend, 100);
      const historial = JSON.stringify([{
        tipo: 'CARGA', cargadoPor: 'Grupo Futura', hora, fecha: fechaHoy,
        motivo: `Viene de la Base de Grupo Futura (${texto(l.campana, 100) || 'sin campaña'}, ${texto(l.fecha, 10) || 'sin fecha'})`
          + (tipifGF ? ` · última tipificación allá: ${tipifGF}` : ' · sin tipificar allá')
          + (l.asesor_nombre ? ` · asesor: ${texto(l.asesor_nombre, 150)}` : ''),
        origenCarga: 'Grupo Futura', origenUsuario: 'sistema-grupofutura',
      }]);
      const tipoContacto = texto(l.tipo_contacto, 20).toUpperCase() || 'LLAMADA';
      try {
        const [r] = await db.query(`
          INSERT INTO leads (campana, distrito, n1, n2, usuario_whatsapp, tipo_contacto, direccion, coordenadas,
                             fecha, sin_asignar, historial, rotaciones, creado_por_nombre, creado_por_usuario, origen_gf_lead_id)
          VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, 1, ?, 0, 'Grupo Futura', 'sistema-grupofutura', ?)
        `, [CAMPANA_GF, texto(l.distrito, 100), n1, texto(l.n2, 20) || null, usuario, tipoContacto,
            texto(l.direccion, 2000) || null, texto(l.coordenadas, 255), fechaHoy, historial, origenId]);
        resultados.push({ origenId, estado: 'creado', id: r.insertId });
      } catch (e) {
        if (e.code === 'ER_DUP_ENTRY') {
          const [ya] = await db.query('SELECT id FROM leads WHERE origen_gf_lead_id = ? LIMIT 1', [origenId]);
          resultados.push({ origenId, estado: 'creado', id: ya[0]?.id });
        } else throw e;
      }
    }
    const creados = resultados.filter(r => r.estado === 'creado').length;
    console.log(`[interno/leads-grupo-futura] ${lista.length} recibidos, ${creados} agregados a la Base`);
    res.json({ ok: true, resultados });
  } catch (e) {
    console.error('[interno/leads-grupo-futura] Error:', e);
    res.status(500).json({ ok: false, mensaje: 'Error al recibir la Base de Grupo Futura' });
  }
});

module.exports = router;
