import os,sys,json,hashlib,io,zipfile,urllib.request,urllib.parse,urllib.error,subprocess
from pathlib import Path
project='demac-corporation'
location='us-central1'
prefix=f'https://cloudfunctions.googleapis.com/v2/projects/{project}/locations/{location}/functions/'
fs=f'https://firestore.googleapis.com/v1/projects/{project}/databases/(default)/documents'
token=subprocess.check_output(['gcloud','auth','print-access-token'],text=True).strip()
def request(url,payload=None,binary=False):
    req=urllib.request.Request(url,headers={'Authorization':'Bearer '+token,'Content-Type':'application/json'},data=None if payload is None else json.dumps(payload).encode())
    with urllib.request.urlopen(req,timeout=60) as f:
        return f.read() if binary else json.load(f)
def files_for(name):
    fn=request(prefix+name)
    assert fn['name'].endswith('/'+name) and fn['state']=='ACTIVE' and fn['environment']=='GEN_2'
    src=fn['buildConfig']['source']['storageSource']
    assert src['bucket']=='gcf-v2-sources-1053571783393-us-central1' and str(src['generation']).isdigit()
    url='https://storage.googleapis.com/storage/v1/b/'+src['bucket']+'/o/'+urllib.parse.quote(src['object'],safe='')+'?alt=media&generation='+str(src['generation'])
    package=request(url,binary=True)
    z=zipfile.ZipFile(io.BytesIO(package))
    env=fn['serviceConfig'].get('environmentVariables',{})
    print('SOURCE',name,fn['serviceConfig'].get('revision'),fn['buildConfig']['runtime'],hashlib.sha256(package).hexdigest(),'enabled',env.get('DEMAC_COMMERCIAL_ENABLED','unset')=='true','start-set','DEMAC_COMMERCIAL_START_DATE' in env)
    return {p:z.read(p) for p in z.namelist() if p.endswith('.js') and '/' not in p}
domain=['commercialSalesAuthority','inventoryProductStockAuthority','inventoryReplenishmentValuation','inventoryUnits','servicePricingAuthority','inventoryRolls','appointmentCharges','serviceCatalogEditing','inventoryAuthority','inventoryIncidents','commercialWorkspace','commercialDocuments','commercialAccounting','commercialOperations','commercialAllocationSettings','demacCustomerReservationTools']
for name in ('commercialWorkspace','inventoryAuthority','officeBookingAuthority','processCustomerAgentInbound','processCustomerAgentReactivation','whatsappCopilotDraft'):
    try:
        files=files_for(name)
        print('REVIEW',name,'matches',','.join(k for k in domain if k+'.js' in files and files[k+'.js']==Path('functions/'+k+'.js').read_bytes()))
        print('DRIFT',name,','.join(k for k in domain if k+'.js' in files and files[k+'.js']!=Path('functions/'+k+'.js').read_bytes()))
        print('WIRED',name,'policy',b'save_catalog_item_with_policy' in files.get('serviceCatalogEditing.js',b''),'charges',b'nativeInvoiceClaim' in files.get('appointmentCharges.js',b''),'rolls',b'saleRolls' in files.get('commercialSalesAuthority.js',b''),'reservations',any(b'demacCustomerReservationTools' in v for v in files.values()))
    except urllib.error.HTTPError as e:
        print('NOT-READ',name,e.code)
    except Exception as e:
        print('NOT-READ',name,type(e).__name__)
def masked(path,fields):
    try:
        return request(fs+'/'+path+'?'+urllib.parse.urlencode([('mask.fieldPaths',x) for x in fields])).get('fields',{})
    except urllib.error.HTTPError as e:
        if e.code!=404:raise
        return None
try:
    policy=masked('businessSettings/commercial-sales-reservation-policy',['active','mode'])
    print('POLICY','absent' if policy is None else 'ready' if policy.get('active',{}).get('booleanValue') and policy.get('mode',{}).get('stringValue')=='manual_release' else 'review')
    for c in ('INV-2026','EST-2026','PAY-2026'):
        print('SERIES',c,'absent' if masked('commercialWorkspaces/DEMAC/counters/'+c,['last']) is None else 'present')
    for kind,num in [('INV',693594),('EST',485446)]:
        print('FIRST',kind,'clear' if masked(f'commercialWorkspaces/DEMAC/documents/DEMAC-{kind}-2026-{num}',['number']) is None else 'occupied')
    for col in ('users','clients','commercialProductStock','services'):
        q={'from':[{'collectionId':col}],'select':{'fields':[{'fieldPath':'__name__'}]},'limit':1}
        if col=='users':
            q['where']={'fieldFilter':{'field':{'fieldPath':'role'},'op':'EQUAL','value':{'stringValue':'admin'}}}
            q['select']['fields']=[{'fieldPath':'active'}]
            q['limit']=100
        resp=request(fs+':runQuery',{'structuredQuery':q})
        print('AVAILABLE',col,any(row.get('document',{}).get('fields',{}).get('active',{}).get('booleanValue')==True if col=='users' else 'document' in row for row in resp))
except urllib.error.HTTPError as e:print('STORE-CHECK',e.code)
