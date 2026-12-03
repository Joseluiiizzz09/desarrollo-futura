// Tipo de oferta de las ventas CLARO (obligatorio). "Edificios Aliados" solo
// corresponde a vivienda vertical. La misma lista está en utils/ofertas.js (API).
export const OFERTA_DEFECTO = 'Oferta Regular'
const OFERTA_VERTICAL = 'Edificios Aliados'
const OFERTAS = [
  OFERTA_VERTICAL,
  'Oferta Focalizada | 1 Sol',
  'Oferta Focalizada | Básico',
  'Oferta Focalizada | HFC Puro',
  OFERTA_DEFECTO,
]

export const ofertasPara = predio => predio === 'VERTICAL' ? OFERTAS : OFERTAS.filter(o => o !== OFERTA_VERTICAL)

// Al cambiar la vivienda: si la oferta ya no corresponde, vuelve a la regular
export const ofertaValida = (oferta, predio) => ofertasPara(predio).includes(oferta) ? oferta : OFERTA_DEFECTO
