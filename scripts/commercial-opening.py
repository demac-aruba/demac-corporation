"""Enable exactly the office, inventory and native commercial functions from the reviewed release."""
import concurrent.futures, hashlib, io, json, os, subprocess, time, urllib.request, urllib.error, urllib.parse, zipfile
from pathlib import Path

project='demac-corporation'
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
    require(url.startswith((api+resource,fs+'/',fs+':','https://storage.googleapis.com/storage/v1/b/gcf-v2-sources-1053571783393-us-central1/o/')),'unexpected URL')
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
def verify_package(name,f,before):
    package=archive(f)
    rh=hashlib.sha256(package).hexdigest()
    if before or name!=commercial:
        require(rh==original[name][1],'unexpected production code '+name)
    z=zipfile.ZipFile(io.BytesIO(package))
    if name==commercial:
        files=['commercialWorkspace','commercialWorkspaceFunction','commercialDocuments','commercialAccounting','commercialSalesAuthority','commercialOperations','commercialWorkspaceHttp','commercialSupplierBills','inventoryProductStockAuthority','servicePricingAuthority','appointmentCharges','commercialAllocationSettings','inventoryRolls']
        if before:
            files=[s for s in files if s not in ('commercialWorkspace','commercialWorkspaceFunction','commercialDocuments','commercialAccounting','commercialSalesAuthority')]
    elif name=='inventoryAuthority':
        files=['inventoryAuthority','inventoryIncidents','inventoryReplenishmentValuation','inventoryUnits','inventoryRolls','servicePricingAuthority','commercialAllocationSettings','appointmentCharges']
    else:
        files=['serviceCatalogEditing','commercialAllocationSettings','appointmentCharges','servicePricingAuthority']
        require(b'createServiceCatalogEditing' in z.read('officeBookingAuthorityFacade.js'),'catalog registration')
    files+=['commercialSalesTax','commercialCashAllocation']
    for module in files:
        file=module+'.js'
        require(z.read(file)==Path('functions',file).read_bytes(),'unexpected source '+name+' '+file)
    print('VERIFIED package',name,rh,'modules',len(files),flush=True)
def iam(name):
    return gcloud('run','services','get-iam-policy',name.lower()).get('bindings',[])
def env(f):
    return f['serviceConfig'].get('environmentVariables',{})
def frozen(f):
    fields='serviceAccountEmail ingressSettings vpcConnector vpcConnectorEgressSettings secretEnvironmentVariables secretVolumes availableMemory availableCpu minInstanceCount maxInstanceCount timeoutSeconds maxInstanceRequestConcurrency'
    return {k:f['serviceConfig'].get(k) for k in fields.split()}
def no_conflict():
    for relative in ['counters/INV','counters/EST','counters/INV-2026','counters/EST-2026','documents/DEMAC-INV-2026-693594','documents/DEMAC-EST-2026-485446']:
        try:fetch(fs+'/commercialWorkspaces/DEMAC/'+relative+'?mask.fieldPaths=number')
        except urllib.error.HTTPError as e:
            if e.code==404: continue
            raise
        raise RuntimeError('occupied series, recheck opening')
    for col in ('documents','counters'):
        response=fetch(fs+'/commercialWorkspaces/DEMAC:runQuery','POST',{'structuredQuery':{'from':[{'collectionId':col}],'select':{'fields':[{'fieldPath':'__name__'}]},'limit':1}})
        require(not any('document' in row for row in response),'nonempty '+col)
    print('VERIFIED clean live series, no records imported',flush=True)
def smoke(name):
    url='https://us-central1-demac-corporation.cloudfunctions.net/'+name
    origin='https://demac-aruba.com'
    def req(method,source):
        headers={'Origin':source,'Content-Type':'application/json','Access-Control-Request-Method':'POST','Access-Control-Request-Headers':'authorization,content-type'}
        data=None if method=='OPTIONS' else json.dumps({'action':{'commercialWorkspace':'list_accounts','officeBookingAuthority':'list_managed_catalog','inventoryAuthority':'get_snapshot'}[name],'data':{}}).encode()
        try:r=urllib.request.urlopen(urllib.request.Request(url,method=method,headers=headers,data=data),timeout=60)
        except urllib.error.HTTPError as e:r=e
        with r:return r.status,r.headers.get('Access-Control-Allow-Origin'),r.read()
    status,allowed,_=req('OPTIONS',origin)
    require(status==204 and allowed in (origin,'*'),'CORS '+name+' '+str(status))
    status,_,body=req('POST',origin)
    require(status==401 and json.loads(body).get('error',{}).get('code')=='unauthenticated','authentication '+name+' '+str(status))
    if name==commercial:require(req('OPTIONS','https://unauthorized.invalid')[0]==403,'commercial origin')
    print('VERIFIED CORS and anonymous denial',name,flush=True)
def preflight(name):
    f=info(name)
    require(f['serviceConfig']['revision']==original[name][0], 'revision changed '+name)
    require(env(f).get(key,'false')=='false' and not set(env(f)).intersection(set(opening)-{key}),'switch conflict '+name)
    require(not any(e['key'] in opening for e in f['serviceConfig'].get('secretEnvironmentVariables',[])),'secret key conflict')
    verify_package(name,f,True)
    smoke(name)
    return (f,iam(name))
def check_run(name,f,wanted):
    s=gcloud('run','services','describe',name.lower())
    current=s['status']['latestReadyRevisionName']
    require(current==s['status']['latestCreatedRevisionName']==f['serviceConfig']['revision'] and any(x.get('percent')==100 and x.get('revisionName')==current for x in s['status']['traffic']),'traffic '+name)
    live={e['name']:e.get('value') for e in s['spec']['template']['spec']['containers'][0]['env'] if e['name'] in opening}
    require(live==wanted,'serving configuration '+name)
def enable(name):
    f,policy=baselines[name]
    main_base()
    require(info(name)==f and iam(name)==policy,'preflight drift '+name)
    change=opening if name==commercial else {key:'true'}
    print('OPENING',name,'from',f['serviceConfig']['revision'],flush=True)
    if name==commercial:
        no_conflict()
        subprocess.run(['gcloud','functions','deploy',name,*scope,'--gen2','--source='+os.environ['RUNNER_TEMP']+'/source','--entry-point='+name,
          '--runtime=nodejs22','--update-env-vars='+','.join(k+'='+v for k,v in opening.items()),'--quiet','--format=none'],check=True)
    else:
        patch={'name':f['name'],'serviceConfig':{'environmentVariables':{**env(f),**change}}}
        operation=fetch(api+f['name']+'?updateMask=serviceConfig.environmentVariables','PATCH',patch)
        require(operation['name'].startswith(resource+'operations/'),'operation scope')
        for _ in range(140):
            if operation.get('done'):break
            time.sleep(6)
            operation=fetch(api+operation['name'])
        require(operation.get('done') and not operation.get('error'),'operation '+name+' '+str(operation.get('error',{}).get('code','timeout')))
    now=info(name)
    require(frozen(now)==frozen(f) and iam(name)==policy,'runtime or IAM drift '+name)
    require(env(now)=={**env(f),**change},'unexpected environment delta '+name)
    verify_package(name,now,False)
    check_run(name,now,change)
    smoke(name)
    print('ACTIVE',name,now['serviceConfig']['revision'],'traffic=100 unchanged IAM and runtime, flags verified',flush=True)
main_base()
no_conflict()
pool=concurrent.futures.ThreadPoolExecutor(max_workers=3)
baselines=dict(zip(original,pool.map(preflight,original)))
print('PREFLIGHT PASSED',flush=True)
if os.environ['MODE']=='enable':
    list(pool.map(enable,['officeBookingAuthority','inventoryAuthority']))
    enable(commercial)
    print('LIVE 2026-12-18 Aruba INV 693594 EST 485446',flush=True)
