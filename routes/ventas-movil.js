/* ================================================
   ROUTES/VENTAS-MOVIL.JS
   Ventas CLARO MÓVIL para Jefatura (selector Fija / Móvil). Se registran desde
   el formulario VEXA (routes/publico.js).
   ================================================ */
const express = require('express');
const router  = express.Router();
const db      = require('../database');
const auth    = require('../middleware/auth');
const { cambioDeEstado, asegurarTabla } = require('../utils/ventasMovil');
const { vendedoresGrupoFutura } = require('../utils/salasGrupoFutura');

asegurarTabla().catch(e => console.error('[ventas-movil] no se pudo preparar la tabla:', e.message || e));

// GET /api/ventas-movil
router.get('/', auth(['jefatura']), async (req, res) => {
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

// GET /api/ventas-movil/reportes?desde=&hasta= — ventas por asesor, con su equipo.
// Incluye a los vendedores de campo que todavía no tienen ventas.
const FECHA_OK = /^20\d{2}-\d{2}-\d{2}$/;
const nombrePlano = n => String(n || '').normalize('NFD').replace(/[\u0300-\u036f]/g, '').trim().toUpperCase().replace(/\s+/g, ' ');
router.get('/reportes', auth(['jefatura']), async (req, res) => {
  try {
    const desde = String(req.query.desde || ''), hasta = String(req.query.hasta || '');
    if (!FECHA_OK.test(desde) || !FECHA_OK.test(hasta)) return res.status(400).json({ ok: false, mensaje: 'Elige un rango de fechas' });
    await asegurarTabla();
    const [[ventas], vendedores] = await Promise.all([
      db.query(`
        SELECT vm.estado, vm.asesor_id, vm.asesor_nombre, vm.sala, u.nombre AS u_nombre, u.usuario AS u_usuario, u.sala AS u_sala
          FROM ventas_movil vm LEFT JOIN usuarios u ON u.id = vm.asesor_id
         WHERE vm.created_at >= ? AND vm.created_at < DATE_ADD(?, INTERVAL 1 DAY)`, [desde, hasta]),
      vendedoresGrupoFutura().catch(() => null),
    ]);
    const nuevo = (nombre, equipo) => ({ nombre: String(nombre || 'SIN NOMBRE').trim().toUpperCase(), equipo: String(equipo || 'SIN EQUIPO').trim().toUpperCase(), total: 0, PENDIENTE: 0, PROGRAMADO: 0, ACTIVA: 0, CAIDA: 0 });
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
    res.json({ ok: true, asesores, aviso: vendedores ? '' : 'No se pudieron cargar los equipos de campo. Por ahora solo salen los asesores con ventas.' });
  } catch (e) {
    console.error('[GET /ventas-movil/reportes]', e.message || e);
    res.status(500).json({ ok: false, mensaje: 'Error al obtener los reportes' });
  }
});

// PATCH /api/ventas-movil/:id — Seguimiento: { estado?, sec, fechaProgramada, motivo, comentario? }
router.patch('/:id', auth(['jefatura']), async (req, res) => {
  try {
    await asegurarTabla();
    const cambios = {};
    if (req.body?.estado !== undefined) {
      const r = cambioDeEstado(req.body);
      if (r.error) return res.status(400).json({ ok: false, mensaje: r.error });
      Object.assign(cambios, r.cambios);
    }
    if (req.body?.comentario !== undefined) cambios.comentario = String(req.body.comentario || '').trim().substring(0, 1000) || null;
    if (!Object.keys(cambios).length) return res.status(400).json({ ok: false, mensaje: 'Nada que actualizar' });
    cambios.actualizado_por = req.user.nombre || req.user.usuario || null;
    const [r] = await db.query('UPDATE ventas_movil SET ? WHERE id = ?', [cambios, Number(req.params.id) || 0]);
    if (!r.affectedRows) return res.status(404).json({ ok: false, mensaje: 'Venta no encontrada' });
    res.json({ ok: true });
  } catch (e) {
    console.error('[PATCH /ventas-movil]', e.message || e);
    res.status(500).json({ ok: false, mensaje: 'Error al actualizar la venta' });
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
