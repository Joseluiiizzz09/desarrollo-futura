/* ================================================
   ROUTES/VENTAS-MOVIL.JS
   Ventas CLARO MÓVIL para Jefatura (selector Fija / Móvil). Se registran desde
   el formulario VEXA (routes/publico.js).
   ================================================ */
const express = require('express');
const router  = express.Router();
const db      = require('../database');
const auth    = require('../middleware/auth');
const { ESTADOS, asegurarTabla } = require('../utils/ventasMovil');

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

// PATCH /api/ventas-movil/:id — Seguimiento: { estado?, comentario? }
router.patch('/:id', auth(['jefatura']), async (req, res) => {
  try {
    await asegurarTabla();
    const cambios = {};
    if (req.body?.estado !== undefined) {
      const estado = String(req.body.estado).trim().toUpperCase();
      if (!ESTADOS.includes(estado)) return res.status(400).json({ ok: false, mensaje: 'Estado inválido' });
      cambios.estado = estado;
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

module.exports = router;
