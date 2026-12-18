// Exercise the real edit panel and Office client with an isolated synthetic transport.
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const app = path.resolve(__dirname, '..');
const { BOOKING_MODAL_TEST_TOOLS: tools, BOOKING_MODAL_TEST_OUTPUT: output, BOOKING_MODAL_CHROMIUM: executablePath } = process.env;
if (![tools, output].every(value => value && path.isAbsolute(value))) throw Error('Absolute test paths required.');
const { build } = require(path.join(tools, 'node_modules/esbuild'));
const { chromium } = require(path.join(tools, 'node_modules/playwright'));

const entry = `
import {createRoot} from 'react-dom/client';
import {LiveAppointmentEditPanel} from './components/scheduling/live-appointment-edit-panel';
import './app/globals.css';
const presets = [
  {id:'standard_installation',label:'Standard Installation',durationMinutesPerUnit:120},
  {id:'installation_extended_labor',label:'Installation Extended Labor',durationMinutesPerUnit:180},
];
const workLines = presets.map(preset => ({id:preset.id,presetId:preset.id,quantity:1}));
const appointment = {
  id:'APT-TEST', customerId:'CUSTOMER-TEST', siteId:'SITE-TEST', dateKey:'2099-12-22',
  customerFacingDescription:'Stale summary', technicianInstructions:'Stale instructions',
  totalQuantity:2, scheduledSlotCount:5, scheduledDurationMinutes:300, workLines,
  assignments:[{isPrimaryAssignment:true,vanId:'VAN-3',start:'10:30',end:'15:30',capacityEnd:'17:30',
    scheduledOvertime:true,capacitySlotStarts:['10:30','13:30','14:30','15:30','16:30']}],
};
const textFields = {
  customerFacingDescription:'Standard Installation × 1; Installation Extended Labor × 1',
  technicianInstructions:'Previous instructions',
};
window.calls = [];
window.fetch = async (url, options) => {
  const {action,data} = JSON.parse(options.body);
  window.calls.push({action,data});
  const receipt = {success:true,appointmentId:appointment.id};
  if (action === 'list_presets') return Response.json({success:true,presets});
  if (action === 'get_appointment') return Response.json({...receipt,appointment,
    ...(data.includeText && !window.legacy ? {textRevision:'revision-1',textFields} : {})});
  if (action === 'check_availability') {
    if (window.holdCheck) await new Promise(resolve => window.releaseCheck = resolve);
    if (!window.available) return Response.json({available:false,options:[],reason:'support-selection-count'});
    return Response.json({available:true,offer:{id:'offer',version:3},options:[{
      id:'option',date:appointment.dateKey,time:'10:30',assignments:[{vanId:'VAN-3',role:'primary',quantity:1}],
    }]});
  }
  if (action === 'update_appointment_text' && window.failOnce) {
    window.failOnce = false;
    return Response.json({error:{message:'Synthetic response lost'}},{status:503});
  }
  if (action === 'update_appointment_text' || action === 'reschedule_appointment') return Response.json(receipt);
  throw Error('Unexpected action '+action);
};
const root = createRoot(document.getElementById('root'));
root.render(<LiveAppointmentEditPanel appointment={appointment} onBack={()=>{}} onSaved={()=>root.render(<p>Saved</p>)}/>);
`;

async function main() {
  fs.mkdirSync(output, {recursive:true});
  const {outputFiles} = await build({
    absWorkingDir:app, tsconfig:path.join(app,'tsconfig.json'), stdin:{contents:entry,loader:'tsx',resolveDir:app}, write:false, outfile:'panel.js',
    bundle:true, platform:'browser', jsx:'automatic',
    define:{'process.env':JSON.stringify({NODE_ENV:'production',NEXT_PUBLIC_FIREBASE_PROJECT_ID:'demo-text'})},
    plugins:[{name:'synthetic-session',setup(builder) {
      builder.onResolve({filter:/firebase\/session$/},() => ({path:'session',namespace:'test'}));
      builder.onLoad({filter:/.*/,namespace:'test'},() => ({contents:
        'export const loadFirebaseWebSession=()=>({uid:"test",idToken:"test"}),requireFirebaseWebSession=loadFirebaseWebSession;'}));
    }}],
  });
  const browser = await chromium.launch({executablePath});
  async function run(name, test, flags = {}) {
    const page = await browser.newPage({viewport:{width:1366,height:850},serviceWorkers:'block'});
    const errors = [];
    page.on('pageerror', error => errors.push(error.message));
    await page.route('**/*', route => { errors.push(route.request().url()); return route.abort(); });
    page.setDefaultTimeout(5000);
    const button = name => page.getByRole('button',{name,exact:true});
    const instructions = page.getByLabel('Technician instructions');
    const save = button('Save changes');
    try {
      await page.setContent('<main id="root"></main>');
      await page.evaluate(flags => Object.assign(window, flags), flags);
      await page.addStyleTag({content:outputFiles.find(file => file.path.endsWith('.css')).text});
      await page.addScriptTag({content:outputFiles.find(file => file.path.endsWith('.js')).text});
      await instructions.waitFor();
      assert.equal(await save.isDisabled(), true);
      await test({page, button, instructions, save});
      assert.deepEqual(errors, []);
      console.log('PASS '+name);
    } catch (error) {
      await page.screenshot({path:path.join(output,name+'-failure.png'),fullPage:true});
      throw error;
    } finally { await page.close(); }
  }
  try {
    await run('overtime-instructions-retry', async ({page,instructions,save}) => {
      assert.equal(await instructions.inputValue(), 'Previous instructions');
      await page.waitForTimeout(500); // Allow the former 350 ms background check to fire.
      const note = 'Llevar dos canaletas y cable de alimentación.';
      await instructions.fill(note);
      await page.waitForTimeout(500);
      assert.equal(await save.isEnabled(), true);
      await page.screenshot({path:path.join(output,'overtime-instructions.png'),fullPage:true});
      await save.click();
      await page.getByText(/Synthetic response lost/).waitFor();
      await save.click();
      await page.getByText('Saved',{exact:true}).waitFor();
      const calls = await page.evaluate(() => window.calls);
      assert.deepEqual(calls.map(call => call.action).sort(),
        ['get_appointment','list_presets','update_appointment_text','update_appointment_text']);
      assert.ok(calls[2].data.requestId);
      assert.deepEqual(calls[2].data, {appointmentId:'APT-TEST', requestId:calls[2].data.requestId,
        expectedRevision:'revision-1', technicianInstructions:note});
      assert.deepEqual(calls[3],calls[2]);
    }, {failOnce:true});
    await run('description-only', async ({page,save}) => {
      const description = 'Instalación en la planta baja.';
      await page.getByLabel('Customer-facing work description').fill(description);
      await save.click();
      await page.getByText('Saved',{exact:true}).waitFor();
      const calls = await page.evaluate(() => window.calls.slice(2));
      assert.deepEqual(calls.map(call => call.action), ['update_appointment_text']);
      assert.equal(calls[0].data.customerFacingDescription, description);
      assert.equal('technicianInstructions' in calls[0].data, false);
    });
    await run('revert-while-checking', async ({page,button,instructions,save}) => {
      await instructions.fill('');
      await button('＋').first().click();
      await page.waitForFunction(() => window.releaseCheck);
      assert.equal(await save.isDisabled(), true);
      await button('−').first().click();
      await page.evaluate(() => window.releaseCheck());
      await page.waitForTimeout(500);
      assert.equal(await page.getByText(/additional van support/).count(), 0);
      assert.equal(await save.isEnabled(), true);
      await save.click();
      await page.getByText('Saved',{exact:true}).waitFor();
      const calls = await page.evaluate(() => window.calls.slice(2));
      assert.deepEqual(calls.map(call => call.action), ['check_availability','update_appointment_text']);
      assert.equal(calls[0].data.workLines[0].quantity, 2);
      assert.equal(calls[1].data.technicianInstructions, '');
      assert.equal('customerFacingDescription' in calls[1].data, false);
    }, {holdCheck:true});
    await run('workload-still-needs-offer', async ({page,button,instructions,save}) => {
      await instructions.fill('New instructions');
      await button('＋').first().click();
      await page.getByText(/additional van support/).waitFor();
      assert.equal(await save.isDisabled(), true);
      await page.evaluate(() => window.available = true);
      await button('Remove').first().click();
      await page.getByText('BOOKING AUTHORITY APPROVED',{exact:true}).waitFor();
      await save.click();
      await page.getByText('Saved',{exact:true}).waitFor();
      const calls = await page.evaluate(() => window.calls.slice(2));
      assert.deepEqual(calls.map(call => call.action), ['check_availability','check_availability','reschedule_appointment']);
      assert.equal(calls[1].data.technicianInstructions, 'New instructions');
      assert.equal(calls[2].data.offerId, 'offer');
      assert.equal(calls[2].data.optionId, 'option');
    });
    await run('missing-revision', async ({page,instructions,save}) => {
      await instructions.fill('New instructions');
      await page.waitForTimeout(500);
      assert.equal(await save.isDisabled(), true);
      assert.equal(await page.evaluate(() => window.calls.length), 2);
    }, {legacy:true});
  } finally { await browser.close(); }
}

main().catch(error => { console.error(error); process.exitCode = 1; });
