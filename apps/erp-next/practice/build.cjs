'use strict';
const {build} = require('esbuild');
const path = require('node:path');
const fs = require('node:fs');
const {createHash} = require('node:crypto');
const app = path.dirname(__dirname);
const bridge = path.join(__dirname, 'bridge.js');
const van = '/images/inventory/demac-service-van.webp';
const localVan = 'data:image/webp;base64,' + fs.readFileSync(path.join(app, 'public', van)).toString('base64');

// A separate bundle reuses the real components. Only this bundle enables the
// commercial UI. Replace all I/O boundaries and fail on an unknown dependency.
async function compile() {
  const compiled = await build({
    absWorkingDir: app, entryPoints:['practice/index.jsx'], outfile:'practice.js',
    platform:'browser', bundle:true, write:false, metafile:true, minify:true, format:'iife',
    jsx:'automatic', target:'es2022', legalComments:'inline',
    define:{'process.env.NODE_ENV':'"production"', 'process.env.NEXT_PUBLIC_DEMAC_COMMERCIAL_ENABLED':'"true"', 'process.env':'{}'},
    plugins:[{
      name:'practice',
      setup(b) {
        b.onResolve({filter:/\/(auth-provider|firebase\/(session|isolated-preview|client-config|firestore-rest|inventory-storage|principal))$|^next\/navigation$/},
          () => ({path:bridge}));
        b.onResolve({filter:/^next\/(link|image)$/}, args => ({path:args.path, namespace:'practice'}));
        b.onLoad({filter:/.*/, namespace:'practice'}, args=>({
          loader:'jsx',
          contents:args.path === 'next/link'
            ? 'import {practiceHref} from "./ui"; export default function Link({href,prefetch,replace,scroll,...props}){return <a href={practiceHref(href)} {...props}/>}'
            : 'export default function Image({alt}){return <span aria-label={alt} role="img">◈</span>}',
          resolveDir: __dirname,
        }));
        b.onLoad({filter:/\.[jt]sx?$/}, args=>{
          const name = path.relative(app,args.path).replaceAll('\\','/');
          if (!/^(components|lib)\//.test(name)) return;
          // Exclude the outbound media transport entirely from the isolated build.
          if (name === 'components/commercial/document-whatsapp.ts') return {
            loader: 'js',
            contents: 'export const canShareDocument = () => false; export function queueDocumentPdf(){ throw Error("WhatsApp is unavailable here."); } export const loadDocumentRecipient = queueDocumentPdf;',
          };
          if (name === 'components/commercial/document-pdf.ts') return {
            loader: 'js',
            // The isolated print fixture must never include actual bank details.
            contents: `
              export const canDownloadPdf = false;
              export function buildDocumentPdf(){ throw Error("Use Print for a marked copy."); }
              export const invoiceBrand = { logoAlt: 'DEMAC · PRUEBA', legal: 'SIN VALOR COMERCIAL' };
              export const customerText = text => text;
              export const customerDates = copy => [
                {label:'Issue date', value:copy.date},
                {label:copy.type === 'invoice' ? 'Due date' : 'Valid until', value:copy.dueDate}
              ].filter(field => field.value);
              export const customerPayments = copy => ({history:copy.notes});
              export const remainingTerms = copy => copy.terms;
            `,
          };
          const raw = fs.readFileSync(args.path,'utf8');
          const source = raw
            .replaceAll(van, localVan)
            .replace(/\bwindow\.open\(/g,'__lab.openPrint(')
            .replace(/\bwindow\.location\b/g,'__lab.practiceLocation')
            .replace(/\bwindow\.history\b/g,'__lab.practiceHistory')
            .replace(/\b(?:window\.)?sessionStorage\b/g,'__lab.practiceStorage')
            .replace(/\bfetch\(/g,'__lab.practiceFetch(')
            .replace(/\.download\s*=\s*/g, ".download = 'PRUEBA-' + ");
          if (raw === source) return;
          return {contents:'import * as __lab from '+JSON.stringify(bridge)+';\n'+source, loader:path.extname(name).slice(1)};
        });
      },
    }],
  });
  const unsafe = Object.keys(compiled.metafile.inputs).filter(name =>
    /(^lib\/firebase\/|^components\/auth\/|^node_modules\/(firebase|next)\/|^\.\.\/\.\.\/functions\/.*(?:Authority|Workspace|Function)\.js$)/.test(name));
  if (unsafe.length) throw Error('Unexpected production dependency in practice app: '+unsafe.join(', '));
  const script = compiled.outputFiles.find(file=>file.path.endsWith('.js')).text;
  const css = compiled.outputFiles.find(file=>file.path.endsWith('.css')).text;
  if (/<\/script/i.test(script) || /<\/style/i.test(css)) throw Error('Unexpected HTML tag');
  const frame = path.join(app, 'public/practice-frame.html');
  // Keep the isolation checks in every build, but never export a cached preview frame to production.
  if (process.env.VERCEL_ENV === 'production') {
    fs.rmSync(frame, { force: true });
    return;
  }
  const digest = createHash('sha256').update(script).digest('base64');
  const policy = "default-src 'none'; base-uri 'none'; form-action 'none'; connect-src 'none'; style-src 'unsafe-inline'; img-src data: blob:; script-src 'sha256-"+digest+"'";
  const html = '<!doctype html><html lang="es" data-theme="light"><head><meta charset="UTF-8"><meta name="robots" content="noindex,nofollow"><meta name="viewport" content="width=device-width, initial-scale=1"><meta http-equiv="Content-Security-Policy" content="'+policy+'"><title>DEMAC · Solo pruebas</title><style>'+css+'</style></head><body><div id="app">Accede a las pruebas comerciales desde el ERP.</div><script>'+script+'</script></body></html>';
  fs.writeFileSync(frame, html);
}
compile().catch(e=>{console.error(e);process.exitCode=1;});
