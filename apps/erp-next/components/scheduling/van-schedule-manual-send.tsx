'use client';

import { useErpDecision } from '../use-erp-decision';
import { MessageCircle, Send } from 'lucide-react';
import { retryVanScheduleDelivery } from '../../lib/office-booking-authority';

import { useEffect, useMemo, useState } from 'react';
import { useAuth } from '../auth/auth-provider';
import { currentArubaDateKey } from '../../lib/scheduling-capacity';
import {
  getVanScheduleGroupSettings,
  sendVanSchedulesNow,
  type VanScheduleGroupSetting,
} from '../../lib/van-schedule-settings';

function requestId() {
  return `van-schedule-manual-${Date.now()}-${Math.random().toString(36).slice(2, 10)}`;
}

export function VanScheduleManualSend() {
  const { principal } = useAuth();
  const canManage = principal.active && principal.capabilities.has('scheduling.manage');
  const [groups, setGroups] = useState<VanScheduleGroupSetting[]>([]);
  const [dateKey, setDateKey] = useState(() => currentArubaDateKey());
  const [vanId, setVanId] = useState('');
  const ask = useErpDecision(`${principal.userId}:${canManage}:${dateKey}:${vanId}`);
  const [busy, setBusy] = useState(false);
  const [message, setMessage] = useState('');
  const [error, setError] = useState('');

  const enabledGroups = useMemo(
    () => groups.filter((group) => group.enabled && group.configured),
    [groups],
  );

  useEffect(() => {
    if (!canManage) return;
    void getVanScheduleGroupSettings()
      .then((result) => setGroups(result.groups))
      .catch(() => {
        // Sending remains available; the authority validates the current canonical Van configuration.
      });
  }, [canManage]);

  if (!canManage) return null;

  const send = async () => {
    const targetLabel = vanId ? vanId.replace('VAN-', 'Van ') : 'all vans';
    if (!await ask(`Send the ${dateKey} work schedule now to ${targetLabel}? Each Work Order will be sent as a separate WhatsApp group message.`)) return;

    setBusy(true);
    setMessage('');
    setError('');
    try {
      const result = await sendVanSchedulesNow({
        dateKey,
        ...(vanId ? { vanId } : {}),
        requestId: requestId(),
      });
      const failed = result.results.filter((item) => !item.queued);
      setMessage(
        `${result.messageCount} message${result.messageCount === 1 ? '' : 's'} processed for ${result.workOrderCount} Work Order${result.workOrderCount === 1 ? '' : 's'}${failed.length ? ` · ${failed.length} failed` : ' · queued successfully'}.`,
      );
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : 'Van schedules could not be sent.');
    } finally {
      setBusy(false);
    }
  };

  const retryFailed = async () => {
    if (!await ask('¿Reintentar únicamente los mensajes y archivos pendientes del schedule seleccionado? Los mensajes ya confirmados no se repiten.')) return;
    setBusy(true); setMessage(''); setError('');
    try { const result = await retryVanScheduleDelivery({ dateKey, ...(vanId ? { vanId } : {}) }); setMessage(`${result.resumed} envíos pendientes reactivados.`); }
    catch (cause) { setError(cause instanceof Error ? cause.message : 'No se pudo reintentar el envío.'); }
    finally { setBusy(false); }
  };

  return (
    <section data-schedule-messages>
      <div>
        <strong><MessageCircle size={17} aria-hidden /> WhatsApp Schedule</strong>
        {enabledGroups.length ? <span>{enabledGroups.length} groups ready</span> : null}
        <input aria-label="Schedule date" type="date" value={dateKey} onChange={(event) => setDateKey(event.target.value)} disabled={busy} />
        <select aria-label="Target van" value={vanId} onChange={(event) => setVanId(event.target.value)} disabled={busy}>
          <option value="">All vans</option>
          {[1, 2, 3, 4].map((number) => <option key={number} value={`VAN-${number}`}>Van {number}</option>)}
        </select>
        <button type="button" onClick={() => void retryFailed()} disabled={busy}>Retry pending messages</button>
        <button type="button" onClick={() => void send()} disabled={busy} data-send-schedule>
          <Send size={14} aria-hidden />
          {busy ? 'Sending…' : 'Send Now'}
        </button>
      </div>
      {message ? <div style={{ padding: '3px 0', color: 'var(--success, #157347)', fontSize: 9, fontWeight: 700, textAlign: 'right' }}>{message}</div> : null}
      {error ? <div style={{ padding: '3px 0', color: 'var(--danger)', fontSize: 9, fontWeight: 700, textAlign: 'right' }}>{error}</div> : null}
    </section>
  );
}
