'use client';

import { Suspense, useEffect } from 'react';
import { useRouter, useSearchParams } from 'next/navigation';

type Props = { onCreate: (kind: string) => void };

// Consume once, including when Next reuses the current page. Editors still enforce their
// own permissions and recovery locks. No save, issuance or other command is triggered here.
function Intent({ onCreate }: Props) {
  const kind = useSearchParams()?.get('create');
  return kind ? <Consume kind={kind} onCreate={onCreate} /> : null;
}

function Consume({ kind, onCreate }: Props & { kind: string }) {
  const router = useRouter();
  useEffect(() => {
    const params = new URLSearchParams(window.location.search);
    if (params.get('create') !== kind) return;
    params.delete('create');
    const query = params.toString();
    window.history.replaceState(null, '', window.location.pathname + (query ? '?' + query : '') + window.location.hash);
    // The static App Router can cache the shortcut as this page's canonical URL.
    // Refresh its route cache after removing the intent so later register links
    // cannot replay it. This keeps the mounted editor and its client state.
    router.refresh();
    if (!params.has('id') && !params.has('appointmentId')) onCreate(kind);
  }, [kind, onCreate, router]);
  return null;
}

export function CreateShortcut(props: Props) {
  return <Suspense fallback={null}><Intent {...props} /></Suspense>;
}
