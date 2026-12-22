'use strict';
// Exercise the exported application using total request interception. No outgoing requests.
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const {chromium} = require(process.env.PLAYWRIGHT_MODULE || 'playwright');
const {TransactionalFirestore} = require('../../../functions/test-support/transactionalFirestore');
const {createPracticeHandler} = require('../../../functions/commercialPracticeHttp');
const db = new TransactionalFirestore({'users/practice-admin': {role:'owner', active:true}});
const app = path.join(__dirname,'../out');
const origin = 'https://demac-aruba.com';
const service = createPracticeHandler({
  db, verifyIdToken: async (token,revoked) => {
    assert.ok(revoked && token === 'synthetic-test');
    return {uid:'practice-admin'};
  },
});

async function run() {
  const browser = await chromium.launch({
    executablePath:process.env.PLAYWRIGHT_CHROMIUM_EXECUTABLE_PATH,
    args:['--disable-dev-shm-usage','--disable-gpu'],
  });
  const context = await browser.newContext({viewport:{width:1440,height:900}});
  const page = await context.newPage();
  const errors = [];
  page.setDefaultTimeout(8000);
  page.on('pageerror', error => {errors.push(error.message); console.error(error.message);});
  page.on('console', message => {if (message.type()==='error') console.error(message.text().slice(0,220));});
  await page.addInitScript(()=>{
    if (window===window.top && !sessionStorage.getItem('demac.erp-next.firebase.session.v1')) sessionStorage.setItem('demac.erp-next.firebase.session.v1',JSON.stringify({
      uid:'practice-admin',email:'practice@example.invalid',idToken:'synthetic-test',refreshToken:'synthetic',expiresAt:Date.now()+3600000,
    }));
  });
  const generations = new Set();
  const actions = [];
  await context.route('**/*', async route=>{
    const req = route.request();
    const url = new URL(req.url());
    const headers = {'Access-Control-Allow-Origin':origin,'Access-Control-Allow-Headers':'authorization,content-type','Access-Control-Allow-Methods':'OPTIONS,GET,POST'};
    if (url.origin===origin) {
      let file = path.resolve(app, '.'+decodeURIComponent(url.pathname));
      if (url.pathname.endsWith('/')) file=path.join(file,'index.html');
      if (file.startsWith(app + path.sep) && fs.existsSync(file) && fs.statSync(file).isFile()) return route.fulfill({path:file});
    } else if (url.host==='firestore.googleapis.com' && url.pathname.endsWith('/documents/users/practice-admin') && req.method()==='GET') {
      return route.fulfill({headers,json:{name:url.pathname,fields:{role:{stringValue:'owner'},active:{booleanValue:true}}}});
    } else if (url.href==='https://us-central1-demac-corporation.cloudfunctions.net/commercialPractice' && req.method()==='POST') {
      const body = req.postDataJSON();
      let status=200;
      let json;
      await service({method:'POST',body,get:key=>req.headers()[key.toLowerCase()]},{
        set(){},status(value){status=value;return this;},json(result){json=result;},
      });
      if (body.channel==='open') generations.add(json.generation);
      actions.push(body.payload?.action||body.channel);
      if (!json.ok) errors.push(body.channel+' '+JSON.stringify(json.error));
      return route.fulfill({headers,status,json});
    }
    errors.push('Unexpected route '+url.origin+url.pathname);
    await route.abort();
  });

  const screen = () => page.frames().find(f=>f.url().includes('/practice-frame.html?bridge='));
  const frame = page.frameLocator('iframe');
  const button = name=>frame.getByRole('button',{name,exact:true});
  const nav = id=>screen().evaluate(route=>{window.location.hash=route;},id);
  const label = name=>frame.getByLabel(name,{exact:true});
  const choose = async (name, text) => {
    await frame.getByRole('combobox',{name,exact:true}).fill(text);
    await frame.getByRole('option').filter({hasText:text}).click();
  };
  const home = frame.getByRole('heading',{name:'De la cotización a la entrega'});
  try {
    await page.goto(origin+'/pruebas/');
    await home.waitFor();
    assert.equal(await screen().evaluate(()=>window.origin),'null');
    if (process.env.PRACTICE_SCREENSHOT) await page.screenshot({path:process.env.PRACTICE_SCREENSHOT});
    await frame.getByText('Abrir cotizaciones').click();
    await button('New Estimate').click();
    await choose('Customer', 'Casa Azul');
    await label('Property').selectOption('site');
    await choose('Item 1', 'Split 12.000 BTU');
    assert.equal(await label('Income account').count(), 0);
    await button('Add Line').click();
    await choose('Item 2', 'Instalación');
    assert.equal(await label('Income account').count(), 0);
    await button('Review estimate').click();
    await button('Issue Estimate').click();
    await button('Record Approval').click();
    await frame.getByLabel('Customer approval reference').fill('PRUEBA-01');
    await button('Confirm Approval').click();
    await button('Record Deposit').click();
    await frame.getByLabel('Amount in Afl').fill('500');
    await label('Payment method').selectOption('transfer');
    await label('Reference').fill('BANCO-PRUEBA');
    await button('Confirm Deposit').click();
    await frame.getByText('Balance Afl 750.00',{exact:true}).waitFor();
    await button('Convert to Invoice').click();
    await button('Issue Invoice').click();
    await button('Reserve Stock').click();
    await frame.getByLabel(/Location with 1 units? available/).selectOption('WH-MAIN');
    await button('Confirm Reservation').click();
    await button('Deliver Items').click();
    await frame.getByLabel('Received by').fill('Receptor de prueba');
    await button('Confirm Delivery').click();
    await frame.getByText(/Delivered · WH-MAIN · Receptor de prueba/).waitFor();
    assert.equal(await button('Share on WhatsApp').count(),0);
    await button('Print or Download').click();
    await button('Print').click();
    await frame.getByText('PRUEBA · SIN VALOR COMERCIAL',{exact:true}).first().waitFor();
    await button('Volver').click();

    for (const route of ['payments','purchasing','expenses?view=supplier-bills','accounts','catalog','inventory','calculator','supplies','distribution','opening','banking','replenishment','finance']) {
      await nav(route);
      await page.waitForTimeout(250);
      const body = await frame.locator('.practice-content').innerText();
      assert.ok(!body.includes('No se pudo mostrar este módulo') && body.trim().length>8, route+': '+body.slice(0,200));
    }
    await button('Generate Report').click();
    await page.waitForTimeout(450);
    assert.ok(actions.includes('get_report'));
    await page.setViewportSize({width:390,height:844});
    await page.reload();
    await home.waitFor();
    assert.equal(generations.size,1);
    assert.ok(await screen().evaluate(()=>document.documentElement.scrollWidth<=window.innerWidth+1));
    await frame.getByLabel('Módulo de pruebas').selectOption('invoices');
    await frame.getByText(/DEMAC-INV-/).first().waitFor();
    await button('Reiniciar pruebas').click();
    await button('Sí, reiniciar pruebas').click();
    await home.waitFor();
    assert.equal(generations.size,2);
    assert.equal([...db.store.keys()].length,2);
    assert.deepEqual(errors,[]);
    console.log('PASS export, signed-in practice, estimate, approval, advance, invoice, reserve, delivery, print, reports, mobile reload and reset. No external connections.');
  } catch(e) {
    console.error(actions.slice(-10),errors.slice(-5));
    console.error((await (screen()||page).locator('body').innerText().catch(()=>'' )).slice(-1450));
    throw e;
  } finally {await browser.close();}
}
run().catch(error=>{console.error(error);process.exitCode=1;});
