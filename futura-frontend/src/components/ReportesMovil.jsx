import { useCallback, useEffect, useRef, useState } from 'react'
import { API, ncHeaders } from '../services/api'
import { responseChanged, setVisibleInterval, clearVisibleInterval } from '../utils/polling'
import RangoFechasPicker from './RangoFechasPicker'
import '../styles/movil.css'

// Reportes CLARO MÓVIL en Jefatura: jefe → (clic) supervisores → (clic)
// asesores, según la fecha en que se cargó la venta.
const SIN_JEFE = 'SIN JEFE ASIGNADO'
const ESTADOS = [['PENDIENTE', 'Pendientes'], ['PROGRAMADO', 'Programadas'], ['ACTIVA', 'Activas'], ['CAIDA', 'Caídas']]
const hoyLima = () => new Date(Date.now() - 5 * 3600000).toISOString().slice(0, 10)
const lunes = hoy => {
  const d = new Date(`${hoy}T00:00:00Z`)
  d.setUTCDate(d.getUTCDate() - (d.getUTCDay() + 6) % 7)
  return d.toISOString().slice(0, 10)
}
const PERIODOS = { Hoy: h => h, Semana: lunes, Mes: h => `${h.slice(0, 8)}01` }
const efectividad = x => (x.total ? `${Math.round(x.ACTIVA / x.total * 100)}%` : '—')
const ordenar = filas => filas.sort((a, b) => b.total - a.total || b.ACTIVA - a.ACTIVA || a.nombre.localeCompare(b.nombre))
const sumar = (filas, base) => filas.reduce((s, x) => {
  for (const c of ['total', 'PENDIENTE', 'PROGRAMADO', 'ACTIVA', 'CAIDA']) s[c] += x[c]
  return s
}, { ...base, total: 0, PENDIENTE: 0, PROGRAMADO: 0, ACTIVA: 0, CAIDA: 0 })

function Celdas({ fila, max }) {
  return <>
    <td><div className="movil-barra"><span>{fila.total}</span><div>{fila.total > 0 && <i style={{ width: `${fila.total / max * 100}%` }} />}</div></div></td>
    {ESTADOS.map(([e]) => <td key={e} className={`num${fila[e] ? '' : ' cero'}`}>{fila[e]}</td>)}
    <td className="num" style={{ fontWeight: 700 }}>{efectividad(fila)}</td>
  </>
}
// Agrupa asesores en filas { clave, nombre, hijos, asesores, conVentas, ...totales }
function agrupar(asesores, claveDe, nombreDe) {
  const m = new Map()
  for (const a of asesores) {
    const k = claveDe(a)
    if (!m.has(k)) m.set(k, [])
    m.get(k).push(a)
  }
  return ordenar([...m].map(([clave, hijos]) => sumar(hijos, {
    clave, hijos, nombre: nombreDe(hijos[0]), asesores: hijos.length, conVentas: hijos.filter(a => a.total).length,
  })))
}

export default function ReportesMovil() {
  const [periodo, setPeriodo] = useState('Mes')
  const [rango, setRango] = useState({ desde: '', hasta: '' })
  const [datos, setDatos] = useState(null)
  const [error, setError] = useState('')
  const [busqueda, setBusqueda] = useState('')
  const [abiertos, setAbiertos] = useState(() => new Set())
  const firma = useRef('')
  const pedido = useRef(0)

  const cargar = useCallback(async () => {
    const hoy = hoyLima()
    const desde = periodo ? PERIODOS[periodo](hoy) : rango.desde
    const hasta = periodo ? hoy : rango.hasta || rango.desde
    const n = ++pedido.current
    try {
      const r = await fetch(`${API}/ventas-movil/reportes?desde=${desde}&hasta=${hasta}`, { headers: ncHeaders(), cache: 'no-store' })
      const d = await r.json()
      if (n !== pedido.current) return
      if (!r.ok || !d.ok) throw new Error(d.mensaje)
      setError('')
      if (responseChanged(firma, d)) setDatos(d)
    } catch {
      if (n === pedido.current) setError('No se pudieron cargar los reportes. Se volverá a intentar en unos segundos.')
    }
  }, [periodo, rango])
  useEffect(() => {
    cargar()
    const t = setVisibleInterval(cargar, 60000)
    return () => clearVisibleInterval(t)
  }, [cargar])

  const asesores = datos?.asesores || []
  const total = sumar(asesores, {})
  const b = busqueda.trim().toLowerCase()
  const buscados = asesores.filter(a => !b || `${a.nombre} ${a.supervisor} ${a.equipo} ${a.jefe}`.toLowerCase().includes(b))
  const jefes = agrupar(buscados, a => a.jefe, a => a.jefe || SIN_JEFE).sort((x, y) => !x.clave - !y.clave)
  const max = Math.max(1, ...jefes.map(x => x.total))
  // Al buscar se muestra todo desplegado
  const abierto = clave => Boolean(b) || abiertos.has(clave)
  const alternar = clave => setAbiertos(prev => {
    const s = new Set(prev)
    if (!s.delete(clave)) s.add(clave)
    return s
  })
  const fila = (clave, nivel, rol, x) => (
    <tr key={clave} className={`nivel-${nivel}`} onClick={x.hijos && (() => alternar(clave))}>
      <td>
        {x.hijos ? (
          <button type="button" className="movil-nodo" aria-expanded={abierto(clave)}>
            <span className="vhc-flecha">{abierto(clave) ? '▾' : '▸'}</span>{rol && <span className="vhc-rol">{rol}</span>}{x.nombre}
          </button>
        ) : x.nombre}
      </td>
      <td className="num">{x.hijos ? `${x.conVentas} de ${x.asesores}` : ''}</td>
      <Celdas fila={x} max={max} />
    </tr>
  )
  const filas = []
  for (const j of jefes) {
    const kj = `j:${j.clave}`
    filas.push(fila(kj, 0, j.clave && 'JEFE', j))
    if (!abierto(kj)) continue
    for (const s of agrupar(j.hijos, a => a.equipo, a => a.supervisor || a.equipo)) {
      const ks = `${kj}|${s.clave}`
      filas.push(fila(ks, 1, s.hijos[0].supervisor && 'SUPERVISOR', s))
      if (abierto(ks)) ordenar(s.hijos).forEach((a, i) => filas.push(fila(`${ks}|${a.nombre}|${i}`, 2, '', a)))
    }
  }

  return (
    <>
      <div className="sec-header">
        <div>
          <h2>Reportes · Móvil</h2>
          <p>Presiona un jefe para ver sus supervisores, y un supervisor para ver sus asesores</p>
        </div>
      </div>
      <div className="movil-filtros">
        {Object.keys(PERIODOS).map(p => (
          <button type="button" key={p} className={periodo === p ? 'activo' : ''} aria-pressed={periodo === p}
            onClick={() => { setPeriodo(p); setRango({ desde: '', hasta: '' }) }}>{p}</button>
        ))}
        <RangoFechasPicker className={periodo ? 'rango' : 'rango activo'} placeholder="Elegir fechas" desde={rango.desde} hasta={rango.hasta}
          onChange={r => { setRango(r); setPeriodo(r.desde ? '' : 'Mes') }} />
      </div>
      {(error || datos?.aviso) && <div className="movil-error" role="alert">{error || datos.aviso}</div>}
      <div className="flujo-kpi-grid movil-kpis">
        {[['Ventas', total.total, 'k-magenta'], ['Pendientes', total.PENDIENTE, 'k-yellow'], ['Programadas', total.PROGRAMADO, 'k-blue'],
          ['Activas', total.ACTIVA, 'k-green'], ['Caídas', total.CAIDA, 'k-red'], ['Efectividad', efectividad(total), 'k-green'],
          ['Asesores con ventas', `${asesores.filter(a => a.total).length} de ${asesores.length}`, 'k-purple'],
        ].map(([t, n, c]) => <div key={t} className={`kpi-card ${c}`}><div className="kpi-num">{datos ? n : '—'}</div><div className="kpi-label">{t}</div></div>)}
      </div>

      <div className="tabla-wrap movil-reporte">
        <div className="tabla-header">
          <div className="tabla-header-left"><span className="tabla-title">Ventas por jefe</span></div>
          <input className="tabla-search" value={busqueda} onChange={e => setBusqueda(e.target.value)} placeholder="Buscar jefe, supervisor o asesor..." aria-label="Buscar jefe, supervisor o asesor" />
        </div>
        <div style={{ overflowX: 'auto' }}>
          <table className="tabla">
            <thead><tr><th>Nombre</th><th className="num">Asesores con ventas</th><th>Ventas</th>{ESTADOS.map(([e, t]) => <th key={e} className="num">{t}</th>)}<th className="num">Efectividad</th></tr></thead>
            <tbody>{filas.length ? filas : <tr><td className="tabla-empty" colSpan={8}>{datos || error ? 'Sin resultados.' : 'Cargando…'}</td></tr>}</tbody>
          </table>
        </div>
      </div>
    </>
  )
}
