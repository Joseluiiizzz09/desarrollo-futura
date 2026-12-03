// Tipo de oferta de las ventas CLARO (obligatorio). "Edificios Aliados" solo
// corresponde a vivienda vertical. La misma lista está en el frontend
// (futura-frontend/src/utils/ofertas.js).
const OFERTA_DEFECTO = 'Oferta Regular';
const OFERTA_VERTICAL = 'Edificios Aliados';
const OFERTAS = [
  OFERTA_VERTICAL,
  'Oferta Focalizada | 1 Sol',
  'Oferta Focalizada | Básico',
  'Oferta Focalizada | HFC Puro',
  OFERTA_DEFECTO,
];

// Vacío es válido: al registrar se guarda la oferta por defecto
function errorOferta(oferta, predio) {
  if (!oferta) return null;
  if (!OFERTAS.includes(oferta)) return 'Tipo de oferta inválido';
  if (oferta === OFERTA_VERTICAL && String(predio || '').toUpperCase() !== 'VERTICAL')
    return 'Edificios Aliados es solo para vivienda vertical (edificio)';
  return null;
}

module.exports = { OFERTA_DEFECTO, errorOferta };
