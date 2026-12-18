'use client';

import styles from './scheduling-overview-v2.module.css';
import { useEffect, useRef } from 'react';
import type { OfficeMoveOvertimeProposal, OfficeMoveSource } from '../../lib/office-booking-authority';

export type PendingDragMove = {
  appointmentId: string;
  assignmentId: string;
  customer: string;
  scope: 'primary' | 'support';
  fromVanId: string;
  fromStart: string;
  fromEnd: string;
  targetVanId: string;
  targetStart: string;
  targetEnd: string;
  customerNotificationRecommended: boolean;
  overtime?: OfficeMoveOvertimeProposal;
  temporaryHold?: boolean;
  swap?: { customer: string; second: OfficeMoveSource; date: string; checkCrews: boolean; sectors: [string, string] };
};

function formatTime(value: string) {
  const [hourText, minute] = value.split(':');
  const hour = Number(hourText);
  return `${hour % 12 || 12}:${minute} ${hour >= 12 ? 'PM' : 'AM'}`;
}

function vanLabel(value: string) {
  return value.replace('VAN-', 'Van ');
}

function MoveRoute({ move, reverse = false }: { move: PendingDragMove; reverse?: boolean }) {
  const from = { van: move.fromVanId, start: move.fromStart, end: move.fromEnd };
  const to = { van: move.targetVanId, start: move.targetStart, end: move.targetEnd };
  const spanish = move.swap || move.temporaryHold;
  const schedule = (location: typeof from, label: string) => <div>
    <span style={{ display: 'block', color: 'var(--muted)', fontSize: 10, fontWeight: 800 }}>{label}</span>
    <strong style={{ display: 'block', marginTop: 4, fontSize: 13 }}>{vanLabel(location.van)}</strong>
    <small style={{ display: 'block', marginTop: 3, color: 'var(--muted)', fontSize: 12 }}>{formatTime(location.start)}–{formatTime(location.end)}</small>
  </div>;
  return <div style={{ display: 'grid', gridTemplateColumns: '1fr auto 1fr', alignItems: 'center', gap: 10, padding: 14, border: '1px solid var(--border)', borderRadius: 10, background: 'var(--surface-2)' }}>
    {schedule(reverse ? to : from, spanish ? 'ACTUAL' : 'FROM')}
    <strong aria-hidden="true" style={{ color: 'var(--brand)', fontSize: 18 }}>→</strong>
    {schedule(reverse ? from : to, spanish ? 'NUEVO' : 'TO')}
  </div>;
}

function SwapSummary({ move }: { move: PendingDragMove }) {
  if (!move.swap) return null;
  const { sectors } = move.swap;
  const entries = [
    { name: move.customer, hold: move.temporaryHold },
    { name: move.swap.customer, hold: move.swap.second.status === 'temporary_hold' },
  ];
  return <div style={{ display: 'grid', gap: 16 }}>
    {entries.map(({ name, hold }, index) => <div key={index}>
      <div style={{ display: 'flex', alignItems: 'center', flexWrap: 'wrap', gap: 6, justifyContent: 'space-between', marginBottom: 6 }}>
        <strong style={{ fontSize: 14, overflowWrap: 'anywhere' }}>{name}</strong>
        <span style={{ color: hold ? 'var(--warning)' : 'var(--success)', fontWeight: 750, fontSize: 12 }}>{hold ? 'Reserva temporal' : 'Confirmada'}</span>
      </div>
      {sectors[index] && sectors[index] !== 'Unknown' && <div style={{ fontSize: 12, marginBottom: 6, color: 'var(--muted)' }}>{sectors[index]}</div>}
      <MoveRoute move={move} reverse={index === 1} />
    </div>)}
    <div style={{ fontSize: 12, lineHeight: 1.5 }}>
      Ambas citas conservarán su estado y sus datos.
      {sectors[0] !== sectors[1] && ' Revisa el tiempo de traslado entre sectores antes de confirmar.'}
      {entries.some(entry => entry.hold) && ' Las reservas temporales seguirán pendientes de confirmación.'}
      {move.fromStart !== move.targetStart && ' Después de guardar podrás elegir a quién avisar por WhatsApp.'}
      {move.swap.checkCrews && ' Verifica la agenda con ambos equipos después del intercambio.'}
    </div>
  </div>;
}

export function DragMoveConfirmation({
  move,
  onCancel,
  onConfirm,
  busy = false,
  live = false,
}: {
  move: PendingDragMove;
  onCancel: () => void;
  onConfirm: () => void;
  busy?: boolean;
  live?: boolean;
}) {
  const dialogRef = useRef<HTMLElement>(null);
  useEffect(() => {
    const previous = document.activeElement as HTMLElement | null;
    dialogRef.current?.querySelector<HTMLButtonElement>('button')?.focus();
    return () => previous?.focus();
  }, []);
  // Confirmation is a decision surface, not a network progress blocker. Once the
  // operator confirms, the board's existing non-modal move notice owns progress.
  if (busy) return null;

  const supportOnly = move.scope === 'support';
  const swap = move.swap;
  const title = swap ? '¿Intercambiar estas citas?' : move.temporaryHold ? '¿Mover esta reserva temporal?'
    : move.overtime?.kind === 'weekly_rest_overtime' ? 'Mover a horario libre con overtime'
    : move.overtime ? 'Traslado con posible overtime' : supportOnly ? 'Confirm support reassignment?' : 'Confirm appointment move?';
  const subtitle = swap ? `El horario elegido ya está ocupado. Cada cita dura ${swap.second.durationMinutes} min y usa ${swap.second.slots} ${swap.second.slots === 1 ? 'cupo' : 'cupos'}.`
    : move.temporaryHold ? `${move.customer} · La reserva seguirá pendiente.${move.fromStart !== move.targetStart ? ' Después de guardar podrás avisar del horario provisional por WhatsApp.' : ''}`
    : `${move.customer} · ${supportOnly ? 'Only the support assignment will move.' : 'The linked appointment schedule will move.'}`;
  return <div
    role="presentation"
    onMouseDown={(event) => { if (event.target === event.currentTarget) onCancel(); }}
    style={{ position: 'fixed', inset: 0, zIndex: 140, display: 'grid', placeItems: 'center', padding: 20, background: 'rgba(8, 20, 38, .42)', backdropFilter: 'blur(2px)' }}
  >
    <aside ref={dialogRef} data-swap-confirmation={swap ? 'true' : undefined} data-hold-move={move.temporaryHold || undefined}
      data-overtime-confirmation={move.overtime ? 'true' : undefined} role="dialog" aria-modal="true" aria-labelledby="drag-confirm-title" onKeyDown={(event) => {
      if (event.key === 'Escape') { event.stopPropagation(); onCancel(); }
      if (event.key === 'Tab') {
        const buttons = Array.from(dialogRef.current?.querySelectorAll<HTMLButtonElement>('button') || []);
        if (event.shiftKey && document.activeElement === buttons[0]) { event.preventDefault(); buttons.at(-1)?.focus(); }
        else if (!event.shiftKey && document.activeElement === buttons.at(-1)) { event.preventDefault(); buttons[0]?.focus(); }
      }
    }} style={{ width: 'min(500px, calc(100vw - 32px))', maxHeight: 'calc(100dvh - 40px)', overflow: 'auto', border: '1px solid var(--border)', borderRadius: 14, background: 'var(--surface)', boxShadow: '0 24px 70px rgba(10, 24, 44, .28)' }}>
      <header style={{ padding: '18px 20px 14px', borderBottom: '1px solid var(--border)' }}>
        <span style={{ display: 'block', marginBottom: 5, color: 'var(--brand)', fontSize: 10, fontWeight: 900, letterSpacing: '.08em', textTransform: 'uppercase' }}>
          {swap ? new Date(`${swap.date}T12:00:00Z`).toLocaleDateString('es', { dateStyle: 'full', timeZone: 'America/Aruba' }) : move.temporaryHold ? 'Reserva temporal' : 'Booking Intelligence · final validation'}
        </span>
        <h2 id="drag-confirm-title" style={{ margin: 0, fontSize: 18 }}>{title}</h2>
        <p style={{ margin: '6px 0 0', color: 'var(--muted)', fontSize: 12, lineHeight: 1.5 }}>{subtitle}</p>
      </header>

      <div style={{ padding: 20 }}>
        {move.overtime ? <div style={{ marginBottom: 16, padding: 14, borderRadius: 10, border: '1px solid var(--warning)', background: 'color-mix(in srgb,var(--warning) 9%,var(--surface))' }}>
          <p style={{ margin: '0 0 12px', fontSize: 13, lineHeight: 1.6 }}>{move.overtime.kind === 'weekly_rest_overtime'
            ? `${move.overtime.vanName} tiene libre en este horario. Al mover esta cita, el equipo trabajará overtime durante su descanso. Se conservarán los ${move.overtime.requiredSlots} cupos del trabajo. ¿Estás consciente y de acuerdo en continuar?`
            : `Esta cita requiere ${move.overtime.requiredSlots} cupos y la van dispone de ${move.overtime.ordinarySlots} cupos ordinarios. El trabajo podría extenderse fuera de su jornada y requerir overtime. ¿Estás consciente y deseas continuar?`}</p>
          <dl style={{ margin: 0, display: 'grid', gridTemplateColumns: '1fr 1fr', gap: 8, fontSize: 12 }}>
            <dt>Van de destino</dt><dd style={{ margin: 0 }}>{move.overtime.vanName}</dd>
            <dt>Inicio</dt><dd style={{ margin: 0 }}>{formatTime(move.overtime.start)}</dd>
            <dt>Cupos requeridos / ordinarios</dt><dd style={{ margin: 0 }}>{move.overtime.requiredSlots} / {move.overtime.ordinarySlots}</dd>
            <dt>Finalización estimada</dt><dd style={{ margin: 0 }}>{formatTime(move.overtime.estimatedEnd)}</dd>
          </dl>
        </div> : null}
        {swap ? <SwapSummary move={move} /> : <MoveRoute move={move} />}
        {!swap && !move.temporaryHold && <>
        {supportOnly ? <div style={{ marginTop: 12, padding: 10, borderRadius: 8, background: 'var(--brand-soft)', color: 'var(--text)', fontSize: 10, lineHeight: 1.45 }}>The primary van and the customer-facing appointment remain unchanged.</div> : null}
        {move.customerNotificationRecommended ? <div style={{ marginTop: 12, padding: 10, border: '1px solid color-mix(in srgb,var(--warning) 35%,var(--border))', borderRadius: 8, background: 'color-mix(in srgb,var(--warning) 9%,var(--surface))', color: 'var(--text)', fontSize: 12, lineHeight: 1.45 }}><strong style={{ color: 'var(--warning)' }}>Cambia la hora de la cita.</strong> {live ? 'Después de guardar podrás elegir a quién avisar por WhatsApp.' : 'Revisa el nuevo horario con el cliente.'}</div> : null}
        <p style={{ margin: '12px 0 0', color: 'var(--muted)', fontSize: 9, lineHeight: 1.5 }}>Nothing is saved until you confirm. Choosing No leaves the appointment exactly where it was.</p>
        </>}
      </div>

      <footer style={{ display: 'flex', flexWrap: 'wrap', justifyContent: 'flex-end', gap: 8, padding: '12px 20px 16px', borderTop: '1px solid var(--border)' }}>
        <button type="button" className={styles.secondary} onClick={onCancel}>{swap || move.temporaryHold ? 'Cancelar' : move.overtime ? 'No, cancelar' : 'No, keep original'}</button>
        <button type="button" className={styles.primary} onClick={onConfirm}>{swap ? 'Confirmar intercambio' : move.temporaryHold ? 'Mover reserva' : move.overtime ? 'Sí, estoy consciente; mover' : 'Yes, confirm move'}</button>
      </footer>
    </aside>
  </div>;
}
