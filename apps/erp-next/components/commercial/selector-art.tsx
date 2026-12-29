import { CircleSlash } from 'lucide-react';
import type { Location, Support } from './guided-items';

const floors = { ground: 0, first: 0, second: 1, third: 2, roof: 3, flat_roof: 3 };

// The highlighted storey matches the adjacent floor label even before selection.
export function FloorArt({ floor, selected }: { floor: Location; selected: boolean }) {
  const level = floors[floor];
  const frame = selected ? 'var(--cm-accent)' : '#7587a7';
  const highlight = selected ? '#05a591' : '#2381fa';
  const rooftop = level === 3;
  const top = rooftop ? 5 : 35 - 11 * level;
  return (
    <svg aria-hidden="true" viewBox="0 0 56 49" width="58">
      <path d="M7 44H49" stroke="#a6bad5" strokeWidth="2.5" strokeLinecap="round" />
      <path d="M13 44V9H41V44" fill="#f5faff" stroke={frame} strokeWidth="1.6" />
      <path d="M41 44L47 41V9L41 7Z" fill="#abc4e2" />
      <path d="M11 9H43V5H11Z" fill={frame} />
      {Array.from({ length: 9 }, (_, i) => (
        <rect key={i} x={16 + (i % 3) * 8} y={36 - Math.floor(i / 3) * 11}
          width="5.6" height="6" rx=".9" fill="#c5d6ed" />
      ))}
      {rooftop && <path d="M17 3V1H28V3" fill="none" stroke={frame} strokeWidth="2" />}
      <rect x="11" y={top} width="32" height={rooftop ? 5 : 8} fill={highlight} />
      <path d={`M8 ${top + (rooftop ? 2.5 : 4)}H2`} stroke={highlight} strokeWidth="3" strokeLinecap="round" />
    </svg>
  );
}

function Bracket({ heavy }: { heavy: boolean }) {
  return <>
    <path d="M9 2 L13 3V23L9 22Z" fill={heavy ? '#6748c4' : '#3e6097'} />
    <path d="M7 3L9 2V22L7 23Z" fill={heavy ? '#ac94fc' : '#9fbde0'} />
    <path d="M7 23L0 27L4 29L13 24V21L9 20Z" fill={heavy ? '#9062ff' : '#8aaeda'} />
    <path d="M0 27V24L8 20L11 21Z" fill={heavy ? '#d5bcff' : '#c6dcf6'} />
    <path d="M0 27L4 29L13 24V21L4 26L0 24" fill={heavy ? '#5a36ac' : '#375d93'} />
    <path d="M11 6v2m0 5v2" stroke="white" strokeWidth="1.3" strokeLinecap="round" />
    {heavy && <path d="M10 9L3 26" stroke="#7045c8" strokeWidth="2.6" />}
  </>;
}

function Base({ rubber }: { rubber: boolean }) {
  return <>
    <path d="M1 14L10 3 19 6 11 19Z" fill={rubber ? '#35455f' : '#a2c2e6'} />
    <path d="M1 14V19L11 24V19Z" fill={rubber ? '#192b45' : '#7da9d9'} />
    <path d="M11 19V24L19 11V6Z" fill={rubber ? '#4e637c' : '#467bca'} />
    <path d="M4 13L10 5L16 7.5L10 16Z" fill={rubber ? '#607994' : '#eefaff'} />
    <path d="M7 13L12 6" stroke={rubber ? '#f3c372' : '#8db7e1'} strokeWidth="1.6" />
  </>;
}

export function MountArt({ support }: { support: Support }) {
  if (support === 'none') return <CircleSlash size={22} aria-hidden="true" />;
  const wall = support === 'standard' || support === 'heavy';
  const mount = wall ? <Bracket heavy={support === 'heavy'} /> : <Base rubber={support === 'rubber'} />;
  return (
    <svg aria-hidden="true" width="43" height="32" viewBox="0 0 48 34">
      <g transform={wall ? 'translate(7 0)' : 'translate(3 2)'}>{mount}</g>
      <g transform={wall ? 'translate(26 3)' : 'translate(24 6)'}>{mount}</g>
    </svg>
  );
}
