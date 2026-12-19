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
old='f38424276e82c9c8cbeee89bc1b79c3a5762eb46f771b6bd6d890bc4b0df768e'
new='37fa0834db9a8c75f78ac46c09ba49ab31ce3fa276b65274fc8fe2868519b61a'
released,source=read_rules()
hashRules=lambda src:hashlib.sha256(src.encode()).hexdigest()
require(hashRules(Path('firestore.rules').read_text())==new,'unreviewed new rules')
if hashRules(source['content'])!=new:
    require(hashRules(source['content'])==old and released['rulesetName'].endswith('/eb7ab252-844d-4be4-808a-22edb8a4c86e'),'unexpected rules drift')
    main_base()
    subprocess.run(['npx','--yes','firebase-tools@15.2.1','deploy','--only','firestore:rules','--project',project,'--non-interactive'],check=True)
for _ in range(10):
    release,live=read_rules()
    if hashRules(live['content'])==new: break
    time.sleep(4)
require(hashRules(live['content'])==new,'rules not published')
print('VERIFIED limited BTU price permissions for Firestore. Storage unchanged.')
