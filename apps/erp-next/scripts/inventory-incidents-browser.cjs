'use strict';

const { strict: assert } = require('node:assert');
const path = require('node:path');
const { build } = require(path.join(process.env.BOOKING_MODAL_TEST_TOOLS, 'node_modules/esbuild'));
const { chromium } = require(process.env.PLAYWRIGHT_MODULE || path.join(process.env.BOOKING_MODAL_TEST_TOOLS,'node_modules/playwright'));
const { TransactionalFirestore } = require('../../../functions/test-support/transactionalFirestore');
const { createInventoryApi } = require('../../../functions/inventoryAuthority');
const app = path.resolve(__dirname,'..');

const mocks = {
  'auth/auth-provider': "export const useAuth=()=>({principal:{userId:'demo',role:'super_admin'}});",
  'next/link': 'export default function Link({children,href}) {return <a href={href}>{children}</a>}',
  'next/image': 'export default function Image({src,alt}) {return <img src={src} alt={alt}/>}',
  'firebase/session': "export const loadFirebaseWebSession=()=>({uid:'demo',idToken:'test'}); export const requireFirebaseWebSession=async()=>loadFirebaseWebSession();",
  'firebase/client-config': "export const firebaseClientConfig={projectId:'demo'};",
  'firebase/isolated-preview': "export const firebaseTransportUrl=()=>'/inventory';",
  'firebase/inventory-storage': "export function uploadVanToolPhoto(){throw Error('disabled')}",
  'lib/canonical-operations': "export const staffDisplayName=()=>'',canonicalVanId=id=>id,loadCanonicalOperationsState=async()=>({vans:[],employees:[]}),resolveCanonicalCrew=()=>({})",
};
async function bundle() {
  const files = await build({
    absWorkingDir:app, tsconfig:path.join(app,'tsconfig.json'), outfile:'app.js', platform:'browser', jsx:'automatic', write:false, bundle:true,
    stdin:{resolveDir:app,loader:'tsx',contents:`
      import './app/globals.css';
      import {createRoot} from 'react-dom/client';
      import {ConsolidatedInventoryWorkspace} from './components/inventory/consolidated-inventory-workspace';
      createRoot(document.getElementById('root')).render(<ConsolidatedInventoryWorkspace/>);`},
    define:{'process.env.NODE_ENV':'"production"', 'process.env.NEXT_PUBLIC_DEMAC_COMMERCIAL_ENABLED':'"true"'},
    plugins:[{name:'test-boundaries',setup(b){
      b.onResolve({filter:/.*/},args=>{
        const key=Object.keys(mocks).find(id=>args.path===id||args.path.endsWith('/'+id));
        if(key)return {path:key,namespace:'mock'};
      });
      b.onLoad({filter:/.*/,namespace:'mock'},args=>({contents:mocks[args.path],loader:'tsx',resolveDir:app}));
    }}],
  });
  return Object.fromEntries(files.outputFiles.map(f=>['/'+path.basename(f.path),f.text]));
}

async function scenario(browser,assets,width) {
  const delivery = { type:'commercial_reservation_committed',id:'IM-TEST',itemId:'split',itemKind:'product',itemName:'Equipo',
    quantity:1,sourceLocationId:'WH-MAIN',saleId:'INV-1',occurredAt:'2026-10-01T12:00:00Z' };
  const db = new TransactionalFirestore({
    'users/demo':{role:'admin',active:true}, 'services/cable':{itemType:'Producto',name:'Cable',inventoryUse:'material',inventoryUnit:'m'},
    'services/split':{itemType:'Producto',name:'Equipo',inventoryUse:'equipment',inventoryUnit:'unidad'},
    'commercialProductStock/cable':{productId:'cable',version:2,balances:{'WH-MAIN':{onHand:42,reserved:0}},
      rolls:[{id:'R-TEST',locationId:'WH-MAIN',capacity:50,remaining:42}]},
    'commercialProductStock/split':{productId:'split',version:2,balances:{'WH-MAIN':{onHand:0,reserved:0}}},
    'inventoryMovements/IM-TEST':delivery,
    'commercialWorkspaces/DEMAC/stockReplenishmentEvents/IM-TEST':{...delivery,movementId:delivery.id,bucket:'equipment',matchedPhysicalCents:47000},
  });
  const inventory = createInventoryApi({db,commercialEnabled:true,verifyIdToken:async()=>({uid:'demo'})});
  const page = await browser.newPage({viewport:{width,height:900}});
  const errors = [];
  page.setDefaultTimeout(4500);
  page.on('pageerror',error=>errors.push(error.message));
  let drop = true;
  const origin = 'http://127.0.0.1:8729';
  await page.route('**/*',async route=>{
    const req = route.request();
    const {pathname,origin:domain} = new URL(req.url());
    if(domain!==origin)return route.abort();
    if(assets[pathname])return route.fulfill({body:assets[pathname],contentType:pathname.endsWith('.js')?'application/javascript':'text/css'});
    if(pathname==='/inventory'){
      const body = req.postDataJSON();
      const result = await inventory.handle({method:req.method(),headers:req.headers(),body});
      if(drop && body.action==='record_inventory_incident'){
        drop = false;
        return route.fulfill({status:503,json:{}});
      }
      return route.fulfill({status:result.status,json:result.body});
    }
    return route.fulfill({contentType:'text/html',body:'<!doctype html><meta name="viewport" content="width=device-width"><link rel="stylesheet" href="/app.css"><div id="root"></div><script src="/app.js"></script>'});
  });
  try {
    const modal = page.getByRole('dialog');
    const click = name=>page.getByRole('button',{name,exact:true}).first().click();
    const fit = async()=>assert.ok(await modal.evaluate(el=>el.scrollWidth<=el.clientWidth+2));
    await page.goto(origin+'/?inventoryView=warehouse');
    await page.locator('button:visible').filter({hasText:'Baja no facturable'}).first().click();
    await modal.locator('[name=type]').selectOption('stock_waste');
    await modal.locator('select').nth(1).selectOption('R-TEST');
    await modal.locator('[name=quantity]').fill('2');
    await modal.locator('textarea').fill('Recorte de instalación');
    await fit();
    await click('Confirmar baja');
    await page.getByText('Movimiento pendiente',{exact:true}).waitFor();
    await page.reload();
    await click('Comprobar envío');
    await modal.waitFor({state:'hidden'});
    assert.equal(db.read('commercialProductStock/cable').rolls[0].remaining,40);
    await page.goto(origin+'/?inventoryView=movements');
    await click('Registrar serial');
    await modal.locator('[name=serial]').fill('DEMO-01');
    await modal.locator('[name=warrantyUntil]').fill('2028-01-10');
    await modal.locator('textarea').fill('Garantía documentada en venta');
    await fit();
    await click('Guardar serial');
    await modal.waitFor({state:'hidden'});
    await click('Recibir devolución');
    await modal.locator('[name=serial]').fill('DEMO-01');
    await modal.locator('[name=quantity]').fill('1');
    await modal.locator('[name=inspected]').check();
    await modal.locator('textarea').fill('Devolución de prueba');
    await fit();
    await click('Reintegrar al depósito');
    await modal.waitFor({state:'hidden'});
    await page.getByText(/Devolución de cliente · IM-/).first().waitFor();
    assert.equal(db.read('commercialProductStock/split').onHand,1);
    await page.locator('form [name=reference]').fill('IM-TEST');
    await click('Buscar referencia');
    await page.getByText(/Última devolución IM-/).waitFor();
    assert.deepEqual(errors,[]);
    console.log('Verified desktop/mobile stock incident, retry on reload, warranty, physical return and history at',width);
  } catch(error) {
    console.error(errors,(await page.locator('body').innerText()).slice(-1000));
    throw error;
  } finally { await page.close(); }
}
(async()=>{
  const assets = await bundle();
  const browser = await chromium.launch({headless:true,executablePath:process.env.BOOKING_MODAL_CHROMIUM,args:['--no-sandbox']});
  try { for(const width of [1440,390])await scenario(browser,assets,width); }
  finally { await browser.close(); }
})().catch(e=>{console.error(e);process.exitCode=1});
