const esbuild=require(process.env.BOOKING_MODAL_TEST_TOOLS+'/node_modules/esbuild');
const { chromium }=require(process.env.BOOKING_MODAL_TEST_TOOLS+'/node_modules/playwright');
const path=require('path'), assert=require('node:assert/strict');
const app=path.resolve(__dirname,'..');
const dir=require('node:fs').mkdtempSync(path.join(require('node:os').tmpdir(),'demac-funds-'));
const {invoiceCashAllocation,buildAllocationSnapshot,discountedLineAmounts}=require('../../../functions/commercialCashAllocation');
const line={lineId:'line-1',equipmentCostCents:60000,materialsCostCents:0,consumablesCostCents:0,discountCents:10000,saleCents:90000,taxBps:700,marketingBps:500,operationsBps:800,profitBps:2000};
const receipts=[{date:'2026-12-01',id:'some-id',amountCents:63000,method:'pos',status:'recorded'}];
const snapshot=buildAllocationSnapshot([line]);
const row={...invoiceCashAllocation({invoiceDate:'2026-12-08',totalCents:90000,snapshot,receipts,from:'2026-12-07',to:'2026-12-12'}),id:'A',number:'DEMAC-INV-2026-000001',date:'2026-12-08',receipts:[],reconciliationWarnings:['Reconcile the deposit.'],lineRules:[{...line,label:'Sample split',adjusted:discountedLineAmounts(snapshot.lines).get(line.lineId)}]};
const plugin={name:'synthetic',setup(build){
build.onResolve({filter:/^next\/link$/},()=>({path:'link',namespace:'link'}));
build.onLoad({filter:/.*/,namespace:'link'},()=>({contents:"export default 'a'"}));
build.onResolve({filter:/auth-provider$|commercial-workspace$|accounting-shell$/},args=>({path:args.path,namespace:'mock'}));
build.onLoad({filter:/.*/,namespace:'mock'},()=>({contents:'export const useAuth=()=>({principal:{role:"finance",userId:"demo"}}),commercialRequest=async(action,params)=>{if(action==="get_cash_distribution") return window.result; if(action!=="get_stock_replenishment" || params.cursor!=="close")throw Error(); return window.stock;}, AccountingShell=({children})=>children,useAccountingMutation=()=>({}),errorText=String;'}))}};
(async()=>{
await esbuild.build({stdin:{contents:"import {createRoot} from 'react-dom/client';import {CommercialCashDistribution} from './components/commercial/cash-distribution';createRoot(document.getElementById('root')).render(<CommercialCashDistribution/>);",loader:'tsx',resolveDir:app},outfile:dir+'/cash.js',plugins:[plugin],bundle:true,jsx:'automatic',alias:{'@':app},loader:{'.module.css':'local-css'},tsconfig:app+'/tsconfig.json'});
const br=await chromium.launch({executablePath:process.env.BOOKING_MODAL_CHROMIUM,args:['--no-sandbox']});
try{for(const width of [1400,405]){
const page=await br.newPage({viewport:{width,height:990},timezoneId:'America/Aruba'});page.setDefaultTimeout(2700);
page.on('pageerror',e=>console.error(e.message));
await page.setContent('<div id="root"></div>');
await page.evaluate(row=>{window.result={rows:[row],unapplied:[],asOf:'test',nextCursor:null,replenishmentCursor:'close'};
const zero={physicalCents:0,cashCents:0,transferredCents:0,transferredFromCashCents:0};
window.stock={opening:{date:'2026-11-01',buckets:{equipment:zero,materials:zero,consumables:zero}},warnings:[],asOf:'test',nextCursor:null,
  entries:[{key:'A',itemId:'ac',kind:'cash',bucket:'equipment',itemKind:'product',invoiceId:'A',amountCents:42000,periodCents:0}]} },row);
await page.addStyleTag({path:dir+'/cash.css'});await page.addScriptTag({path:dir+'/cash.js'});
await page.getByText('Generate Report').click();
await page.getByText(/Deposits from prior periods/).click();
const total=await page.locator('table').first().locator('tbody tr').first().innerText();
assert.match(total,/0[.,]00.*900[.,]00/);
const prior=await page.locator('details').first().innerText();assert.match(prior,/420[.,]00/);assert.match(prior,/44[.,]10/);
await page.getByText('Internal details and reconciliation').click();
await page.getByText(/DEMAC-INV/).first().click();
await page.getByText('Sample split').first().waitFor();
const body=await page.locator('body').innerText();
assert.match(body,/35[.,]91/);assert.match(body,/143[.,]64/);assert.match(body,/57[.,]45/);
const balance=page.getByLabel('Available balance');
await balance.fill('400');
for(const label of ['Taxes transferred','Marketing transferred','Profit transferred']) await page.getByLabel(label).fill('0');
const button=page.getByRole('button',{name:'Check Coverage'});
await button.click();
assert.match(await page.getByRole('alert').innerText(),/64[.,]10/);
await balance.fill('630');
await button.click();
await page.getByText('The available balance covers',{exact:false}).waitFor();
await page.evaluate(()=>{window.stock.asOf='different'});
await button.click();
await page.getByText('The cutoff changed',{exact:false}).waitFor();
assert.equal(await page.getByText('The available balance covers',{exact:false}).count(),0);
console.log('OK',width,'prior deposit, shortfall, exact snapshot, sufficient funds, changed cutoff');
await page.close();
}}finally{await br.close();require('node:fs').rmSync(dir,{recursive:true,force:true});}
})().catch(e=>{console.error(e);process.exitCode=1});
