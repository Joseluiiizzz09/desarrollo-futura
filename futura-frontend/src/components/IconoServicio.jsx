// Símbolos de los servicios de Claro: casa con wifi (Fija) y celular con señal (Móvil)
export default function IconoServicio({ tipo, size = 64 }) {
  const comun = {
    viewBox: '0 0 48 48', fill: 'none', stroke: 'currentColor', strokeWidth: 3, strokeLinecap: 'round', strokeLinejoin: 'round',
    style: { width: size, height: size, minWidth: size, display: 'block' }, 'aria-hidden': true,
  }
  return tipo === 'MOVIL' ? (
    <svg {...comun}>
      <rect x="8" y="4" width="22" height="40" rx="5" />
      <path d="M16 37.5h6" />
      <path d="M35.5 19a7 7 0 0 1 0 10" />
      <path d="M40 14.5a13.5 13.5 0 0 1 0 19" />
    </svg>
  ) : (
    <svg {...comun}>
      <path d="M4 22L24 5l20 17" />
      <path d="M9 18.5V43h30V18.5" />
      <path d="M15.5 26a12.5 12.5 0 0 1 17 0" />
      <path d="M19.5 31a7 7 0 0 1 9 0" />
      <circle cx="24" cy="36" r="1.6" fill="currentColor" stroke="none" />
    </svg>
  )
}
