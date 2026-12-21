'use client';

import { useId, useLayoutEffect, useMemo, useRef, useState } from 'react';
import { createPortal } from 'react-dom';
import styles from './document-search.module.css';

type SearchProps<T> = {
  label: string;
  placeholder: string;
  items: readonly T[];
  selected: T | undefined;
  keyOf: (item: T) => string;
  titleOf: (item: T) => string;
  detailOf?: (item: T) => string;
  searchText?: (item: T) => string;
  priceOf?: (item: T) => string;
  onSelect: (item: T | undefined) => void;
  onEditingChange?: (editing: boolean) => void;
  loading?: boolean;
  disabled?: boolean;
  inline?: boolean;
  autoFocus?: boolean;
  error?: boolean | string;
};

const limit = 16;
const fold = (text: string) => text.normalize('NFD').replace(/\p{M}/gu, '').toLowerCase();

// Anchor the popup to the field even when it lives inside a scrolling invoice grid.
function position(field: HTMLElement, menu: HTMLElement, inline: boolean) {
  const box = field.getBoundingClientRect();
  const view = window.visualViewport;
  const top = (view?.offsetTop ?? 0) + 8;
  const left = (view?.offsetLeft ?? 0) + 8;
  const bottom = top + (view?.height ?? window.innerHeight) - 16;
  const right = left + (view?.width ?? document.documentElement.clientWidth) - 16;
  const width = Math.min(right - left, Math.max(box.width, inline ? 438 : 360));
  const below = bottom - box.bottom - 5;
  const above = box.top - top - 5;
  const up = below < 195 && above > below;
  Object.assign(menu.style, {
    width: width + 'px',
    left: Math.max(left, Math.min(box.left, right - width)) + 'px',
    top: (up ? box.top - 5 : box.bottom + 5) + 'px',
    maxHeight: Math.max(0, Math.min(316, up ? above : below)) + 'px',
    transform: up ? 'translateY(-100%)' : '',
    visibility: box.bottom < top || box.top > bottom || box.right < left || box.left > right ? 'hidden' : '',
  });
}

export function DocumentSearch<T>({
  label, placeholder, items, selected, keyOf, titleOf, detailOf, searchText, priceOf, onSelect,
  loading, disabled, inline = false, autoFocus, error, onEditingChange,
}: SearchProps<T>) {
  const listId = useId();
  const field = useRef<HTMLInputElement>(null);
  const menu = useRef<HTMLDivElement>(null);
  const [open, setOpen] = useState(false);
  const [query, setQuery] = useState('');
  const [highlight, setHighlight] = useState<string | null>(null);
  const expanded = open && !disabled;
  const hasSelection = selected !== undefined;
  const matches = useMemo(() => {
    const results: T[] = [];
    if (!expanded) return results;
    const search = fold(query.trim());
    const words = search.split(/\s+/);
    const digits = /^[+()\d. -]+$/.test(search) && search.replace(/\D/g, '');
    for (const item of items) {
      if (search) {
        const text = fold(titleOf(item) + ' ' + (searchText?.(item) ?? detailOf?.(item) ?? ''));
        if (!words.every(word => text.includes(word)) && !(digits && text.replace(/\D/g, '').includes(digits))) continue;
      }
      results.push(item);
      if (results.length > limit) break;
    }
    return results;
  }, [expanded, items, titleOf, searchText, detailOf, query]);
  const options = matches.slice(0, limit);
  const active = options.findIndex(item => keyOf(item) === highlight);
  const optionId = (index: number) => listId + '-' + index;

  useLayoutEffect(() => {
    if (!expanded || !field.current || !menu.current) return;
    const input = field.current;
    const popup = menu.current;
    const align = (event?: Event) => {
      if (event?.target !== popup) position(input, popup, inline);
    };
    const observer = new ResizeObserver(() => align());
    observer.observe(input);
    const viewport = window.visualViewport;
    align();
    window.addEventListener('scroll', align, true);
    window.addEventListener('resize', align);
    viewport?.addEventListener('resize', align);
    viewport?.addEventListener('scroll', align);
    return () => {
      observer.disconnect();
      window.removeEventListener('scroll', align, true);
      window.removeEventListener('resize', align);
      viewport?.removeEventListener('resize', align);
      viewport?.removeEventListener('scroll', align);
    };
  }, [expanded, inline]);

  function close() {
    setOpen(false);
    setHighlight(null);
  }

  function choose(item: T) {
    if (disabled || field.current?.matches(':disabled')) return;
    setQuery('');
    onSelect(item);
    onEditingChange?.(false);
    close();
  }

  // Only a selection supplies a CRM or catalog identity. Editing invalidates it
  // immediately, while a directory load never resets the operator's draft text.
  const status = loading && !options.length ? 'Loading…' : error && !options.length
    ? (typeof error === 'string' ? error : 'Search unavailable.')
    : !options.length ? 'No matches found.' : matches.length > limit ? 'Type more to narrow the results.' : '';

  return <div className={styles.field} data-inline={inline} data-filled={hasSelection}>
    {(!inline || !hasSelection) && <svg className={styles.search} viewBox="0 0 24 24" aria-hidden="true">
      <circle cx="10.5" cy="10.5" r="7.5" /><path d="m16 16 5 5" />
    </svg>}
    <input ref={field} className={styles.control} role="combobox" aria-label={label}
      aria-autocomplete="list" aria-expanded={expanded} aria-controls={expanded ? listId : undefined}
      aria-activedescendant={expanded && active >= 0 ? optionId(active) : undefined}
      aria-invalid={!!error} autoComplete="off" spellCheck={false} autoFocus={autoFocus}
      placeholder={placeholder} disabled={disabled} value={hasSelection ? titleOf(selected) : query}
      onFocus={event => { if (hasSelection) event.currentTarget.select(); else if (query) setOpen(true); }}
      onClick={() => setOpen(true)} onBlur={close}
      onChange={event => {
        const next = event.currentTarget.value;
        if (hasSelection) onSelect(undefined);
        setQuery(next);
        onEditingChange?.(!!next.trim());
        setOpen(true);
        setHighlight(null);
        if (menu.current) menu.current.scrollTop = 0;
      }}
      onKeyDown={event => {
        if (event.nativeEvent.isComposing) return;
        if (event.key === 'Escape' && expanded) {
          event.preventDefault();
          event.stopPropagation();
          close();
        } else if (event.key === 'ArrowDown' || event.key === 'ArrowUp') {
          event.preventDefault();
          setOpen(true);
          if (!options.length) return;
          const n = options.length;
          const index = event.key === 'ArrowDown' ? (active + 1) % n : active <= 0 ? n - 1 : active - 1;
          setHighlight(keyOf(options[index]));
          document.getElementById(optionId(index))?.scrollIntoView({ block: 'nearest' });
        } else if (event.key === 'Enter') {
          event.preventDefault();
          if (active >= 0) choose(options[active]);
          else if (query.trim() && options.length === 1 && !loading) choose(options[0]);
          else setOpen(true);
        }
      }} />
    {!inline && <svg className={styles.chevron} viewBox="0 0 24 24" aria-hidden="true"><path d="m6 9 6 6 6-6" /></svg>}
    {expanded && createPortal(
      <div className={styles.menu} ref={menu} onMouseDown={event => event.preventDefault()}>
        <div id={listId} role="listbox" aria-label={label + ' suggestions'} aria-busy={!!loading}>
          {options.map((item, index) => {
            const key = keyOf(item);
            const detail = detailOf?.(item);
            const price = priceOf?.(item);
            return <div key={key} id={optionId(index)} role="option" aria-selected={active === index}
              className={styles.option} onMouseMove={() => setHighlight(key)} onClick={() => choose(item)}>
              <svg viewBox="0 0 24 24" aria-hidden="true">
                {inline ? <path d="M21 6.5a6 6 0 0 1-7.6 7.6l-7 7a2.4 2.4 0 0 1-3.5-3.5l7-7A6 6 0 0 1 17.5 3L14 6.5 17.5 10Z" />
                  : <><circle cx="12" cy="8" r="4"/><path d="M4 21a8 7 0 0 1 16 0"/></>}
              </svg>
              <span>{titleOf(item)}{detail && <small>{detail}</small>}</span>
              {price && <strong>{price}</strong>}
            </div>;
          })}
        </div>
        {status && <div className={styles.status} role="status">{status}</div>}
      </div>, document.body)}
  </div>;
}
