import { useCallback, useEffect, useRef, useState } from 'react'
import { API, ncHeaders } from '../services/api'
import { responseChanged, setVisibleInterval, clearVisibleInterval } from '../utils/polling'
import RangoFechasPicker from './RangoFechasPicker'

// Reportes CLARO MÓVIL en Jefatura: ventas por equipo y por asesor de campo,
// según la fecha en que se cargó la venta.
const POR_PAGINA = 50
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
const CABECERA = <><th>Ventas</th>{ESTADOS.map(([e, t]) => <th key={e} className="num">{t}</th>)}<th className="num">Efectividad</th></>

export default function ReportesMovil() {
  const [periodo, setPeriodo] = useState('Mes')
  const [rango, setRango] = useState({ desde: '', hasta: '' })
  const [datos, setDatos] = useState(null)
  const [error, setError] = useState('')
  const [equipo, setEquipo] = useState('')
  const [busqueda, setBusqueda] = useState('')
  const [pagina, setPagina] = useState(1)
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
  const nombresEquipos = [...new Set(asesores.map(a => a.equipo))].sort()
  // Un equipo elegido que ya no viene en los datos no deja la tabla vacía
  const elegido = nombresEquipos.includes(equipo) ? equipo : ''
  const equipos = ordenar(nombresEquipos.map(nombre => {
    const suyos = asesores.filter(a => a.equipo === nombre)
    return sumar(suyos, { nombre, asesores: suyos.length, conVentas: suyos.filter(a => a.total).length })
  }))
  const delEquipo = asesores.filter(a => !elegido || a.equipo === elegido)
  const total = sumar(delEquipo, {})
  const conVentas = delEquipo.filter(a => a.total).length
  const b = busqueda.trim().toLowerCase()
  const filas = ordenar(delEquipo.filter(a => !b || `${a.nombre} ${a.equipo}`.toLowerCase().includes(b)))
  const paginas = Math.max(1, Math.ceil(filas.length / POR_PAGINA))
  const pag = Math.min(pagina, paginas)
  const visibles = filas.slice((pag - 1) * POR_PAGINA, pag * POR_PAGINA)
  const maxEquipo = Math.max(1, ...equipos.map(x => x.total))
  const maxAsesor = Math.max(1, ...delEquipo.map(x => x.total))
  const vacio = datos || error ? 'Sin resultados.' : 'Cargando…'
  const elegirEquipo = x => { setEquipo(x); setPagina(1) }

  return (
    <>
      <div className="sec-header">
        <div>
          <h2>Reportes · Móvil</h2>
          <p>Ventas por equipo y por asesor de campo, según la fecha en que se cargaron</p>
        </div>
      </div>
      <div className="movil-filtros">
        {Object.keys(PERIODOS).map(p => (
          <button type="button" key={p} className={periodo === p ? 'activo' : ''} aria-pressed={periodo === p}
            onClick={() => { setPeriodo(p); setRango({ desde: '', hasta: '' }) }}>{p}</button>
        ))}
        <RangoFechasPicker className={periodo ? 'rango' : 'rango activo'} placeholder="Elegir fechas" desde={rango.desde} hasta={rango.hasta}
          onChange={r => { setRango(r); setPeriodo(r.desde ? '' : 'Mes') }} />
        <select value={elegido} aria-label="Equipo" onChange={e => elegirEquipo(e.target.value)}>
          <option value="">Todos los equipos</option>
          {nombresEquipos.map(x => <option key={x} value={x}>{x}</option>)}
        </select>
      </div>
      {(error || datos?.aviso) && <div className="movil-error" role="alert">{error || datos.aviso}</div>}
      <div className="flujo-kpi-grid movil-kpis">
        {[['Ventas', total.total, 'k-magenta'], ['Pendientes', total.PENDIENTE, 'k-yellow'], ['Programadas', total.PROGRAMADO, 'k-blue'],
          ['Activas', total.ACTIVA, 'k-green'], ['Caídas', total.CAIDA, 'k-red'], ['Efectividad', efectividad(total), 'k-green'],
          ['Asesores con ventas', `${conVentas} de ${delEquipo.length}`, 'k-purple'],
        ].map(([t, n, c]) => <div key={t} className={`kpi-card ${c}`}><div className="kpi-num">{datos ? n : '—'}</div><div className="kpi-label">{t}</div></div>)}
      </div>

      <div className="tabla-wrap movil-reporte">
        <div className="tabla-header"><div className="tabla-header-left"><span className="tabla-title">Equipos</span><span className="tabla-count">{equipos.length}</span></div></div>
        <div style={{ overflowX: 'auto' }}>
          <table className="tabla">
            <thead><tr><th>#</th><th>Equipo</th><th className="num">Asesores con ventas</th>{CABECERA}</tr></thead>
            <tbody>
              {!equipos.length ? <tr><td className="tabla-empty" colSpan={9}>{vacio}</td></tr> : equipos.map((x, i) => (
                <tr key={x.nombre}>
                  <td>{i + 1}</td>
                  <td><button type="button" className="movil-equipo" aria-pressed={elegido === x.nombre} title="Ver sus asesores" onClick={() => elegirEquipo(elegido === x.nombre ? '' : x.nombre)}>{x.nombre}</button></td>
                  <td className="num">{x.conVentas} de {x.asesores}</td>
                  <Celdas fila={x} max={maxEquipo} />
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      </div>

      <div className="tabla-wrap movil-reporte">
        <div className="tabla-header">
          <div className="tabla-header-left"><span className="tabla-title">Asesores{elegido && ` · ${elegido}`}</span><span className="tabla-count">{filas.length}</span></div>
          <input className="tabla-search" value={busqueda} onChange={e => { setBusqueda(e.target.value); setPagina(1) }} placeholder="Buscar asesor..." aria-label="Buscar asesor" />
        </div>
        <div style={{ overflowX: 'auto' }}>
          <table className="tabla">
            <thead><tr><th>#</th><th>Asesor</th><th>Equipo</th>{CABECERA}</tr></thead>
            <tbody>
              {!visibles.length ? <tr><td className="tabla-empty" colSpan={9}>{vacio}</td></tr> : visibles.map((x, i) => (
                <tr key={`${x.nombre}|${x.equipo}|${i}`}>
                  <td>{(pag - 1) * POR_PAGINA + i + 1}</td>
                  <td style={{ fontWeight: 700 }}>{x.nombre}</td>
                  <td>{x.equipo}</td>
                  <Celdas fila={x} max={maxAsesor} />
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
    </>
  )
}
