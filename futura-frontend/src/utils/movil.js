// Ventas CLARO MÓVIL. Las mismas listas están en utils/ventasMovil.js (API).
export const PLANES_MOVIL = ['49.90', '56.90', '60.90', '69.90', '79.90', '95.90', '109.90', '159.90', '189.90', '289.90']
export const TIPOS_LINEA = [['PORTABILIDAD', 'Portabilidad'], ['ALTA NUEVA', 'Alta nueva']]
export const MODALIDADES = [['PREPAGO', 'Prepago'], ['POSTPAGO', 'Postpago']]
export const CEDENTES = [['MOVISTAR', 'Movistar'], ['ENTEL', 'Entel'], ['BITEL', 'Bitel'], ['OTRO', 'Otro']]
export const METODOS_PAGO = [['BILLETERA DIGITAL', 'Billetera digital (Yape, Plin, etc.)'], ['TARJETA', 'Tarjeta']]
export const TRAMOS_ENTREGA = [['AM1', 'AM1 (9 - 11 AM)'], ['AM2', 'AM2 (11 - 1 PM)'], ['PM1', 'PM1 (2 - 4 PM)'], ['PM2', 'PM2 (4 - 6 PM)']]
export const hoyLima = () => new Date(Date.now() - 5 * 3600000).toISOString().slice(0, 10)
export const ESTADOS_MOVIL = ['PENDIENTE', 'PROGRAMADO', 'ACTIVA', 'CAIDA']
export const ESTADOS_CON_SEC = ['PROGRAMADO', 'ACTIVA']
export const MOTIVOS_CAIDA = ['NO CONTESTA', 'NO PASA HUELLA DACTILAR', 'NO TIENE DNI FISICO', 'NO TIENE 1 SOL PARA EL PAGO DEL CHIP', 'RECIBO VENCIDO']
