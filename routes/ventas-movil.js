/* ================================================
   ROUTES/VENTAS-MOVIL.JS
   Ventas CLARO MÓVIL para Jefatura y Seguimiento (selector Fija / Móvil). Se registran desde
   el formulario VEXA (routes/publico.js).
   ================================================ */
const express = require('express');
const router  = express.Router();
const db      = require('../database');
const auth    = require('../middleware/auth');
const { cambioDeEstado, asegurarTabla, datosEditados, registrarCambios } = require('../utils/ventasMovil');
const { vendedoresGrupoFutura, equiposCampoGrupoFutura } = require('../utils/salasGrupoFutura');

asegurarTabla().catch(e => console.error('[ventas-movil] no se pudo preparar la tabla:', e.message || e));

// GET /api/ventas-movil
router.get('/', auth(['jefatura', 'seguimiento']), async (req, res) => {
  try {
    await asegurarTabla();
    const [data] = await db.query(`
      SELECT vm.*, COALESCE(u.nombre, vm.asesor_nombre) AS asesor_nombre
        FROM ventas_movil vm LEFT JOIN usuarios u ON u.id = vm.asesor_id
       ORDER BY vm.id DESC LIMIT 5000
    `);
    res.json({ ok: true, data });
  } catch (e) {
    console.error('[GET /ventas-movil]', e.message || e);
    res.status(500).json({ ok: false, mensaje: 'Error al obtener las ventas móviles' });
  }
});

// GET /api/ventas-movil/reportes?desde=&hasta= — ventas por asesor, con su
// supervisor y el jefe directo de este (jerarquía de Grupo Futura).
// Incluye a los vendedores de campo que todavía no tienen ventas.
const FECHA_OK = /^20\d{2}-\d{2}-\d{2}$/;
const nombrePlano = n => String(n || '').normalize('NFD').replace(/[\u0300-\u036f]/g, '').trim().toUpperCase().replace(/\s+/g, ' ');
router.get('/reportes', auth(['jefatura']), async (req, res) => {
  try {
    const desde = String(req.query.desde || ''), hasta = String(req.query.hasta || '');
    if (!FECHA_OK.test(desde) || !FECHA_OK.test(hasta)) return res.status(400).json({ ok: false, mensaje: 'Elige un rango de fechas' });
    await asegurarTabla();
    const [[ventas], vendedores, equipos] = await Promise.all([
      db.query(`
        SELECT vm.estado, vm.asesor_id, vm.asesor_nombre, vm.sala, u.nombre AS u_nombre, u.usuario AS u_usuario, u.sala AS u_sala
          FROM ventas_movil vm LEFT JOIN usuarios u ON u.id = vm.asesor_id
         WHERE vm.created_at >= ? AND vm.created_at < DATE_ADD(?, INTERVAL 1 DAY)`, [desde, hasta]),
      vendedoresGrupoFutura().catch(() => null),
      equiposCampoGrupoFutura().catch(() => null),
    ]);
    const porEquipo = new Map((equipos || []).map(e => [String(e.equipo).toUpperCase(), e]));
    const nuevo = (nombre, sala) => {
      const equipo = String(sala || 'SIN EQUIPO').trim().toUpperCase();
      const e = porEquipo.get(equipo);
      return {
        nombre: String(nombre || 'SIN NOMBRE').trim().toUpperCase(), equipo,
        supervisor: e?.lider?.nombre || '', jefe: e?.jefe_area?.nombre || e?.jefe_comercial?.nombre || '',
        total: 0, PENDIENTE: 0, PROGRAMADO: 0, ACTIVA: 0, CAIDA: 0,
      };
    };
    const asesores = [], porUsuario = new Map(), porNombre = new Map(), otros = new Map();
    for (const x of vendedores || []) {
      if (!x.equipo) continue;
      const a = nuevo(x.nombre, x.equipo);
      asesores.push(a);
      if (x.usuario) porUsuario.set(String(x.usuario).trim().toLowerCase(), a);
      porNombre.set(nombrePlano(x.nombre), a);
    }
    for (const v of ventas) {
      const nombre = v.u_nombre || v.asesor_nombre;
      let a = porUsuario.get(String(v.u_usuario || '').trim().toLowerCase()) || porNombre.get(nombrePlano(nombre));
      if (!a) {
        const clave = v.asesor_id || nombrePlano(nombre);
        a = otros.get(clave);
        if (!a) { a = nuevo(nombre, v.u_sala || v.sala); otros.set(clave, a); asesores.push(a); }
      }
      a.total++;
      if (a[v.estado] !== undefined) a[v.estado]++;
    }
    res.json({ ok: true, asesores, aviso: vendedores && equipos ? '' : 'No se pudieron cargar todos los equipos de campo. Se volverá a intentar en un momento.' });
  } catch (e) {
    console.error('[GET /ventas-movil/reportes]', e.message || e);
    res.status(500).json({ ok: false, mensaje: 'Error al obtener los reportes' });
  }
});

// Guarda los cambios de una venta y su historial, en una transacción
async function actualizar(req, res, cambios) {
  const conn = await db.getConnection();
  try {
    await conn.beginTransaction();
    const [filas] = await conn.query('SELECT * FROM ventas_movil WHERE id = ? FOR UPDATE', [Number(req.params.id) || 0]);
    const antes = filas[0];
    if (!antes) {
      await conn.rollback();
      return res.status(404).json({ ok: false, mensaje: 'Venta no encontrada' });
    }
    const usuario = req.user.nombre || req.user.usuario || null;
    if (await registrarCambios(conn, antes, cambios, usuario)) {
      await conn.query('UPDATE ventas_movil SET ? WHERE id = ?', [{ ...cambios, actualizado_por: usuario }, antes.id]);
    }
    await conn.commit();
    res.json({ ok: true });
  } catch (e) {
    await conn.rollback().catch(() => {});
    console.error('[PATCH /ventas-movil]', e.message || e);
    res.status(500).json({ ok: false, mensaje: 'Error al actualizar la venta' });
  } finally {
    conn.release();
  }
}

// PATCH /api/ventas-movil/:id — Seguimiento: { estado?, sec, fechaProgramada, motivo, comentario? }
router.patch('/:id', auth(['jefatura', 'seguimiento']), async (req, res) => {
  try {
    await asegurarTabla();
  } catch (e) {
    console.error('[PATCH /ventas-movil]', e.message || e);
    return res.status(500).json({ ok: false, mensaje: 'Error al actualizar la venta' });
  }
  const cambios = {};
  if (req.body?.estado !== undefined) {
    const r = cambioDeEstado(req.body);
    if (r.error) return res.status(400).json({ ok: false, mensaje: r.error });
    Object.assign(cambios, r.cambios);
  }
  if (req.body?.comentario !== undefined) cambios.comentario = String(req.body.comentario || '').trim().substring(0, 1000) || null;
  if (!Object.keys(cambios).length) return res.status(400).json({ ok: false, mensaje: 'Nada que actualizar' });
  return actualizar(req, res, cambios);
});

// PUT /api/ventas-movil/:id/datos — editar los datos del cliente y de la línea
router.put('/:id/datos', auth(['jefatura', 'seguimiento']), async (req, res) => {
  const r = datosEditados(req.body || {});
  if (r.error) return res.status(400).json({ ok: false, mensaje: r.error });
  try {
    await asegurarTabla();
  } catch (e) {
    console.error('[PUT /ventas-movil/datos]', e.message || e);
    return res.status(500).json({ ok: false, mensaje: 'Error al actualizar la venta' });
  }
  return actualizar(req, res, r.cambios);
});

// GET /api/ventas-movil/:id/historial — cambios de la venta, del más nuevo al más antiguo
router.get('/:id/historial', auth(['jefatura', 'seguimiento']), async (req, res) => {
  try {
    await asegurarTabla();
    const id = Number(req.params.id) || 0;
    const [[venta]] = await db.query("SELECT DATE_FORMAT(created_at, '%Y-%m-%d %H:%i') AS created_at, asesor_nombre FROM ventas_movil WHERE id = ?", [id]);
    if (!venta) return res.status(404).json({ ok: false, mensaje: 'Venta no encontrada' });
    const [data] = await db.query(`
      SELECT id, campo, valor_anterior, valor_nuevo, usuario_nombre, DATE_FORMAT(created_at, '%Y-%m-%d %H:%i') AS created_at
        FROM ventas_movil_historial WHERE venta_id = ? ORDER BY id DESC LIMIT 500`, [id]);
    res.json({ ok: true, data, registro: venta });
  } catch (e) {
    console.error('[GET /ventas-movil/historial]', e.message || e);
    res.status(500).json({ ok: false, mensaje: 'Error al obtener el historial' });
  }
});

// DELETE /api/ventas-movil/:id — la copia queda en Eliminaciones generales (se puede restablecer)
router.delete('/:id', auth(['jefatura']), async (req, res) => {
  const conn = await db.getConnection();
  try {
    await conn.beginTransaction();
    const [filas] = await conn.query('SELECT * FROM ventas_movil WHERE id = ? FOR UPDATE', [Number(req.params.id) || 0]);
    const venta = filas[0];
    if (!venta) {
      await conn.rollback();
      return res.status(404).json({ ok: false, mensaje: 'Venta no encontrada' });
    }
    await conn.query(
      `INSERT INTO eliminaciones (actor_id, actor_nombre, actor_cargo, tipo, registro_id, detalle, snapshot_json)
       VALUES (?, ?, ?, 'VENTA_MOVIL', ?, ?, ?)`,
      [req.user.id, req.user.nombre || 'Jefatura', req.user.cargo || '', String(venta.id),
        `${venta.nombre} · ${venta.tipo_doc} ${venta.dni} · Asesor ${venta.asesor_nombre || '—'}`, JSON.stringify(venta)]
    );
    await conn.query('DELETE FROM ventas_movil WHERE id = ?', [venta.id]);
    await conn.commit();
    res.json({ ok: true });
  } catch (e) {
    await conn.rollback().catch(() => {});
    console.error('[DELETE /ventas-movil]', e.message || e);
    res.status(500).json({ ok: false, mensaje: 'Error al eliminar la venta' });
  } finally {
    conn.release();
  }
});

module.exports = router;
