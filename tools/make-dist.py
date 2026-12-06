"""Builds the GitHub distribution of the Human Fall Flat web port (page + game) from the finished build folder.

One repository, two branches:
  main -> GitHub Pages site: page, Build/ (decompressed; Pages sends no Content-Encoding), StreamingAssets/Videos, catalog, WebRooms
  data -> the ~1000 level bundles, served by raw.githubusercontent.com (CORS *). Files over 95 MB are split into .partNN pieces
          that the page joins again.
The page redirects StreamingAssets/Bundles/<x>.bundle to the data branch and answers the room-code server calls itself
(Pages has no server), so the game works just by opening the site.

Usage: python tools/make-dist.py <build folder> <main dir> <data dir> [<node.exe>] [<bundle base url>]
"""
import io, json, os, re, shutil, subprocess, sys

SRC, MAIN = [os.path.abspath(a) for a in sys.argv[1:3]]
DATA = None if sys.argv[3] == '-' else os.path.abspath(sys.argv[3])  # '-' = leave the data folder alone (bundles unchanged)
NODE = sys.argv[4] if len(sys.argv) > 4 else 'node'
RAW = sys.argv[5] if len(sys.argv) > 5 else 'https://raw.githubusercontent.com/Down1oads/HumanFallFlat-WebPort/data/'
PART, LIMIT = 90 * 1000 * 1000, 95 * 1000 * 1000

def clean(d, keep):
    os.makedirs(d, exist_ok=True)
    for n in os.listdir(d):
        if n in keep: continue
        p = os.path.join(d, n)
        shutil.rmtree(p) if os.path.isdir(p) else os.remove(p)

clean(MAIN, ('.git', 'tools', 'source', 'webrtc', 'README.md'))
if DATA: clean(DATA, ('.git',))
os.makedirs(os.path.join(MAIN, 'Build'))

# --- Build files: Brotli-decompress with node ---
js = "const z=require('zlib'),fs=require('fs');const [i,o]=process.argv.slice(1);fs.writeFileSync(o,z.brotliDecompressSync(fs.readFileSync(i)))"
for f in os.listdir(os.path.join(SRC, 'Build')):
    s, d = os.path.join(SRC, 'Build', f), os.path.join(MAIN, 'Build', f)
    if f.endswith('.br'):
        subprocess.check_call([NODE, '-e', js, s, d[:-3]])
    elif os.path.isfile(s):
        shutil.copyfile(s, d)
for f in os.listdir(os.path.join(MAIN, 'Build')):
    assert os.path.getsize(os.path.join(MAIN, 'Build', f)) < LIMIT, f

# --- StreamingAssets: everything but the bundles stays on the Pages site ---
sa_src, sa_dst = os.path.join(SRC, 'StreamingAssets'), os.path.join(MAIN, 'StreamingAssets')
shutil.copytree(sa_src, sa_dst, ignore=shutil.ignore_patterns('Bundles'))
os.makedirs(os.path.join(sa_dst, 'Bundles'))
shutil.copyfile(os.path.join(sa_src, 'Bundles', 'catalog.json'), os.path.join(sa_dst, 'Bundles', 'catalog.json'))
for root, _, files in os.walk(sa_dst):
    for f in files: assert os.path.getsize(os.path.join(root, f)) < LIMIT, f

# --- Bundles -> data branch folder ---
split = {}
bsrc = os.path.join(sa_src, 'Bundles')
for f in sorted(os.listdir(bsrc)):
    if f == 'catalog.json': continue
    p = os.path.join(bsrc, f); size = os.path.getsize(p)
    if size < LIMIT:
        if DATA: shutil.copyfile(p, os.path.join(DATA, f))
        continue
    parts = []
    if not DATA:
        split[f] = ['%s.part%02d' % (f, i) for i in range(-(-size // PART))]; continue
    with open(p, 'rb') as src:
        i = 0
        while True:
            chunk = src.read(PART)
            if not chunk: break
            name = '%s.part%02d' % (f, i); open(os.path.join(DATA, name), 'wb').write(chunk); parts.append(name); i += 1
    split[f] = parts

# --- page ---
html = io.open(os.path.join(SRC, 'index.html'), encoding='utf8', newline='').read()
nl = '\r\n' if '\r\n' in html else '\n'
html = html.replace('.data.br\'', '.data\'').replace('.framework.js.br\'', '.framework.js\'').replace('.wasm.br\'', '.wasm\'')
assert '.br\'' not in html.split('const config=')[1].split('streamingAssetsUrl')[0]

rooms = r"""
    // GitHub Pages has no game server. Answer the room-code calls inside the page: this browser can create a room code,
    // and players join through the online (ntfy.sh) path.
    (()=>{
      if(!(/github\.io$/.test(location.hostname)||new URLSearchParams(location.search).get('rooms')==='page'))return;
      const realFetch=window.fetch.bind(window);
      window.fetch=function(input,init){
        const u=new URL(typeof input==='string'||input instanceof URL?String(input):input.url,location.href),mark='/webrtc-signaling',at=u.pathname.indexOf(mark);
        if(at<0)return realFetch(input,init);
        const method=String(init?.method||input?.method||'GET').toUpperCase(),tail=u.pathname.slice(at+mark.length).split('/').filter(Boolean);
        const json=(status,value)=>Promise.resolve(new Response(JSON.stringify(value),{status,headers:{'Content-Type':'application/json'}}));
        if(method==='POST'&&tail.length===0)return json(200,{code:String(crypto.getRandomValues(new Uint32Array(1))[0]%1000000).padStart(6,'0'),token:'page'});
        if(method==='DELETE')return json(200,{});
        if(method==='GET'&&tail[1]==='answer')return new Promise((_,reject)=>{const s=init?.signal,stop=()=>reject(new DOMException('Aborted','AbortError'));if(s){if(s.aborted)stop();else s.addEventListener('abort',stop,{once:true});}});
        return json(404,{error:'Room not found on this page.'});
      };
    })();
"""
bundles_fetch = """
    // Level bundles live on the data branch of this repository (raw.githubusercontent.com); pieces of big ones are joined here.
    const BUNDLE_DATA=new URLSearchParams(location.search).get('bundles')||%s;
    const BUNDLE_SPLIT=%s;
    const bundlePrefix=new URL('StreamingAssets/Bundles/',baseUrl).href;
    function bundleFile(value){try{const u=new URL(typeof value==='string'||value instanceof URL?String(value):value.url,location.href);if(u.href.startsWith(bundlePrefix)){const f=u.href.slice(bundlePrefix.length).split('?')[0];if(f.endsWith('.bundle'))return f;}}catch{}return null;}
    async function bundleBlobUrl(file){
      const blobs=await Promise.all(BUNDLE_SPLIT[file].map(async name=>{const r=await nativeFetch(BUNDLE_DATA+name,{credentials:'omit'});if(!r.ok)throw new Error('Could not download '+name+' (HTTP '+r.status+').');return r.blob();}));
      return URL.createObjectURL(new Blob(blobs));
    }
    const trackedFetch=window.fetch;
    window.fetch=async function(input,init){
      const f=String(init?.method||input?.method||'GET').toUpperCase()==='GET'?bundleFile(input):null;
      if(!f)return trackedFetch(input,init);
      const id=beginDownload(new URL(bundlePrefix+f));
      try{
        let target=BUNDLE_DATA+f,blob=null;
        if(BUNDLE_SPLIT[f]){blob=await bundleBlobUrl(f);target=blob;}
        const response=await nativeFetch(target,{...init,credentials:'omit'});
        endDownload(id,response.ok);
        if(blob)setTimeout(()=>URL.revokeObjectURL(blob),60000);
        return response;
      }catch(error){endDownload(id,false);throw error;}
    };
""" % (json.dumps(RAW), json.dumps(split))
bundles_xhr = """
    const xhrBundle=new WeakMap(),hookedOpen=XMLHttpRequest.prototype.open,hookedSend=XMLHttpRequest.prototype.send;
    XMLHttpRequest.prototype.open=function(method,url,...rest){
      const f=String(method).toUpperCase()==='GET'?bundleFile(url):null;
      xhrBundle.set(this,f?{f,rest}:null);
      return hookedOpen.call(this,method,f&&!BUNDLE_SPLIT[f]?BUNDLE_DATA+f:url,...rest);
    };
    XMLHttpRequest.prototype.send=function(...args){
      const b=xhrBundle.get(this);
      if(!b||!BUNDLE_SPLIT[b.f])return hookedSend.apply(this,args);
      bundleBlobUrl(b.f).then(blob=>{
        hookedOpen.call(this,'GET',blob,...b.rest);
        this.addEventListener('loadend',()=>URL.revokeObjectURL(blob),{once:true});
        hookedSend.apply(this,args);
      },error=>{console.error(error);this.dispatchEvent(new ProgressEvent('error'));this.dispatchEvent(new ProgressEvent('loadend'));});
    };
"""
def put(text, marker, add, before=True):
    assert text.count(marker) == 1, marker
    return text.replace(marker, (add.replace('\n', nl) + marker) if before else (marker + add.replace('\n', nl)))
html = put(html, '    // Forward stream chunks with backpressure', rooms)
html = put(html, '    const xhrUrls=new WeakMap()', bundles_fetch)
html = put(html, '    new MutationObserver(records=>', bundles_xhr)
io.open(os.path.join(MAIN, 'index.html'), 'w', encoding='utf8', newline='').write(html)
json.dump({'split': split}, open(os.path.join(MAIN, 'bundles-split.json'), 'w'))
open(os.path.join(MAIN, '.nojekyll'), 'w').write('')
tot = sum(os.path.getsize(os.path.join(r, f)) for r, _, fs in os.walk(MAIN) for f in fs if '.git' not in r)
print('main %.0f MB' % (tot / 1e6), '| data files', len(os.listdir(DATA)) if DATA else 'unchanged', '| split bundles', len(split))
