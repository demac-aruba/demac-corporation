// An opaque sandbox cannot write to the document of a popup. Let the existing
// renderers build their customer copy in a detached document, then present it
// in this frame. Never send HTML to the ERP window or leave the sandbox.
const label = 'PRUEBA · SIN VALOR COMERCIAL';
let closePreview;

const printStyle = `
  body[data-practice-preview] > :not(#practice-preview) { display: none !important }
  body[data-practice-preview]::before, body[data-practice-preview]::after { display: none !important }
  #practice-preview { display: block !important; background: #edf2f7; min-height: 100vh }
  @page {
    size: letter; margin: 18mm 15mm;
    @top-right {
      content: "${label}   ·   " counter(page) " / " counter(pages);
      font: 700 9pt Arial,sans-serif; color: #913710
    }
  }
  @page :first { @top-right { content: counter(page) " / " counter(pages) } }
  @media print {
    html:has(body[data-practice-preview]), body[data-practice-preview], #practice-preview {
      background: white !important; overflow: visible !important; color-scheme: light;
      width: auto !important; height: auto !important; min-height: 0; margin: 0; padding: 0
    }
  }
`;

const previewStyle = `
  nav { position: sticky; z-index: 1; top: 0; display: flex; gap: 10px; align-items: center;
    justify-content: center; padding: 12px; background: #102b46 }
  button { padding: 10px 14px; border-radius: 7px; border: 1px solid #90a6ba; color: white;
    background: transparent; cursor: pointer; font: 600 14px/1.35 system-ui,sans-serif }
  button:last-child { background: #adf3e5; color: #083858; border-color: transparent }
  button:focus-visible { outline: 3px solid #ffd786; outline-offset: 2px }
  article { color: #102b46; font: 11pt/1.45 Arial,sans-serif; max-width: 185mm; margin: 22px auto;
    padding: clamp(15px,4vw,40px); background: white; overflow: auto; overflow-wrap: anywhere }
  aside { color: #913710; font: 700 10pt/1.45 Arial,sans-serif; letter-spacing: .05em;
    border-bottom: 1px solid currentColor; padding-bottom: 6px; margin-bottom: 16px }
  table { font-variant-numeric: tabular-nums }
  @media print {
    nav { display: none }
    article { padding: 0; margin: 0; overflow: visible; max-width: none }
    table { font-size: 9pt }
    table strong { font-size: inherit }
  }
`;

function node(tag, text) {
  const element = document.createElement(tag);
  if (text) element.textContent = text;
  return element;
}

export function openPrint() {
  const copy = document.implementation.createHTMLDocument('');
  const route = window.location.hash;
  let closed = false;
  let restore;

  function close() {
    closed = true;
    restore?.();
    restore = undefined;
    if (closePreview === close) closePreview = undefined;
  }

  function print() {
    if (closed || restore || route !== window.location.hash) return;
    closePreview?.();
    const previous = { title: document.title, focus: document.activeElement, y: window.scrollY };
    const host = node('div');
    host.id = 'practice-preview';
    host.setAttribute('role', 'dialog');
    host.setAttribute('aria-modal', 'true');
    host.setAttribute('aria-label', 'Vista de impresión de prueba');
    const shadow = host.attachShadow({ mode: 'open' });
    const controls = node('nav');
    const back = node('button', 'Volver');
    const save = node('button', 'Imprimir / Guardar PDF');
    back.onclick = close;
    save.onclick = () => window.print();
    controls.append(back, save);
    const page = node('article');
    page.append(node('aside', label));
    for (const child of copy.body.children) page.append(document.importNode(child, true));
    // Only the two trusted commercial renderers supply these print styles.
    const styles = [...copy.head.querySelectorAll('style')].map(style => style.textContent);
    shadow.append(node('style', styles.join('\n') + previewStyle), controls, page);
    const sheet = node('style', printStyle);
    const onKey = event => {
      if (event.key === 'Escape') {
        event.stopPropagation();
        close();
      }
    };
    restore = () => {
      document.removeEventListener('keydown', onKey, true);
      window.removeEventListener('hashchange', close);
      document.body.removeAttribute('data-practice-preview');
      host.remove();
      sheet.remove();
      document.title = previous.title;
      previous.focus?.focus?.({ preventScroll: true });
      window.scrollTo(0, previous.y);
    };
    closePreview = close;
    document.title = 'PRUEBA - ' + copy.title;
    document.head.append(sheet);
    document.body.append(host);
    document.body.setAttribute('data-practice-preview', '');
    document.addEventListener('keydown', onKey, true);
    window.addEventListener('hashchange', close);
    window.scrollTo(0, 0);
    back.focus();
  }

  return { document: copy, opener: null, focus() {}, close, print };
}
