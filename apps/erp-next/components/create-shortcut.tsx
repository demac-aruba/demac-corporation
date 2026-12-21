'use client';

import { Suspense, useEffect } from 'react';
import { useSearchParams } from 'next/navigation';

type Props = { onCreate: (kind: string) => void };

// Consume once, including when Next reuses the current page. Editors still enforce their
// own permissions and recovery locks. No save, issuance or other command is triggered here.
function Intent({ onCreate }: Props) {
  const kind = useSearchParams()?.get('create');
  useEffect(() => {
    if (!kind) return;
    const params = new URLSearchParams(window.location.search);
    if (params.get('create') !== kind) return;
    params.delete('create');
    const query = params.toString();
    window.history.replaceState(null, '', window.location.pathname + (query ? '?' + query : '') + window.location.hash);
    if (!params.has('id') && !params.has('appointmentId')) onCreate(kind);
  }, [kind, onCreate]);
  return null;
}

export function CreateShortcut(props: Props) {
  return <Suspense fallback={null}><Intent {...props} /></Suspense>;
}
