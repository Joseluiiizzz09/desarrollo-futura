import { useCallback, useEffect, useRef, useState } from 'react'
import { API, ncHeaders } from '../services/api'
import { responseChanged, setVisibleInterval, clearVisibleInterval } from '../utils/polling'
import { ESTADOS_MOVIL, ESTADOS_CON_SEC, MOTIVOS_CAIDA, TRAMOS_ENTREGA, PLANES_MOVIL, TIPOS_LINEA, MODALIDADES, CEDENTES, METODOS_PAGO } from '../utils/movil'
import { UBIGEO_CLARO } from '../services/ubigeo'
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

// Editar datos del cliente y de la línea (las mismas reglas que el formulario VEXA)
const DATOS = [
  ['nombre', 'nombre', 'Nombres y apellidos'], ['tipoDoc', 'tipo_doc', 'Tipo de documento'], ['dni', 'dni', 'Número de documento'],
  ['telefono1', 'telefono1', 'Teléfono'], ['telefono2', 'telefono2', 'Teléfono de referencia'], ['email', 'email', 'Correo'],
  ['departamento', 'departamento', 'Departamento'], ['provincia', 'provincia', 'Provincia'], ['distrito', 'distrito', 'Distrito'],
  ['direccion', 'direccion', 'Dirección de entrega'], ['referencia', 'referencia', 'Referencia de domicilio'], ['coordenadas', 'coordenadas', 'Coordenadas'],
  ['tipoLinea', 'tipo_linea', 'Tipo de línea'], ['numeroPortar', 'numero_portar', 'Número a portar'], ['operadorCedente', 'operador_cedente', 'Operador cedente'],
  ['planMovil', 'plan', 'Plan'], ['modalidad', 'modalidad', 'Modalidad'], ['metodoPago', 'metodo_pago', 'Método de pago'],
  ['fechaEntrega', 'fecha_entrega', 'Fecha de entrega'], ['tramoEntrega', 'tramo_entrega', 'Tramo de entrega'], ['obs', 'observacion', 'Observación'],
]
const ETIQUETAS = {
  ...Object.fromEntries(DATOS.map(([, c, t]) => [c, t])),
  estado: 'Estado', sec: 'SEC', fecha_programada: 'Fecha programada', motivo: 'Motivo', comentario: 'Comentario',
}
const ubicacion = (x, d) => Object.keys(x || {}).concat(d && !(d in (x || {})) ? [d] : [])

function EditarDatos({ venta, onGuardar, onCerrar }) {
  const [f, setF] = useState(() => Object.fromEntries(DATOS.map(([k, c]) => [k, venta[c] == null ? '' : String(venta[c])])))
  const [error, setError] = useState('')
  const [guardando, setGuardando] = useState(false)
  const set = (k, v) => setF(p => ({ ...p, [k]: v }))
  const provincias = UBIGEO_CLARO[f.departamento] || {}
  const distritos = provincias[f.provincia] || []
  const porta = f.tipoLinea === 'PORTABILIDAD'
  const opciones = lista => lista.map(o => { const [v, t] = Array.isArray(o) ? o : [o, o]; return <option key={v} value={v}>{t}</option> })
  // Un valor guardado que ya no está en la lista se sigue mostrando
  const con = (lista, valor) => (valor && !lista.some(o => (Array.isArray(o) ? o[0] : o) === valor) ? [...lista, valor] : lista)

  async function enviar(e) {
    e.preventDefault()
    if (guardando) return
    setGuardando(true)
    const fallo = await onGuardar({ ...f, ...(porta ? {} : { numeroPortar: '', operadorCedente: '' }) })
    if (!fallo) return onCerrar()
    setError(fallo)
    setGuardando(false)
  }

  const texto = (k, label, extra = {}) => <label key={k}>{label}<input value={f[k]} onChange={e => set(k, e.target.value)} {...extra} /></label>
  const lista = (k, label, items, vacio = 'Elegir') => (
    <label key={k}>{label}<select value={f[k]} onChange={e => set(k, e.target.value)}><option value="">{vacio}</option>{opciones(con(items, f[k]))}</select></label>
  )
  return (
    <div className="modal-bg open" onClick={e => { if (e.target === e.currentTarget && !guardando) onCerrar() }}>
      <form className="modal-box movil-modal movil-modal-ancho" role="dialog" aria-modal="true" aria-label="Editar datos" noValidate onSubmit={enviar}
        onKeyDown={e => { if (e.key === 'Escape' && !guardando) onCerrar() }}>
        <div className="modal-head">
          <span className="modal-head-title">Editar datos · {venta.nombre}</span>
          <button type="button" className="modal-close" aria-label="Cerrar" disabled={guardando} onClick={onCerrar}>×</button>
        </div>
        <div className="movil-form">
          <div className="movil-sep">Cliente</div>
          {texto('nombre', 'Nombres y apellidos *', { maxLength: 150 })}
          {lista('tipoDoc', 'Tipo de documento *', ['DNI', 'CE', 'RUC', 'PASAPORTE'])}
          {texto('dni', 'Número de documento *', { maxLength: 20, inputMode: 'numeric' })}
          {texto('telefono1', 'Teléfono *', { maxLength: 20, inputMode: 'tel' })}
          {texto('telefono2', 'Teléfono de referencia', { maxLength: 20, inputMode: 'tel' })}
          {texto('email', 'Correo *', { maxLength: 150, type: 'email' })}
          <div className="movil-sep">Entrega</div>
          <label>Departamento *<select value={f.departamento} onChange={e => setF(p => ({ ...p, departamento: e.target.value, provincia: '', distrito: '' }))}><option value="">Elegir</option>{opciones(ubicacion(UBIGEO_CLARO, f.departamento))}</select></label>
          <label>Provincia *<select value={f.provincia} onChange={e => setF(p => ({ ...p, provincia: e.target.value, distrito: '' }))}><option value="">Elegir</option>{opciones(ubicacion(provincias, f.provincia))}</select></label>
          {lista('distrito', 'Distrito *', distritos)}
          {texto('direccion', 'Dirección de entrega *', { maxLength: 1000 })}
          {texto('referencia', 'Referencia de domicilio *', { maxLength: 500 })}
          {texto('coordenadas', 'Coordenadas', { maxLength: 255 })}
          <label>Fecha de entrega *<input type="date" value={f.fechaEntrega} onChange={e => set('fechaEntrega', e.target.value)} /></label>
          {lista('tramoEntrega', 'Tramo de entrega *', TRAMOS_ENTREGA)}
          <div className="movil-sep">Línea</div>
          {lista('tipoLinea', 'Tipo de línea *', TIPOS_LINEA)}
          {porta && texto('numeroPortar', 'Número a portar *', { maxLength: 9, inputMode: 'numeric' })}
          {porta && lista('operadorCedente', 'Operador cedente *', CEDENTES)}
          {lista('planMovil', 'Plan *', PLANES_MOVIL.map(p => [p, `S/ ${p}`]))}
          {lista('modalidad', 'Modalidad *', MODALIDADES)}
          {lista('metodoPago', 'Método de pago *', METODOS_PAGO)}
          <label className="ancho">Observación<textarea rows={3} maxLength={1000} value={f.obs} onChange={e => set('obs', e.target.value)} /></label>
        </div>
        {error && <div className="movil-error" role="alert">{error}</div>}
        <div className="movil-botones">
          <button type="button" onClick={onCerrar} disabled={guardando}>Cancelar</button>
          <button type="submit" className="pri" disabled={guardando}>{guardando ? 'Guardando…' : 'Guardar cambios'}</button>
        </div>
      </form>
    </div>
  )
}

// Historial de cambios de una venta (hora de Perú)
function Historial({ venta, onCerrar }) {
  const [datos, setDatos] = useState(null)
  const [error, setError] = useState('')
  useEffect(() => {
    let vivo = true
    fetch(`${API}/ventas-movil/${venta.id}/historial`, { headers: ncHeaders(), cache: 'no-store' })
      .then(r => r.json()).then(d => { if (!vivo) return; if (!d.ok) throw new Error(d.mensaje); setDatos(d) })
      .catch(() => { if (vivo) setError('No se pudo cargar el historial. Cierra y vuelve a intentar.') })
    return () => { vivo = false }
  }, [venta.id])
  const valor = (campo, v) => {
    if (v == null || v === '') return '—'
    if (['fecha_entrega', 'fecha_programada'].includes(campo)) return dia(v)
    if (campo === 'tramo_entrega') return TRAMOS_ENTREGA.find(([t]) => t === v)?.[1] || v
    if (campo === 'plan') return `S/ ${v}`
    return v
  }
  return (
    <div className="modal-bg open" onClick={e => { if (e.target === e.currentTarget) onCerrar() }} onKeyDown={e => { if (e.key === 'Escape') onCerrar() }}>
      <div className="modal-box movil-modal" role="dialog" aria-modal="true" aria-label="Historial de cambios">
        <div className="modal-head">
          <span className="modal-head-title">Historial · {venta.nombre}</span>
          <button type="button" className="modal-close" aria-label="Cerrar" autoFocus onClick={onCerrar}>×</button>
        </div>
        <p className="movil-sub">Hora de Perú. Lo más reciente arriba.</p>
        {error && <div className="movil-error" role="alert">{error}</div>}
        {!datos && !error && <p className="movil-sub">Cargando…</p>}
        {datos && (
          <ol className="movil-historial">
            {datos.data.map(h => (
              <li key={h.id}>
                <div className="movil-historial-cab"><b>{h.usuario_nombre || '—'}</b><span>{fechaHora(h.created_at)}</span></div>
                <div><span className="movil-historial-campo">{ETIQUETAS[h.campo] || h.campo}:</span> {h.valor_anterior != null && <><s>{valor(h.campo, h.valor_anterior)}</s> → </>}<b>{valor(h.campo, h.valor_nuevo)}</b></div>
              </li>
            ))}
            <li>
              <div className="movil-historial-cab"><b>{datos.registro.asesor_nombre || 'Vendedor'}</b><span>{fechaHora(datos.registro.created_at)}</span></div>
              <div>Registró la venta en VEXA</div>
            </li>
          </ol>
        )}
      </div>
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
  const [editando, setEditando] = useState(null)
  const [historial, setHistorial] = useState(null)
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
  async function guardar(id, cambios, datos = false) {
    let fallo = ''
    try {
      const r = await fetch(`${API}/ventas-movil/${id}${datos ? '/datos' : ''}`, { method: datos ? 'PUT' : 'PATCH', headers: ncHeaders(), body: JSON.stringify(cambios) })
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
    ...(esSeguimiento ? ['Estado', 'SEC', 'Fecha programada', 'Comentario', 'Back'] : ['Modalidad', 'Operador cedente', 'Método de pago', 'Distrito', 'Estado', 'Back']), 'Acciones']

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
                    <td title={v.actualizado_por || ''}>{v.actualizado_por || '—'}</td>
                  </> : <>
                    <td>{v.modalidad}</td>
                    <td>{v.operador_cedente || '—'}</td>
                    <td>{v.metodo_pago}</td>
                    <td>{v.distrito}</td>
                    <td><span className={`movil-estado ${COLOR[v.estado] || ''}`}>{v.estado}</span></td>
                    <td title={v.actualizado_por || ''}>{v.actualizado_por || '—'}</td>
                  </>}
                  <td style={{ maxWidth: 'none', whiteSpace: 'nowrap' }}>
                    <button type="button" className="movil-ver" onClick={() => setDetalle(v)}>Ver</button>
                    <button type="button" className="movil-ver" onClick={() => setEditando(v)}>Editar</button>
                    <button type="button" className="movil-ver" onClick={() => setHistorial(v)}>Historial</button>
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

      {editando && <EditarDatos venta={editando} onCerrar={() => setEditando(null)} onGuardar={d => guardar(editando.id, d, true)} />}
      {historial && <Historial venta={historial} onCerrar={() => setHistorial(null)} />}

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
                  ['Vendedor', detalle.asesor_nombre], ['Sala', detalle.sala], ['Back que la gestionó', detalle.actualizado_por],
                ].map(([k, v]) => <div key={k}><dt>{k}</dt><dd>{v || '—'}</dd></div>)}
              </dl>
            </div>
          </div>
        </div>
      )}
    </>
  )
}
