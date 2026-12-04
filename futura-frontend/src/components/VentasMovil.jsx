import { useCallback, useEffect, useRef, useState } from 'react'
import { API, ncHeaders } from '../services/api'
import { responseChanged, setVisibleInterval, clearVisibleInterval } from '../utils/polling'
import { ESTADOS_MOVIL, ESTADOS_CON_SEC, MOTIVOS_CAIDA, TRAMOS_ENTREGA } from '../utils/movil'
import '../styles/movil.css'

// Ventas CLARO MÓVIL en Jefatura y Seguimiento. vista: 'ventas' (todos los datos) o
// 'seguimiento' (cambiar estado y comentario).
const COLOR = { PENDIENTE: 'k-yellow', PROGRAMADO: 'k-blue', ACTIVA: 'k-green', CAIDA: 'k-red' }
const ETIQUETA = { PENDIENTE: 'Pendientes', PROGRAMADO: 'Programadas', ACTIVA: 'Activas', CAIDA: 'Caídas' }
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

const dia = f => (f ? String(f).slice(0, 10).split('-').reverse().join('/') : '')

// Fecha y tramo que eligió el vendedor
const entrega = v => [dia(v.fecha_entrega), TRAMOS_ENTREGA.find(([t]) => t === v.tramo_entrega)?.[1] || v.tramo_entrega].filter(Boolean).join(' · ') || '—'

// Cambiar estado: Programado y Activa piden SEC y fecha; Caída, el motivo
function CambiarEstado({ venta, onGuardar, onCerrar }) {
  const [estado, setEstado] = useState(venta.estado)
  const [sec, setSec] = useState(venta.sec || '')
  const [fecha, setFecha] = useState(venta.fecha_programada || venta.fecha_entrega || '')
  const [motivo, setMotivo] = useState(venta.motivo || '')
  const [comentario, setComentario] = useState(venta.comentario || '')
  const [error, setError] = useState('')
  const [guardando, setGuardando] = useState(false)
  const pideSec = ESTADOS_CON_SEC.includes(estado)

  async function enviar(e) {
    e.preventDefault()
    if (guardando) return
    if (pideSec && !/^1\d{8}$/.test(sec)) return setError('La SEC debe tener 9 dígitos y empezar con 1.')
    if (pideSec && !fecha) return setError('Elige la fecha programada.')
    if (estado === 'CAIDA' && !motivo) return setError('Elige el motivo de la caída.')
    setGuardando(true)
    const fallo = await onGuardar({ estado, comentario: comentario.trim(), ...(pideSec && { sec, fechaProgramada: fecha }), ...(estado === 'CAIDA' && { motivo }) })
    if (!fallo) return onCerrar()
    setError(fallo)
    setGuardando(false)
  }

  return (
    <div className="modal-bg open" onClick={e => { if (e.target === e.currentTarget && !guardando) onCerrar() }}>
      <form className="modal-box movil-modal" role="dialog" aria-modal="true" aria-label="Cambiar estado" noValidate onSubmit={enviar}
        onKeyDown={e => { if (e.key === 'Escape' && !guardando) onCerrar() }}>
        <div className="modal-head"><span className="modal-head-title">Cambiar estado</span></div>
        <p className="movil-sub">Cliente: <b>{venta.nombre}</b> · Actual: <b>{venta.estado}</b></p>
        <div className="movil-form">
          <label>Nuevo estado *
            <select autoFocus value={estado} onChange={e => { setEstado(e.target.value); setError('') }}>
              {ESTADOS_MOVIL.map(x => <option key={x} value={x}>{x}</option>)}
            </select>
          </label>
          {pideSec && <>
            <label>SEC *
              <input value={sec} inputMode="numeric" maxLength={9} placeholder="9 dígitos, empieza con 1" onChange={e => setSec(e.target.value.replace(/\D/g, ''))} />
            </label>
            <label>Fecha programada *
              <input type="date" value={fecha} onChange={e => setFecha(e.target.value)} />
            </label>
          </>}
          {estado === 'CAIDA' && (
            <label>Motivo *
              <select value={motivo} onChange={e => setMotivo(e.target.value)}>
                <option value="">-- Seleccionar motivo --</option>
                {MOTIVOS_CAIDA.map(x => <option key={x} value={x}>{x}</option>)}
              </select>
            </label>
          )}
          <label className="ancho">Observación / comentario
            <textarea rows={3} maxLength={1000} value={comentario} placeholder="Escribe una observación sobre esta venta..." onChange={e => setComentario(e.target.value)} />
          </label>
        </div>
        {error && <div className="movil-error" role="alert">{error}</div>}
        <div className="movil-botones">
          <button type="button" onClick={onCerrar} disabled={guardando}>Cancelar</button>
          <button type="submit" className="pri" disabled={guardando}>{guardando ? 'Guardando…' : 'Guardar'}</button>
        </div>
      </form>
    </div>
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
  const [cambiando, setCambiando] = useState(null)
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

  // Devuelve el mensaje de error, o '' si se guardó
  async function guardar(id, cambios) {
    let fallo = ''
    try {
      const r = await fetch(`${API}/ventas-movil/${id}`, { method: 'PATCH', headers: ncHeaders(), body: JSON.stringify(cambios) })
      const d = await r.json().catch(() => ({}))
      if (!r.ok || !d.ok) throw new Error(d.mensaje || 'Intenta de nuevo.')
    } catch (e) {
      fallo = 'No se pudo guardar. ' + (e.message === 'Failed to fetch' ? 'Revisa tu conexión.' : e.message)
    }
    firma.current = ''
    cargar()
    return fallo
  }

  async function eliminar(v) {
    if (!window.confirm(`¿Eliminar la venta de ${v.nombre}?

Se podrá restablecer desde Eliminaciones generales.`)) return
    try {
      const r = await fetch(`${API}/ventas-movil/${v.id}`, { method: 'DELETE', headers: ncHeaders() })
      const d = await r.json().catch(() => ({}))
      if (!r.ok || !d.ok) throw new Error(d.mensaje || 'Intenta de nuevo.')
    } catch (e) {
      window.alert('No se pudo eliminar. ' + (e.message === 'Failed to fetch' ? 'Revisa tu conexión.' : e.message))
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
  const columnas = ['Fecha', 'Cliente', 'Documento', 'Teléfono', 'Vendedor', 'Tipo de línea', 'Número a portar', 'Plan', 'Entrega',
    ...(esSeguimiento ? ['Estado', 'SEC', 'Fecha programada', 'Comentario'] : ['Modalidad', 'Operador cedente', 'Método de pago', 'Distrito', 'Estado']), 'Acciones']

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
          <table className="tabla movil-tabla">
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
                  <td>{entrega(v)}</td>
                  {esSeguimiento ? <>
                    <td>
                      <button type="button" className={`movil-cambiar ${COLOR[v.estado] || ''}`} title="Cambiar estado" onClick={() => setCambiando(v)}>{v.estado}</button>
                      {v.motivo && <div className="movil-motivo">{v.motivo}</div>}
                    </td>
                    <td>{v.sec || '—'}</td>
                    <td>{dia(v.fecha_programada) || '—'}</td>
                    <td style={{ maxWidth: 'none' }}><Comentario venta={v} onGuardar={async comentario => { const fallo = await guardar(v.id, { comentario }); if (fallo) window.alert(fallo) }} /></td>
                  </> : <>
                    <td>{v.modalidad}</td>
                    <td>{v.operador_cedente || '—'}</td>
                    <td>{v.metodo_pago}</td>
                    <td>{v.distrito}</td>
                    <td><span className={`movil-estado ${COLOR[v.estado] || ''}`}>{v.estado}</span></td>
                  </>}
                  <td style={{ maxWidth: 'none', whiteSpace: 'nowrap' }}>
                    <button type="button" className="movil-ver" onClick={() => setDetalle(v)}>Ver</button>
                    {!esSeguimiento && <button type="button" className="movil-ver borrar" onClick={() => eliminar(v)}>Eliminar</button>}
                  </td>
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

      {cambiando && <CambiarEstado venta={cambiando} onCerrar={() => setCambiando(null)} onGuardar={c => guardar(cambiando.id, c)} />}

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
                  ['Modalidad', detalle.modalidad], ['Método de pago', detalle.metodo_pago], ['Entrega', entrega(detalle)],
                  ['Estado', [detalle.estado, detalle.motivo].filter(Boolean).join(' · ')], ['SEC', detalle.sec],
                  ['Fecha programada', dia(detalle.fecha_programada)], ['Observación', detalle.observacion], ['Comentario', detalle.comentario],
                  ['Vendedor', detalle.asesor_nombre], ['Sala', detalle.sala], ['Actualizado por', detalle.actualizado_por],
                ].map(([k, v]) => <div key={k}><dt>{k}</dt><dd>{v || '—'}</dd></div>)}
              </dl>
            </div>
          </div>
        </div>
      )}
    </>
  )
}
