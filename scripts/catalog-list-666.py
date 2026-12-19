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

def require(ok,why):
    if not ok: raise RuntimeError(why)
def main_base():
    require(subprocess.check_output(['gh','api','repos/demac-aruba/demac-corporation/git/ref/heads/main','--jq','.object.sha'],text=True).strip()==os.environ['BASE'],'main advanced')
def gcloud(*args):
    return json.loads(subprocess.check_output(['gcloud',*args,*scope,'--format=json']))
token=subprocess.check_output(['gcloud','auth','print-access-token'],text=True).strip()
def fetch(url,method='GET',data=None,binary=False):
    require(method=='GET' and url.startswith(fs+'/'),'catalog reads only')
    req=urllib.request.Request(url,headers={'Authorization':'Bearer '+token,'Content-Type':'application/json'},method=method,data=None if data is None else json.dumps(data).encode())
    for i in range(4):
        try:
            with urllib.request.urlopen(req,timeout=75) as r:
                return r.read() if binary else json.load(r)
        except urllib.error.HTTPError as e:
            if method!='GET' or e.code not in (429,500,502,503,504) or i==3:raise
            time.sleep(3+i*3)

def decode(v):
    if 'mapValue' in v: return fields(v['mapValue'])
    if 'arrayValue' in v: return [decode(x) for x in v['arrayValue'].get('values',[])]
    if 'integerValue' in v: return int(v['integerValue'])
    return next(iter(v.values()),None)
def fields(v):
    return {k:decode(i) for k,i in v.get('fields',{}).items()}
def inventory():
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

    def doc(path,keys):
        try:return fields(fetch(fs+'/'+path+'?'+urllib.parse.urlencode([('mask.fieldPaths',k) for k in keys])))
        except urllib.error.HTTPError as e:
            if e.code!=404:raise
            return None
    catalog=['name','label','sku','category','active','unit','itemType','inventoryUse','inventoryUnit']
    data={
        'time':time.strftime('%Y-%m-%dT%H:%M:%SZ',time.gmtime()),
        'services':rows('services',catalog),
        'stock':rows('commercialProductStock',['productId','name','sku','active','inventoryUse']),
        'supplies':rows('warehouseInventory',catalog),
        'tools':rows('toolCatalog',['name','category','sku','active','trackingMode']),
        'chart':doc(base+'config/chart',['accounts','version']),
        'accounts':rows(base+'itemAccounts',['catalogItemId','version','accountId']),
        'presets':rows(base+'presetAccounts',['presetId','version','accountId']),
        'work':doc('businessSettings/appointment-work-presets',['workTypesVersion','presets'])
    }
    assets=rows('vanToolAssets',['toolCatalogId','name','toolName','active'])
    data['unlinked']=[a.get('toolName') or a.get('name') or 'Unlinked tool' for a in assets.values() if a.get('active') is not False and a.get('toolCatalogId') not in data['tools']]
    print('Catalog coverage verified, read only. No financial movements.')
    return data
main_base()
out=Path(os.environ['RUNNER_TEMP'])
cert=out/'recipient.pem'
cert.write_text("""-----BEGIN CERTIFICATE-----
MIIEJzCCAo+gAwIBAgIUJFMp4CFn4q+m9iNoxgXer5uaRn4wDQYJKoZIhvcNAQEL
BQAwIzEhMB8GA1UEAwwYREVNQUMgQ2F0YWxvZyBSZXZpZXcgNjY2MB4XDTI2MTIx
OTEzMzAyMVoXDTI2MTIyMDEzMzAyMVowIzEhMB8GA1UEAwwYREVNQUMgQ2F0YWxv
ZyBSZXZpZXcgNjY2MIIBojANBgkqhkiG9w0BAQEFAAOCAY8AMIIBigKCAYEA1Pz4
2ALmL33HSmyoOQnRMT2hk1FmVxK1jc94moEQqLl/1FaO65mPPMcwEkLu1AswCLU8
+TMtrmaigCk5K4ZlR/Ih3PXqCxL1t1ukXnfjCG7kxi3w/G4NKkV4721HlGYtBfev
sbJmjuPZSu2tC4MiECJ7sbPguKmpxNMYeZ0U2amHpjTHWqmZU11xpvQPa05S/TNA
/RTriN4PWGJnG7ubaYdwamiQKMVP5m++yYauXe379hkAxVXRSoWFAygKn9Dx4NgW
Smusq5vas1+LBrU4ffcDrKYxOT/AiEC80ScMHsR40pv+EIydjyxjrx1rnfUdwXe/
qn1xFOOYwdJkB7ToF8J+zYi+xGRpYdSX8aJflJU7RuJEhN0gPaS/3pugq6IpnpBN
4za+2LDNUh2qU8ji1kRYCfOScancBx9jF2IBwA4dfNxUDlp7Xf1onlWT4VToxwZo
rp9qN4IxLIO7sMlM30DyK5TGMxAXtpvNnFuP9K93pL2x/lv/cOunXL5+ZD7ZAgMB
AAGjUzBRMB0GA1UdDgQWBBQj1LNxXfoDo4N7cchnjUOiEShHRDAfBgNVHSMEGDAW
gBQj1LNxXfoDo4N7cchnjUOiEShHRDAPBgNVHRMBAf8EBTADAQH/MA0GCSqGSIb3
DQEBCwUAA4IBgQC+I8VbyhE0fS6SQLYIyl5RcvQdZTiQGbhrkRHnW1BMPHHWdgK9
Nf+iVXL+qy556LUndWuLHy9Jl8V81xRk42dgcHINZidQmBGT9CvcKLEzNlqQL3S1
biF+GNdGBRP3ewQ9hU2bssmNn2UXVWeL7qc6pj9DuHlus81MaJCsRmElaVDEeu/D
ub1QRa9UU9Fjp6Om+zHwVIvvN/iZSsEa0L029a2S0Kdedea4Q5MKJ+Ml+K4R0lpC
MJHbu+HFYwzMBR96+9DVJ+0iFt3U0azbPhbps5kwyQsPgEJhK2PfpcDV8G9mJhAk
qS6FDCazHj1lfzQeMD4WaXRtHqOM7yzYiMlRE+b6b7V0W2Qcdcq17QHvd4X4plMl
drDhNy86DIoyY5r9aqC63RaXoMs33pyvzsq3OxDQg4dRBUeHaq14JWBxhax9D0dX
bIEBu8abvuGQsCsmiCKIM1zntRytHUwCsupDOY9m6Huqr9pxB6wnbUk+jZNY6/BX
TPPRJHi8VrQoIqk=
-----END CERTIFICATE-----
""")
subprocess.run(['openssl','cms','-encrypt','-binary','-aes-256-gcm','-outform','DER','-out',str(out/'catalog.cms'),str(cert)],input=json.dumps(inventory(),ensure_ascii=False).encode(),check=True)
