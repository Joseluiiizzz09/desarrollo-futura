import { useCallback, useEffect, useRef, useState } from 'react'
import { API, ncHeaders } from '../services/api'
import { responseChanged, setVisibleInterval, clearVisibleInterval } from '../utils/polling'
import { ESTADOS_MOVIL } from '../utils/movil'

// Ventas CLARO MÓVIL en Jefatura. vista: 'ventas' (todos los datos) o
// 'seguimiento' (cambiar estado y comentario).
const COLOR = { PENDIENTE: 'k-yellow', 'EN PROCESO': 'k-blue', ACTIVADO: 'k-green', RECHAZADO: 'k-red', CANCELADO: 'k-purple' }
const ETIQUETA = { PENDIENTE: 'Pendientes', 'EN PROCESO': 'En proceso', ACTIVADO: 'Activadas', RECHAZADO: 'Rechazadas', CANCELADO: 'Canceladas' }
const POR_PAGINA = 50
const fechaHora = f => {
  const m = /^(\d{4})-(\d{2})-(\d{2})[ T](\d{2}:\d{2})/.exec(f || '')
  return m ? `${m[3]}/${m[2]}/${m[1]} ${m[4]}` : '—'
}

function Comentario({ venta, onGuardar }) {
  const [texto, setTexto] = useState(venta.comentario || '')
  useEffect(() => { setTexto(venta.comentario || '') }, [venta.comentario])
  return (
    <input className="movil-comentario" value={texto} maxLength={1000} placeholder="Escribir comentario" title={texto} aria-label="Comentario"
      onChange={e => setTexto(e.target.value)}
      onKeyDown={e => { if (e.key === 'Enter') e.currentTarget.blur() }}
      onBlur={() => { if (texto.trim() !== (venta.comentario || '')) onGuardar(texto.trim()) }} />
  )
}

export default function VentasMovil({ vista }) {
  const esSeguimiento = vista === 'seguimiento'
  const [ventas, setVentas] = useState(null)
  const [error, setError] = useState('')
  const [estado, setEstado] = useState('')
  const [busqueda, setBusqueda] = useState('')
  const [pagina, setPagina] = useState(1)
  const [detalle, setDetalle] = useState(null)
  const firma = useRef('')

  const cargar = useCallback(async () => {
    try {
      const r = await fetch(`${API}/ventas-movil`, { headers: ncHeaders(), cache: 'no-store' })
      const d = await r.json()
      if (!r.ok || !d.ok) throw new Error(d.mensaje)
      setError('')
      if (responseChanged(firma, d.data)) setVentas(d.data)
    } catch {
      setError('No se pudieron cargar las ventas móviles. Se volverá a intentar en unos segundos.')
    }
  }, [])
  useEffect(() => {
    cargar()
    const t = setVisibleInterval(cargar, 30000)
    return () => clearVisibleInterval(t)
  }, [cargar])

  async function guardar(id, cambios) {
    try {
      const r = await fetch(`${API}/ventas-movil/${id}`, { method: 'PATCH', headers: ncHeaders(), body: JSON.stringify(cambios) })
      const d = await r.json().catch(() => ({}))
      if (!r.ok || !d.ok) throw new Error(d.mensaje || 'Intenta de nuevo.')
    } catch (e) {
      window.alert('No se pudo guardar. ' + (e.message === 'Failed to fetch' ? 'Revisa tu conexión.' : e.message))
    }
    firma.current = ''
    cargar()
  }

  const todas = ventas || []
  const b = busqueda.trim().toLowerCase()
  const filtradas = todas.filter(v => (!estado || v.estado === estado)
    && (!b || [v.nombre, v.dni, v.telefono1, v.numero_portar, v.asesor_nombre, v.sala, v.distrito].join(' ').toLowerCase().includes(b)))
  const paginas = Math.max(1, Math.ceil(filtradas.length / POR_PAGINA))
  const pag = Math.min(pagina, paginas)
  const visibles = filtradas.slice((pag - 1) * POR_PAGINA, pag * POR_PAGINA)
  const columnas = ['Fecha', 'Cliente', 'Documento', 'Teléfono', 'Vendedor', 'Tipo de línea', 'Número a portar', 'Plan',
    ...(esSeguimiento ? ['Estado', 'Comentario', 'Actualizado por'] : ['Modalidad', 'Operador cedente', 'Método de pago', 'Distrito', 'Estado']), 'Detalle']

  return (
    <>
      <div className="sec-header">
        <div>
          <h2>{esSeguimiento ? 'Seguimiento' : 'Ventas generales'} · Móvil</h2>
          <p>{esSeguimiento ? 'Cambia el estado y deja un comentario en cada venta' : 'Ventas Claro Móvil registradas en VEXA'}</p>
        </div>
      </div>
      {error && <div className="movil-error" role="alert">{error}</div>}
      <div className="flujo-kpi-grid">
        {['', ...ESTADOS_MOVIL].map(e => (
          <button type="button" key={e || 'todas'} className={`kpi-card flujo-kpi ${e ? COLOR[e] : 'k-magenta'} ${estado === e ? 'active' : ''}`}
            onClick={() => { setEstado(e); setPagina(1) }}>
            <div className="kpi-num">{e ? todas.filter(v => v.estado === e).length : todas.length}</div>
            <div className="kpi-label">{e ? ETIQUETA[e] : 'Todas'}</div>
          </button>
        ))}
      </div>
      <div className="tabla-wrap">
        <div className="tabla-header">
          <div className="tabla-header-left"><span className="tabla-title">Ventas móviles</span><span className="tabla-count">{filtradas.length}</span></div>
          <input className="tabla-search" value={busqueda} onChange={e => { setBusqueda(e.target.value); setPagina(1) }} placeholder="Buscar cliente, documento..." aria-label="Buscar" />
        </div>
        <div style={{ overflowX: 'auto' }}>
          <table className="tabla">
            <thead><tr>{columnas.map(c => <th key={c}>{c}</th>)}</tr></thead>
            <tbody>
              {!visibles.length ? (
                <tr><td className="tabla-empty" colSpan={columnas.length}>{ventas === null && !error ? 'Cargando…' : todas.length ? 'Ninguna venta coincide con el filtro.' : 'Todavía no hay ventas móviles.'}</td></tr>
              ) : visibles.map(v => (
                <tr key={v.id}>
                  <td>{fechaHora(v.created_at)}</td>
                  <td style={{ fontWeight: 700 }} title={v.nombre}>{v.nombre}</td>
                  <td>{v.tipo_doc} {v.dni}</td>
                  <td>{v.telefono1}</td>
                  <td title={v.asesor_nombre || ''}>{v.asesor_nombre || '—'}</td>
                  <td>{v.tipo_linea}</td>
                  <td>{v.numero_portar || '—'}</td>
                  <td>S/ {v.plan}</td>
                  {esSeguimiento ? <>
                    <td>
                      <select className={`movil-estado ${COLOR[v.estado] || ''}`} value={v.estado} aria-label="Estado" onChange={e => guardar(v.id, { estado: e.target.value })}>
                        {ESTADOS_MOVIL.map(e => <option key={e} value={e}>{e}</option>)}
                      </select>
                    </td>
                    <td style={{ maxWidth: 'none' }}><Comentario venta={v} onGuardar={comentario => guardar(v.id, { comentario })} /></td>
                    <td>{v.actualizado_por || '—'}</td>
                  </> : <>
                    <td>{v.modalidad}</td>
                    <td>{v.operador_cedente || '—'}</td>
                    <td>{v.metodo_pago}</td>
                    <td>{v.distrito}</td>
                    <td><span className={`movil-estado ${COLOR[v.estado] || ''}`}>{v.estado}</span></td>
                  </>}
                  <td><button type="button" className="movil-ver" onClick={() => setDetalle(v)}>Ver</button></td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
        {paginas > 1 && (
          <div className="movil-paginas">
            <button type="button" className="movil-ver" disabled={pag <= 1} onClick={() => setPagina(pag - 1)}>Anterior</button>
            <span>Página {pag} de {paginas}</span>
            <button type="button" className="movil-ver" disabled={pag >= paginas} onClick={() => setPagina(pag + 1)}>Siguiente</button>
          </div>
        )}
      </div>

      {detalle && (
        <div className="modal-bg open" onClick={e => { if (e.target === e.currentTarget) setDetalle(null) }}>
          <div className="modal-box movil-modal" role="dialog" aria-modal="true" aria-label="Venta móvil">
            <div className="modal-head">
              <span className="modal-head-title">Venta móvil · {detalle.nombre}</span>
              <button type="button" className="modal-close" aria-label="Cerrar" onClick={() => setDetalle(null)}>×</button>
            </div>
            <div className="modal-body">
              <dl className="movil-detalle">
                {[['Documento', `${detalle.tipo_doc} ${detalle.dni}`], ['Teléfono', detalle.telefono1],
                  ['Teléfono de referencia', detalle.telefono2], ['Correo', detalle.email],
                  ['Ubicación', [detalle.departamento, detalle.provincia, detalle.distrito].join(' / ')], ['Dirección de entrega', detalle.direccion],
                  ['Referencia de domicilio', detalle.referencia], ['Coordenadas', detalle.coordenadas],
                  ['Tipo de línea', detalle.tipo_linea], ['Número a portar', detalle.numero_portar],
                  ['Operador cedente', detalle.operador_cedente], ['Plan', `S/ ${detalle.plan}`],
                  ['Modalidad', detalle.modalidad], ['Método de pago', detalle.metodo_pago],
                  ['Observación', detalle.observacion], ['Comentario', detalle.comentario],
                  ['Vendedor', detalle.asesor_nombre], ['Sala', detalle.sala],
                ].map(([k, v]) => <div key={k}><dt>{k}</dt><dd>{v || '—'}</dd></div>)}
              </dl>
            </div>
          </div>
        </div>
      )}
    </>
  )
}
