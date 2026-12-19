import concurrent.futures, hashlib, io, json, os, subprocess, time, urllib.request, urllib.error, urllib.parse, zipfile
from pathlib import Path

project='demac-corporation'
rulesapi='https://firebaserules.googleapis.com/v1/projects/'+project+'/'
location='us-central1'
scope=['--project='+project,'--region='+location]
resource='projects/'+project+'/locations/'+location+'/'
api='https://cloudfunctions.googleapis.com/v2/'
fs='https://firestore.googleapis.com/v1/projects/'+project+'/databases/(default)/documents'
key='DEMAC_COMMERCIAL_ENABLED'
opening={key:'true','DEMAC_COMMERCIAL_START_DATE':'2026-12-18','DEMAC_COMMERCIAL_INVOICE_START':'693594','DEMAC_COMMERCIAL_ESTIMATE_START':'485446'}
original={
    'officeBookingAuthority':('officebookingauthority-00102-boz','d224e556573c07fbeef0a8d8e03eaa2562c28002ded5aa86a520795926d4aeb0'),
    'inventoryAuthority':('inventoryauthority-00006-can','9690c11b64da7f6b36abc3c66b10a5628060188efda4adb093074f6137212325'),
    'commercialWorkspace':('commercialworkspace-00001-lez','afb0d58244c7cbe4332b8ad584cf650a6e5db4b23a2c2484d6212a5f5760c439'),
}
commercial='commercialWorkspace'
def require(ok,why):
    if not ok: raise RuntimeError(why)
def main_base():
    require(subprocess.check_output(['gh','api','repos/demac-aruba/demac-corporation/git/ref/heads/main','--jq','.object.sha'],text=True).strip()==os.environ['BASE'],'main advanced')
def gcloud(*args):
    return json.loads(subprocess.check_output(['gcloud',*args,*scope,'--format=json']))
token=subprocess.check_output(['gcloud','auth','print-access-token'],text=True).strip()
def fetch(url,method='GET',data=None,binary=False):
    require(url.startswith((api+resource,fs+'/',fs+':',rulesapi,'https://storage.googleapis.com/storage/v1/b/gcf-v2-sources-1053571783393-us-central1/o/')),'unexpected URL')
    req=urllib.request.Request(url,headers={'Authorization':'Bearer '+token,'Content-Type':'application/json'},method=method,data=None if data is None else json.dumps(data).encode())
    for i in range(4):
        try:
            with urllib.request.urlopen(req,timeout=75) as r:
                return r.read() if binary else json.load(r)
        except urllib.error.HTTPError as e:
            if method!='GET' or e.code not in (429,500,502,503,504) or i==3:raise
            time.sleep(3+i*3)
def info(name):
    require(name in original,'unknown target')
    f=fetch(api+resource+'functions/'+name)
    require(f['state']=='ACTIVE' and f['name']==resource+'functions/'+name and f['environment']=='GEN_2'
            and f['buildConfig']['entryPoint']==name and f['buildConfig']['runtime']=='nodejs22' and not f.get('eventTrigger'),'wrong function '+name)
    return f
def archive(f):
    src=f['buildConfig']['source']['storageSource']
    require(src['bucket']=='gcf-v2-sources-1053571783393-us-central1' and str(src['generation']).isdigit(),'wrong source bucket')
    url='https://storage.googleapis.com/storage/v1/b/'+src['bucket']+'/o/'+urllib.parse.quote(src['object'],safe='')+'?alt=media&generation='+str(src['generation'])
    return fetch(url,binary=True)

def decode(v):
    if 'mapValue' in v: return fields(v['mapValue'])
    if 'arrayValue' in v: return [decode(x) for x in v['arrayValue'].get('values',[])]
    if 'integerValue' in v: return int(v['integerValue'])
    return next(iter(v.values()),None)
def fields(v):
    return {k:decode(i) for k,i in v.get('fields',{}).items()}
def coverage():
    base='commercialWorkspaces/DEMAC/'
    def rows(col,cols):
        data={}
        params=[('mask.fieldPaths',k) for k in cols]+[('pageSize','250')]
        for _ in range(50):
            page=fetch(fs+'/'+col+'?'+urllib.parse.urlencode(params))
            for doc in page.get('documents',[]):
                data[doc['name'].split('/')[-1]]=fields(doc)
            if not page.get('nextPageToken'):return data
            params=[p for p in params if p[0]!='pageToken']+[('pageToken',page['nextPageToken'])]
        raise RuntimeError('incomplete coverage')
    try:chart=fields(fetch(fs+'/'+base+'config/chart?mask.fieldPaths=accounts&mask.fieldPaths=version'))
    except urllib.error.HTTPError as e:
        if e.code!=404:raise
        chart=None
    services=rows('services',['active','itemType','serviceDefinition.pricingRuleKind','serviceDefinition.bookingCode','bookingCode','name','category'])
    items=rows(base+'itemAccounts',['catalogItemId','accountId','version'])
    presets=rows(base+'presetAccounts',['presetId','accountId','version'])
    node="""const {matrixPricingKind}=require('./functions/servicePricingAuthority.js');
const {snapshotAccount,defaultAccounts}=require('./functions/commercialAccounting.js');
const {chart,items}=JSON.parse(require('fs').readFileSync(0,'utf8'));
const accounts=chart?chart.accounts:defaultAccounts();
for(const id of ['labor-split','labor-installation','labor-commercial','labor-repair','labor-checkup','labor-coating']){
try{const a=snapshotAccount(accounts,id,'income');console.log('ACCOUNT',id,a.code,a.name.replace(/[^a-zA-Z0-9 -]/g,'').slice(0,64))}catch{console.log('UNAVAILABLE',id)}
}
for(const item of items.filter(x=>x.active!==false)) {
 const kind=matrixPricingKind(item);
 const title=String(item.name||'').normalize('NFKC').replace(/[^ a-zA-Z0-9_()-]/g,'').slice(0,72);
 console.log('SERVICE CHECK',kind||'custom',title, String(item.category||'').normalize('NFKC').replace(/[^ A-Za-z_-]/g,'').slice(0,40), require('node:crypto').createHash('sha256').update(String(item.name||'')).digest('hex'));
}"""
    subprocess.run(['node','-e',node],input=json.dumps({'chart':chart,'items':list(services.values())}),check=True,text=True)
    cases=[]
    for identity,v in services.items():
        if v.get('active') is False:continue
        kind='product' if str(v.get('itemType','')).lower() in ['producto','product'] else 'service'
        mapping=items.get(identity,{})
        cases.append([kind,identity==mapping.get('catalogItemId'),mapping.get('version'),mapping.get('accountId')])
    for name in ['standard_service','deep_cleaning','standard_installation']:
        mapping=presets.get(name,{})
        cases.append(['preset',name==mapping.get('presetId'),mapping.get('version'),mapping.get('accountId')])
    js="""const {snapshotAccount,defaultAccounts}=require('./functions/commercialAccounting.js');
const {chart,cases}=JSON.parse(require('fs').readFileSync(0,'utf8'));
const accounts=chart?chart.accounts:defaultAccounts();
if(!Array.isArray(accounts)||chart&&!(Number.isSafeInteger(chart.version)&&chart.version>0))throw Error('Check account chart');
const result={};
for(const [kind,same,v,id] of cases){
const entry=result[kind]??={valid:0,missing:0,invalid:0};
if(!id)entry.missing++;
else if(!same||!Number.isSafeInteger(v)||v<1)entry.invalid++;
else try{snapshotAccount(accounts,id,'income');entry.valid++}catch{entry.invalid++}
}
console.log(JSON.stringify(result))"""
    output=json.loads(subprocess.check_output(['node','-e',js],input=json.dumps({'chart':chart,'cases':cases}),text=True))
    print('ACTIVE CATALOG COVERAGE',output,flush=True)
    return output
def read_rules():
    release=fetch(rulesapi+'releases/cloud.firestore')
    name=release['rulesetName']
    require(name.startswith('projects/'+project+'/rulesets/'),'ruleset path')
    files=fetch('https://firebaserules.googleapis.com/v1/'+name)['source']['files']
    require(len(files)==1,'unexpected rules files')
    raw=files[0]['content']
    print('FIRESTORE RULES',name.split('/')[-1],hashlib.sha256(raw.encode()).hexdigest(),'matches tracked source',raw.strip()==Path('firestore.rules').read_text().strip(),flush=True)
    return release,files[0]

main_base()
coverage()