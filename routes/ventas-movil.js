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
