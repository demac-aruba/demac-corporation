'use client';

import { useCallback, useLayoutEffect, useMemo, useRef } from 'react';

// Use the top layer so an existing drawer keeps its state and focus. Never
// interpret dismissal, navigation or loss of the originating view as consent.
function decide(message: string, signal: AbortSignal, prompt: boolean): Promise<string | null> {
  if (signal.aborted || document.querySelector('dialog.erp-decision[open]')) return Promise.resolve(null);
  if (typeof HTMLDialogElement === 'undefined' || !HTMLDialogElement.prototype.showModal) {
    return Promise.resolve(prompt ? window.prompt(message) : window.confirm(message) ? 'ok' : null);
  }
  return new Promise(resolve => {
    const modal = document.createElement('dialog');
    modal.className = 'erp-decision';
    modal.setAttribute('role', 'alertdialog');
    modal.setAttribute('aria-labelledby', 'erp-decision-title');
    modal.setAttribute('aria-describedby', 'erp-decision-message');
    const spanish = /[¿¡]|^Hay cambios|^Revisa los pagos|^Motivo de |^Hay capturas/.test(message);
    const title = document.createElement('h2');
    title.id = 'erp-decision-title';
    title.textContent = spanish ? 'Confirmación' : 'Confirmation';
    const text = document.createElement('p');
    text.id = 'erp-decision-message';
    text.textContent = message;
    const form = document.createElement('form');
    const field = document.createElement('input');
    if (prompt) {
      field.setAttribute('aria-labelledby', text.id);
      field.autocomplete = 'off';
      field.autofocus = true;
      form.append(field);
    }
    const actions = document.createElement('div');
    const accept = document.createElement('button');
    accept.type = 'submit';
    accept.textContent = spanish ? 'Aceptar' : 'OK';
    const cancel = document.createElement('button');
    cancel.type = 'button';
    cancel.textContent = spanish ? 'Cancelar' : 'Cancel';
    actions.append(accept, cancel);
    form.append(actions);
    modal.append(title, text, form);
    const href = location.href;
    const dismiss = () => finish(null);
    function finish(value: string | null) {
      if (!modal.isConnected) return;
      signal.removeEventListener('abort', dismiss);
      window.removeEventListener('pagehide', dismiss);
      window.removeEventListener('popstate', dismiss);
      modal.close();
      modal.remove();
      resolve(signal.aborted || href !== location.href ? null : value);
    }
    form.onsubmit = event => {
      event.preventDefault();
      if (modal.open) finish(prompt ? field.value : 'ok');
    };
    cancel.onclick = dismiss;
    modal.oncancel = event => { event.preventDefault(); dismiss(); };
    modal.onclose = dismiss;
    modal.onkeydown = event => event.stopPropagation();
    signal.addEventListener('abort', dismiss, { once: true });
    window.addEventListener('pagehide', dismiss);
    window.addEventListener('popstate', dismiss);
    document.body.append(modal);
    try { modal.showModal(); } catch { dismiss(); }
  });
}

export function useErpDecision(scope?: string) {
  // A late response from a previous scope cannot open a dialog under a new identity.
  const identity = useMemo(() => ({ scope }), [scope]);
  const active = useRef<{ identity: typeof identity; controller: AbortController } | null>(null);
  useLayoutEffect(() => {
    const controller = new AbortController();
    active.current = { identity, controller };
    return () => controller.abort();
  }, [identity]);
  return useCallback((message: string, mode: 'confirm' | 'prompt' = 'confirm') => {
    const current = active.current;
    if (current?.identity !== identity) return Promise.resolve(null);
    return decide(message, current.controller.signal, mode === 'prompt');
  }, [identity]);
}
