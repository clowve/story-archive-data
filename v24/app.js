const MANIFEST_URL = "./archive-manifest-v2_4.json";
const ANNO_KEY = "joyceArchiveV2Annotations";
const MAX_RESULTS = 300;
const MAX_SHARD_CACHE = 2;

let manifest = null;
let vaultKey = null;
let annotations = loadAnnotations();
let shardCache = new Map(); // id -> payload
let shardLRU = [];
let currentResults = new Map(); // key -> message for currently shown results
let childrenIndex = new Map(); // rebuilt parent -> child keys from authoritative prev pointers
let navIndexBuilt = false;
let readerKey = null;
let searchSerial = 0;
let lastSearchRan = false;

const $ = id => document.getElementById(id);

function loadAnnotations(){
  try{
    const x = JSON.parse(localStorage.getItem(ANNO_KEY) || "{}");
    return (x && typeof x === "object" && !Array.isArray(x)) ? x : {};
  }catch{return {};}
}
function saveAnnotations(){ localStorage.setItem(ANNO_KEY, JSON.stringify(annotations)); }
function getAnno(key){ return annotations[key] || {status:"unmarked",saved:false,note:""}; }
function ensureAnno(key){
  if(!annotations[key]) annotations[key] = {status:"unmarked",saved:false,note:""};
  return annotations[key];
}
function toast(msg){
  const t=$("toast"); t.textContent=msg; t.style.display="block";
  clearTimeout(toast._t); toast._t=setTimeout(()=>t.style.display="none",1700);
}
const esc=s=>(s??"").replace(/[&<>"']/g,c=>({"&":"&amp;","<":"&lt;",">":"&gt;",'"':"&quot;","'":"&#39;"}[c]));
const rxEsc=s=>s.replace(/[.*+?^${}()|[\]\\]/g,"\\$&");
const wordChar=c=>!!c && (/[A-Za-z0-9_]/.test(c) || c.toLocaleUpperCase()!==c.toLocaleLowerCase());
function exactPositions(text,query){
  const src=String(text||""), qsrc=String(query||"");
  const low=src.toLocaleLowerCase(), q=qsrc.toLocaleLowerCase();
  if(!q)return[];
  const out=[]; let from=0;
  const needsLeft=wordChar(qsrc[0]), needsRight=wordChar(qsrc[qsrc.length-1]);
  while(from<=low.length-q.length){
    const i=low.indexOf(q,from); if(i<0)break;
    const left=i>0?src[i-1]:"", right=i+qsrc.length<src.length?src[i+qsrc.length]:"";
    if((!needsLeft||!wordChar(left)) && (!needsRight||!wordChar(right)))out.push(i);
    from=i+Math.max(1,q.length);
  } return out;
}
function findExact(text,query){const p=exactPositions(text,query);return p.length?p[0]:-1;}
function renderInlineMarkdown(raw){
  let s=esc(raw??""); const stash=[];
  const put=html=>{const k="@@MD"+stash.length+"@@";stash.push(html);return k;};
  s=s.replace(/`([^`\n]+)`/g,(_,x)=>put("<code>"+x+"</code>"));
  s=s.replace(/\[([^\]]+)\]\((https?:\/\/[^\s)]+)\)/gi,(_,label,url)=>put('<a href="'+esc(url)+'" target="_blank" rel="noopener noreferrer">'+label+"</a>"));
  s=s.replace(/\*\*([^*\n]+)\*\*/g,"<strong>$1</strong>");
  s=s.replace(/__([^_\n]+)__/g,"<strong>$1</strong>");
  s=s.replace(/(^|[^*])\*([^*\n]+)\*/g,"$1<em>$2</em>");
  s=s.replace(/(^|[^_])_([^_\n]+)_/g,"$1<em>$2</em>");
  s=s.replace(/~~([^~\n]+)~~/g,"<del>$1</del>");
  stash.forEach((html,i)=>{s=s.replace("@@MD"+i+"@@",html);}); return s;
}
function renderMarkdownSafe(raw,{compact=false}={}){
  const lines=String(raw??"").replace(/\r\n?/g,"\n").split("\n");
  const out=[]; let para=[], list=null, quote=[], fence=false, code=[];
  const flushPara=()=>{if(para.length){out.push("<p>"+para.map(renderInlineMarkdown).join("<br>")+"</p>");para=[];}};
  const flushList=()=>{if(list){out.push("<"+list.tag+">"+list.items.map(x=>"<li>"+renderInlineMarkdown(x)+"</li>").join("")+"</"+list.tag+">");list=null;}};
  const flushQuote=()=>{if(quote.length){out.push("<blockquote>"+quote.map(renderInlineMarkdown).join("<br>")+"</blockquote>");quote=[];}};
  const flushAll=()=>{flushPara();flushList();flushQuote();};
  for(const line of lines){
    const fm=line.match(/^\s*```([^\s]*)\s*$/);
    if(fm){if(!fence){flushAll();fence=true;code=[];}else{out.push("<pre><code>"+esc(code.join("\n"))+"</code></pre>");fence=false;code=[];}continue;}
    if(fence){code.push(line);continue;}
    if(!line.trim()){flushAll();continue;}
    let m=line.match(/^(#{1,6})\s+(.+)$/);
    if(m){flushAll();const n=compact?Math.min(4,m[1].length+2):m[1].length;out.push("<h"+n+">"+renderInlineMarkdown(m[2])+"</h"+n+">");continue;}
    m=line.match(/^\s*>\s?(.*)$/); if(m){flushPara();flushList();quote.push(m[1]);continue;} else flushQuote();
    m=line.match(/^\s*[-+*]\s+(.+)$/); if(m){flushPara();if(!list||list.tag!=="ul"){flushList();list={tag:"ul",items:[]};}list.items.push(m[1]);continue;}
    m=line.match(/^\s*\d+[.)]\s+(.+)$/); if(m){flushPara();if(!list||list.tag!=="ol"){flushList();list={tag:"ol",items:[]};}list.items.push(m[1]);continue;}
    flushList(); if(/^\s*(---+|___+|\*\*\*+)\s*$/.test(line)){flushPara();out.push("<hr>");continue;}
    para.push(line);
  }
  if(fence)out.push("<pre><code>"+esc(code.join("\n"))+"</code></pre>"); flushAll(); return out.join("");
}
function highlightHtml(html,query,mode){
  if(!query.trim())return html;
  const terms=(mode==="exact"||mode==="contains")?[query.trim()]:query.trim().split(/\s+/).filter(Boolean);
  return html.split(/(<[^>]+>)/g).map(part=>{
    if(part.startsWith("<"))return part; let s=part;
    for(const term of terms.slice(0,16).sort((a,b)=>b.length-a.length)){
      if(!term)continue;
      if(mode==="exact"){const pos=exactPositions(s,term);if(!pos.length)continue;let out="",last=0;for(const i of pos){out+=s.slice(last,i)+"<mark>"+s.slice(i,i+term.length)+"</mark>";last=i+term.length;}s=out+s.slice(last);}
      else{s=s.replace(new RegExp(rxEsc(term),"gi"),m=>"<mark>"+m+"</mark>");}
    } return s;
  }).join("");
}
function dateStartEpoch(v){if(!v)return null;const d=new Date(v+"T00:00:00");return Number.isFinite(d.getTime())?d.getTime()/1000:null;}
function dateEndEpoch(v){if(!v)return null;const d=new Date(v+"T00:00:00");if(!Number.isFinite(d.getTime()))return null;d.setDate(d.getDate()+1);return d.getTime()/1000;}
const fmtDate=t=>{
  if(!t)return"unknown date";
  try{return new Date(t*1000).toLocaleString([], {year:"numeric",month:"short",day:"numeric",hour:"2-digit",minute:"2-digit"});}
  catch{return"unknown date";}
};
const sleep0=()=>new Promise(r=>setTimeout(r,0));

function b64urlToBytes(s){
  s=s.replace(/-/g,"+").replace(/_/g,"/");
  while(s.length%4)s+="=";
  const bin=atob(s), out=new Uint8Array(bin.length);
  for(let i=0;i<bin.length;i++)out[i]=bin.charCodeAt(i);
  return out;
}
async function sha256Hex(bytes){
  const digest=new Uint8Array(await crypto.subtle.digest("SHA-256",bytes));
  return Array.from(digest,b=>b.toString(16).padStart(2,"0")).join("");
}
async function deriveKey(pass,salt,iterations){
  const material=await crypto.subtle.importKey("raw",new TextEncoder().encode(pass),"PBKDF2",false,["deriveKey"]);
  return crypto.subtle.deriveKey(
    {name:"PBKDF2",salt,iterations,hash:"SHA-256"},
    material,
    {name:"AES-GCM",length:256},
    false,
    ["decrypt"]
  );
}
async function verifyPassphrase(key){
  const iv=b64urlToBytes(manifest.verifier.iv_b64);
  const cipher=b64urlToBytes(manifest.verifier.cipher_b64);
  try{
    const plain=await crypto.subtle.decrypt({name:"AES-GCM",iv},key,cipher);
    return new TextDecoder().decode(plain)==="JOYARCH2-OK";
  }catch{return false;}
}
function setLoadStatus(msg,bad=false){
  const el=$("loadStatus"); el.textContent=msg; el.style.color=bad?"var(--noncanon)":"var(--muted)";
}
function setStatus(msg){ $("status").textContent=msg; }

async function unlockArchive(){
  const passEl=$("vaultPass"), btn=$("unlockBtn");
  let pass=passEl.value;
  if(!pass){setLoadStatus("Enter the vault passphrase first.",true);passEl.focus();return;}
  btn.disabled=true;
  try{
    if(!crypto?.subtle) throw new Error("This browser does not provide Web Crypto.");
    if(!("DecompressionStream" in window)) throw new Error("This browser does not support gzip decompression. Use a current Safari, Chrome, or Edge.");
    setLoadStatus("Reading v2.4 archive manifest…");
    const r=await fetch(MANIFEST_URL,{cache:"no-cache",referrerPolicy:"no-referrer"});
    if(!r.ok) throw new Error(`Could not read v2.4 manifest (${r.status}).`);
    manifest=await r.json();
    if(manifest.format!=="JOYARCH2-encrypted-shards" || !Array.isArray(manifest.shards) || !manifest.shards.length)
      throw new Error("The v2.4 manifest is not in the expected format.");

    setLoadStatus("Deriving vault key locally…");
    const salt=b64urlToBytes(manifest.kdf.salt_b64);
    const variants=[];
    const addVariant=v=>{ if(typeof v==="string" && !variants.includes(v)) variants.push(v); };
    addVariant(pass);
    addVariant(pass.trim());
    try{ addVariant(pass.normalize("NFC")); addVariant(pass.trim().normalize("NFC")); }catch{}
    try{ addVariant(pass.normalize("NFKC")); addVariant(pass.trim().normalize("NFKC")); }catch{}
    let matchedVariant=-1;
    for(let i=0;i<variants.length;i++){
      const candidate=await deriveKey(variants[i],salt,manifest.kdf.iterations);
      if(await verifyPassphrase(candidate)){ vaultKey=candidate; matchedVariant=i; break; }
    }
    pass="";
    if(!vaultKey) throw new Error("That vault passphrase did not unlock this archive.");
    passEl.value="";
    if(matchedVariant>0) toast("Vault unlocked after correcting invisible whitespace / text normalization.");

    $("loading").remove();
    $("app").hidden=false;
    renderStats();
    setStatus(`${manifest.stats.total_unique_messages.toLocaleString()} unique searchable generations ready. Searches decrypt one small shard at a time.`);
    $("q").focus();
  }catch(e){
    vaultKey=null;
    setLoadStatus(String(e?.message||e),true);
    btn.disabled=false;
    passEl.focus();
  }
}
function renderStats(){
  const s=manifest.stats||{};
  $("stats").innerHTML=`
    <div class="stat"><b>${(s.current_unique_messages||0).toLocaleString()}</b><span>current-account generations</span></div>
    <div class="stat"><b>${(s.legacy_unique_messages||0).toLocaleString()}</b><span>legacy-account generations</span></div>
    <div class="stat"><b>${((s.current_conversations||0)+(s.legacy_conversations||0)).toLocaleString()}</b><span>conversations total</span></div>
    <div class="stat"><b>${(s.messages_with_multiple_contexts||0).toLocaleString()}</b><span>messages shared across branch chats</span></div>`;
}

function fnv1a32(str){
  const bytes=new TextEncoder().encode(str);
  let h=0x811c9dc5;
  for(const b of bytes){
    h ^= b;
    h = Math.imul(h,0x01000193) >>> 0;
  }
  return h >>> 0;
}
function shardIdForKey(key){ return fnv1a32(key) % manifest.shard_count; }

function touchShard(id,payload){
  if(shardCache.has(id)) shardCache.delete(id);
  shardCache.set(id,payload);
  shardLRU=shardLRU.filter(x=>x!==id);
  shardLRU.push(id);
  while(shardLRU.length>MAX_SHARD_CACHE){
    const evict=shardLRU.shift();
    shardCache.delete(evict);
  }
}
async function loadShard(id,{cache=true,verify=true}={}){
  if(cache && shardCache.has(id)){
    const p=shardCache.get(id); touchShard(id,p); return p;
  }
  const sm=manifest.shards.find(x=>x.id===id);
  if(!sm)throw new Error(`Shard ${id} is missing from the manifest.`);
  const r=await fetch("./"+encodeURIComponent(sm.name),{cache:"default",referrerPolicy:"no-referrer"});
  if(!r.ok) throw new Error(`Could not download archive shard ${id+1} (${r.status}).`);
  const cipher=new Uint8Array(await r.arrayBuffer());
  if(cipher.length!==sm.ciphertext_bytes) throw new Error(`Shard ${id+1} has an unexpected size.`);
  if(verify){
    const hash=await sha256Hex(cipher);
    if(hash!==sm.sha256_ciphertext) throw new Error(`Shard ${id+1} failed its integrity check.`);
  }
  const iv=b64urlToBytes(sm.iv_b64);
  let gz;
  try{ gz=new Uint8Array(await crypto.subtle.decrypt({name:"AES-GCM",iv},vaultKey,cipher)); }
  catch{ throw new Error(`Shard ${id+1} could not be decrypted.`); }
  if(gz.length!==sm.plaintext_gzip_bytes || gz[0]!==0x1f || gz[1]!==0x8b)
    throw new Error(`Shard ${id+1} decrypted to unexpected data.`);
  const stream=new Blob([gz]).stream().pipeThrough(new DecompressionStream("gzip"));
  const text=await new Response(stream).text();
  gz.fill(0);
  const payload=JSON.parse(text);
  if(payload.format!=="JOYARCH2-shard" || payload.shard!==id || !Array.isArray(payload.messages))
    throw new Error(`Shard ${id+1} payload is invalid.`);
  if(cache)touchShard(id,payload);
  return payload;
}
async function getMessage(key){
  if(currentResults.has(key))return currentResults.get(key);
  const sid=shardIdForKey(key);
  const p=await loadShard(sid,{cache:true});
  return p.messages.find(m=>m.key===key)||null;
}
async function getMessages(keys){
  const out=[];
  const missing=new Map();
  for(const key of keys){
    if(!key)continue;
    if(currentResults.has(key)){out.push(currentResults.get(key));continue;}
    const sid=shardIdForKey(key);
    if(!missing.has(sid))missing.set(sid,[]);
    missing.get(sid).push(key);
  }
  for(const [sid,need] of missing){
    const p=await loadShard(sid,{cache:true});
    const want=new Set(need);
    for(const m of p.messages)if(want.has(m.key))out.push(m);
  }
  const map=new Map(out.map(m=>[m.key,m]));
  return keys.map(k=>map.get(k)).filter(Boolean);
}

function normalizeNear(s){
  return(s||"").toLowerCase().normalize("NFKD").replace(/[’‘]/g,"'").replace(/[“”]/g,'"')
    .replace(/[^a-z0-9]+/g," ").replace(/\s+/g," ").trim();
}
function matchMessage(m,query,mode){
  const text=m.text||"";
  if(!query)return{ok:true,idx:0,len:0};
  if(mode==="exact"){
    const idx=findExact(text,query);
    return{ok:idx>=0,idx,len:query.length};
  }
  if(mode==="contains"){
    const idx=text.toLocaleLowerCase().indexOf(query.toLocaleLowerCase());
    return{ok:idx>=0,idx,len:query.length};
  }
  if(mode==="loose"){
    const words=query.trim().split(/\s+/).filter(Boolean);
    const positions=words.map(w=>findExact(text,w));
    if(positions.some(i=>i<0))return{ok:false,idx:-1,len:0};
    const idx=Math.min(...positions);
    return{ok:true,idx:Math.max(0,idx),len:query.length};
  }
  const nt=normalizeNear(text), nq=normalizeNear(query);
  if(!nq)return{ok:true,idx:0,len:0};
  let pos=nt.indexOf(nq);
  if(pos>=0){
    const approx=text.toLowerCase().indexOf(query.toLowerCase().split(/\s+/)[0]||"");
    return{ok:true,idx:Math.max(0,approx),len:query.length};
  }
  const words=nq.split(" ").filter(Boolean);
  if(words.length<2)return{ok:false,idx:-1,len:0};
  let last=-1;
  for(const w of words){
    const p=nt.indexOf(w,last+1);
    if(p<0)return{ok:false,idx:-1,len:0};
    if(last>=0 && p-last>220)return{ok:false,idx:-1,len:0};
    last=p;
  }
  return{ok:true,idx:Math.max(0,text.toLowerCase().indexOf(words[0])),len:query.length};
}
function isCurrent(m){
  if(Array.isArray(m.contexts)&&m.contexts.length)return m.contexts.some(c=>!!c.active);
  return !!m.active;
}
function isAlternate(m){
  if(Array.isArray(m.contexts)&&m.contexts.length)return m.contexts.some(c=>!c.active);
  return !m.active;
}
function nextKeysFor(m){
  if(!m)return[];
  return navIndexBuilt ? (childrenIndex.get(m.key)||[]) : (m.next||[]);
}

function passesFilters(m,opt){
  if(opt.account && m.account!==opt.account)return false;
  if(opt.role && m.role!==opt.role)return false;
  if(opt.fromEpoch!=null && (m.time==null || m.time<opt.fromEpoch))return false;
  if(opt.toEpoch!=null && (m.time==null || m.time>=opt.toEpoch))return false;
  if(!opt.recaps && m.type==="reasoning_recap")return false;
  if(opt.tf && !(m.title||"").toLowerCase().includes(opt.tf))return false;
  if(opt.branch==="current"&&!isCurrent(m))return false;
  if(opt.branch==="alternate"&&!isAlternate(m))return false;
  const a=getAnno(m.key), st=a.status||"unmarked";
  if(opt.continuity && st!==opt.continuity)return false;
  if(opt.savedOnly && !a.saved)return false;
  return true;
}
function compactMatch(m,mi){ return {m,mi}; }
function keepBest(arr,item,order){
  arr.push(item);
  if(arr.length>600){
    arr.sort((a,b)=>order==="oldest"?(a.m.time||0)-(b.m.time||0):(b.m.time||0)-(a.m.time||0));
    arr.length=MAX_RESULTS;
  }
}
async function runSearch(){
  if(!manifest||!vaultKey)return;
  const serial=++searchSerial;
  const query=$("q").value.trim();
  const opt={
    account:$("account").value,
    continuity:$("continuity").value,
    branch:$("branch").value,
    role:$("role").value,
    mode:$("mode").value,
    order:$("sortOrder").value,
    savedOnly:$("savedOnly").checked,
    recaps:$("includeRecaps").checked,
    tf:$("titleFilter").value.trim().toLowerCase(),
    fromEpoch:dateStartEpoch($("dateFrom").value),
    toEpoch:dateEndEpoch($("dateTo").value)
  };
  if(!query && !opt.tf && !opt.savedOnly && !opt.continuity && !opt.account && !opt.role && !opt.branch && opt.fromEpoch==null && opt.toEpoch==null){
    setStatus(`${manifest.stats.total_unique_messages.toLocaleString()} unique searchable generations ready. Enter a search or filter.`);
    $("results").innerHTML="";
    currentResults.clear();
    return;
  }

  $("searchBtn").disabled=true;
  currentResults.clear();
  $("results").innerHTML="";
  let total=0, best=[];
  const navBuild = navIndexBuilt ? null : new Map();
  try{
    for(let i=0;i<manifest.shards.length;i++){
      if(serial!==searchSerial)return;
      setStatus(`Searching shard ${i+1} of ${manifest.shards.length}…`);
      let p=await loadShard(manifest.shards[i].id,{cache:false});
      for(const m of p.messages){
        if(navBuild && m.prev){
          if(!navBuild.has(m.prev))navBuild.set(m.prev,[]);
          navBuild.get(m.prev).push({key:m.key,time:m.time||0});
        }
        if(!passesFilters(m,opt))continue;
        const mi=query?matchMessage(m,query,opt.mode):{ok:true,idx:0,len:0};
        if(!mi.ok)continue;
        total++;
        keepBest(best,compactMatch(m,mi),opt.order);
      }
      p=null;
      await sleep0();
    }
    if(navBuild){
      const rebuilt=new Map();
      for(const [parent,items] of navBuild.entries()){
        items.sort((a,b)=>a.time-b.time);
        rebuilt.set(parent,items.map(x=>x.key));
      }
      childrenIndex=rebuilt;
      navIndexBuilt=true;
    }
    best.sort((a,b)=>opt.order==="oldest"?(a.m.time||0)-(b.m.time||0):(b.m.time||0)-(a.m.time||0));
    if(best.length>MAX_RESULTS)best.length=MAX_RESULTS;
    for(const x of best)currentResults.set(x.m.key,x.m);
    $("results").innerHTML=best.map(x=>renderCard(x.m,query,opt.mode,x.mi)).join("");
    setStatus(total>MAX_RESULTS
      ?`Showing first ${MAX_RESULTS} of ${total.toLocaleString()} matches · ${opt.order==="oldest"?"oldest":"newest"} first.`
      :`${total.toLocaleString()} match${total===1?"":"es"} · ${opt.order==="oldest"?"oldest":"newest"} first.`);
    lastSearchRan=true;
  }catch(e){
    setStatus("Search failed: "+String(e?.message||e));
  }finally{
    if(serial===searchSerial)$("searchBtn").disabled=false;
  }
}
function rerunIfSearched(){ if(lastSearchRan)runSearch(); }

function snippetFor(text,idx,len){
  if(idx<0)idx=0;
  const start=Math.max(0,idx-280),end=Math.min(text.length,idx+Math.max(len,1)+500);
  return(start?"…":"")+text.slice(start,end)+(end<text.length?"…":"");
}
function highlight(s,query,mode){
  let out=esc(s);
  if(!query.trim())return out;
  let terms=mode==="exact"?[query.trim()]:query.trim().split(/\s+/).filter(Boolean);
  terms.sort((a,b)=>b.length-a.length);
  for(const term of terms.slice(0,16)){
    if(!term)continue;
    out=out.replace(new RegExp(rxEsc(esc(term)),"gi"),m=>`<mark>${m}</mark>`);
  }
  return out;
}
function continuityBadge(status){
  if(!status||status==="unmarked")return"";
  const label=status==="noncanon"?"NON-CANON":status.toUpperCase();
  return`<span class="badge ${status}">${label}</span>`;
}
function sourceBadge(m){ return`<span class="badge ${m.account}">${m.account==="current"?"CURRENT":"LEGACY"}</span>`; }
function cssKey(k){return k.replace(/[^a-zA-Z0-9_-]/g,"_");}
function branchBadge(m){
  const cur=isCurrent(m), alt=isAlternate(m);
  if(cur&&alt)return`<span class="badge alt">SHARED BRANCH HISTORY</span>`;
  return cur?`<span class="badge">CURRENT BRANCH</span>`:`<span class="badge alt">ALT / EDITED BRANCH</span>`;
}
function renderCard(m,query,mode,mi){
  const a=getAnno(m.key), snip=snippetFor(m.text||"",mi.idx,mi.len);
  const recap=m.type==="reasoning_recap"?`<span class="badge">REASONING RECAP</span>`:"";
  const saved=a.saved?`<span class="badge saved">SAVED</span>`:"";
  const note=a.note?`<div class="notePreview">Note: ${esc(a.note.slice(0,180))}${a.note.length>180?"…":""}</div>`:"";
  const chatUrl=m.account==="current"&&m.conversation_id?`https://chatgpt.com/c/${encodeURIComponent(m.conversation_id)}`:"";
  return`<article class="card ${a.saved?"saved":""}" id="card-${cssKey(m.key)}">
    <div class="cardHead"><div>
      <div class="title">${esc(m.title||"Untitled")}</div>
      <div class="meta">${fmtDate(m.time)} · ${esc(m.role)} ${m.model?"· "+esc(m.model):""}</div>${note}
    </div><div class="badges">${sourceBadge(m)}${continuityBadge(a.status)}${saved}${branchBadge(m)}${recap}</div></div>
    <div class="snip">${highlightHtml(renderMarkdownSafe(snip,{compact:true}),query,mode)}</div>
    <div class="actions">
      <button class="primary" onclick="openReader('${m.key}')">Read branch →</button>
      <button onclick="toggleFull('${m.key}')">Full generation</button>
      <button onclick="toggleContext('${m.key}')">Nearby turns</button>
      <button onclick="toggleAnnot('${m.key}')">Classify / note</button>
      <button onclick="toggleSaved('${m.key}')">${a.saved?"★ Saved":"☆ Save passage"}</button>
      <button onclick="copyMsg('${m.key}')">Copy</button>
      ${chatUrl?`<a class="btn" target="_blank" rel="noopener" href="${chatUrl}">Open current ChatGPT chat</a>`:""}
    </div>
    <div class="full" id="full-${cssKey(m.key)}">${renderMarkdownSafe(m.text||"")}</div>
    <div class="context" id="ctx-${cssKey(m.key)}" data-loaded="0"></div>
    <div class="annot" id="annot-${cssKey(m.key)}">
      <div class="annot-grid">
        <div><div class="label">Continuity status</div>
          <select onchange="setStatusAnno('${m.key}',this.value)">
            <option value="unmarked" ${a.status==="unmarked"?"selected":""}>Unmarked</option>
            <option value="canon" ${a.status==="canon"?"selected":""}>Canon</option>
            <option value="reference" ${a.status==="reference"?"selected":""}>Reference</option>
            <option value="noncanon" ${a.status==="noncanon"?"selected":""}>Non-canon</option>
          </select>
        </div>
        <div><div class="label">Private archive note</div>
          <textarea id="note-${cssKey(m.key)}" placeholder="Why this matters, what survived into canon, voice notes…">${esc(a.note||"")}</textarea>
          <div class="row"><button onclick="saveNote('${m.key}')">Save note</button></div>
        </div>
      </div>
    </div>
  </article>`;
}
window.toggleFull=k=>{const e=$("full-"+cssKey(k));e.style.display=e.style.display==="block"?"none":"block";};
window.toggleAnnot=k=>{const e=$("annot-"+cssKey(k));e.style.display=e.style.display==="block"?"none":"block";};
window.copyMsg=async k=>{const m=await getMessage(k);if(m){await navigator.clipboard.writeText(m.text||"");toast("Copied generation");}};
window.toggleSaved=k=>{
  const a=ensureAnno(k);a.saved=!a.saved;saveAnnotations();toast(a.saved?"Passage saved":"Passage unsaved");
  if(lastSearchRan)runSearch(); if(readerKey===k)renderReader();
};
window.setStatusAnno=(k,v)=>{const a=ensureAnno(k);a.status=v;saveAnnotations();toast("Continuity status saved");if(lastSearchRan)runSearch();if(readerKey===k)renderReader();};
window.saveNote=k=>{const e=$("note-"+cssKey(k));if(!e)return;const a=ensureAnno(k);a.note=e.value;saveAnnotations();toast("Note saved");};

window.toggleContext=async k=>{
  const e=$("ctx-"+cssKey(k));
  if(e.style.display==="block"){e.style.display="none";return;}
  e.style.display="block";
  if(e.dataset.loaded==="1")return;
  e.textContent="Loading nearby turns…";
  try{
    const m=await getMessage(k);
    const keys=[];
    if(m?.prev)keys.push(m.prev);
    keys.push(k);
    for(const n of nextKeysFor(m).slice(0,3))keys.push(n);
    const msgs=await getMessages(keys);
    const map=new Map(msgs.map(x=>[x.key,x]));
    e.innerHTML=keys.map(key=>{
      const x=map.get(key);if(!x)return"";
      return`<div class="ctx ${key===k?"match":""}">
        <div class="who">${x.account==="current"?"CURRENT":"LEGACY"} · ${esc(x.role)} · ${fmtDate(x.time)} ${key===k?"· MATCH":""}</div>
        <div class="body">${renderMarkdownSafe(x.text||"",{compact:true})}</div></div>`;
    }).join("");
    e.dataset.loaded="1";
  }catch(err){e.textContent="Could not load nearby turns: "+String(err?.message||err);}
};

async function renderReader(){
  if(!readerKey)return;
  const body=$("readerBody");
  body.innerHTML=`<div class="readerMessage"><div class="readerText">Loading generation…</div></div>`;
  try{
    const m=await getMessage(readerKey);if(!m)throw new Error("Generation not found.");
    const a=getAnno(m.key);
    $("readerTitle").textContent=m.title||"Untitled";
    $("readerMeta").textContent=`${m.account==="current"?"CURRENT":"LEGACY"} · ${fmtDate(m.time)}`;
    const kids=nextKeysFor(m);
    let sibs=[];
    if(m.prev){
      const p=await getMessage(m.prev);
      sibs=nextKeysFor(p).filter(Boolean);
    }
    const idx=sibs.indexOf(m.key);
    const versionBar=sibs.length>1?`<div class="versionBar">
      <span class="label">Sibling versions: ${idx+1} of ${sibs.length}</span>
      <button ${idx<=0?"disabled":""} onclick="openReader('${sibs[Math.max(0,idx-1)]}')">‹ Earlier version</button>
      <button ${idx>=sibs.length-1?"disabled":""} onclick="openReader('${sibs[Math.min(sibs.length-1,idx+1)]}')">Later version ›</button>
    </div>`:"";
    let choices="";
    if(kids.length>1){
      const km=await getMessages(kids);
      const map=new Map(km.map(x=>[x.key,x]));
      choices=`<div class="branchChoices"><div style="font-weight:700;margin-bottom:4px">This turn has ${kids.length} continuations</div>
        <div style="color:var(--muted);font-size:12px;margin-bottom:8px">Choose the path you want to follow.</div>
        ${kids.map((key,i)=>{const x=map.get(key);return x?`<button class="choice" onclick="openReader('${key}')">
          <small>Continuation ${i+1} · ${esc(x.role)} · ${fmtDate(x.time)} ${isCurrent(x)?"· current branch":"· alternate branch"}</small>
          <div class="preview">${esc((x.text||"").replace(/\s+/g," ").slice(0,170))}${(x.text||"").length>170?"…":""}</div></button>`:"";}).join("")}
      </div>`;
    }
    body.innerHTML=`<div class="readerMessage">
      <div class="readerHeader"><div><div class="readerWho">${m.role==="user"?"JOYCE":"ASSISTANT"}</div>
      <div class="meta">${fmtDate(m.time)} ${m.model?"· "+esc(m.model):""}</div></div>
      <div class="badges">${sourceBadge(m)}${continuityBadge(a.status)}${a.saved?'<span class="badge saved">SAVED</span>':""}${branchBadge(m)}</div></div>
      <div class="readerText">${renderMarkdownSafe(m.text||"")}</div>
      <div class="readerNote">${versionBar}
        <div class="readerAnnot">
          <div><label>Continuity</label><select id="readerStatus" onchange="readerSetStatus(this.value)">
            <option value="unmarked" ${a.status==="unmarked"?"selected":""}>Unmarked</option>
            <option value="canon" ${a.status==="canon"?"selected":""}>Canon</option>
            <option value="reference" ${a.status==="reference"?"selected":""}>Reference</option>
            <option value="noncanon" ${a.status==="noncanon"?"selected":""}>Non-canon</option>
          </select><div class="row"><button onclick="readerToggleSaved()">${a.saved?"★ Saved":"☆ Save passage"}</button></div></div>
          <div><label>Archive note</label><textarea id="readerNoteText">${esc(a.note||"")}</textarea>
          <div class="row"><button onclick="readerSaveNote()">Save note</button></div></div>
        </div>${choices}
      </div></div>`;
    $("readerPrev").disabled=!m.prev;
    $("readerNext").disabled=kids.length!==1;
    $("readerNext").textContent=kids.length>1?"Choose continuation ↓":"Next →";
    $("readerPosition").textContent=sibs.length>1?`Version ${idx+1} of ${sibs.length}`:"";
    body.scrollTop=0;
  }catch(e){
    body.innerHTML=`<div class="readerMessage"><div class="readerText">Could not load this generation: ${esc(String(e?.message||e))}</div></div>`;
  }
}
window.openReader=k=>{readerKey=k;$("reader").style.display="block";document.body.style.overflow="hidden";renderReader();};
window.closeReader=()=>{$("reader").style.display="none";document.body.style.overflow="";readerKey=null;};
window.readerPrev=async()=>{const m=await getMessage(readerKey);if(m?.prev)openReader(m.prev);};
window.readerNext=async()=>{const m=await getMessage(readerKey);const kids=nextKeysFor(m);if(kids.length===1)openReader(kids[0]);else if(kids.length>1)document.querySelector(".branchChoices")?.scrollIntoView({behavior:"smooth",block:"center"});};
window.readerSetStatus=v=>{const a=ensureAnno(readerKey);a.status=v;saveAnnotations();toast("Continuity status saved");renderReader();};
window.readerToggleSaved=()=>{const a=ensureAnno(readerKey);a.saved=!a.saved;saveAnnotations();toast(a.saved?"Passage saved":"Passage unsaved");renderReader();};
window.readerSaveNote=()=>{const a=ensureAnno(readerKey);a.note=$("readerNoteText").value;saveAnnotations();toast("Note saved");renderReader();};
window.closeHelp=()=>$("helpModal").style.display="none";

document.addEventListener("keydown",e=>{
  if($("reader").style.display!=="block")return;
  if(e.key==="Escape")closeReader();
  if(e.key==="ArrowLeft" && !["TEXTAREA","INPUT","SELECT"].includes(document.activeElement.tagName))readerPrev();
  if(e.key==="ArrowRight" && !["TEXTAREA","INPUT","SELECT"].includes(document.activeElement.tagName))readerNext();
});

function boot(){
  $("unlockBtn").addEventListener("click",unlockArchive);
  $("vaultPass").addEventListener("keydown",e=>{if(e.key==="Enter")unlockArchive();});
  $("showVaultPass").addEventListener("change",e=>$("vaultPass").type=e.target.checked?"text":"password");
  $("searchBtn").addEventListener("click",runSearch);
  $("q").addEventListener("keydown",e=>{if(e.key==="Enter"){e.preventDefault();runSearch();}});
  $("titleFilter").addEventListener("keydown",e=>{if(e.key==="Enter"){e.preventDefault();runSearch();}});
  ["account","continuity","branch","role","mode","sortOrder","savedOnly","includeRecaps","dateFrom","dateTo"].forEach(id=>$(id).addEventListener("change",()=>{ if(lastSearchRan) $("status").textContent="Filters changed — tap Search archive to refresh results."; }));
  $("helpBtn").addEventListener("click",()=>$("helpModal").style.display="flex");
  $("helpModal").addEventListener("click",e=>{if(e.target.id==="helpModal")closeHelp();});
  $("exportBtn").addEventListener("click",()=>{
    const data={format:"joyce-chat-archive-annotations",version:2,exported_at:new Date().toISOString(),annotations};
    const blob=new Blob([JSON.stringify(data,null,2)],{type:"application/json"}),url=URL.createObjectURL(blob),a=document.createElement("a");
    a.href=url;a.download=`joyce-archive-annotations-${new Date().toISOString().slice(0,10)}.json`;document.body.appendChild(a);a.click();a.remove();URL.revokeObjectURL(url);toast("Annotations exported");
  });
  $("importBtn").addEventListener("click",()=>$("importFile").click());
  $("importFile").addEventListener("change",async e=>{
    const file=e.target.files?.[0];if(!file)return;
    try{
      const data=JSON.parse(await file.text()), incoming=data.annotations||data;
      if(!incoming||typeof incoming!=="object"||Array.isArray(incoming))throw new Error("Invalid annotation file");
      let merged=0;
      for(const[k,v]of Object.entries(incoming)){
        if(!v||typeof v!=="object")continue;
        const cur=ensureAnno(k);
        if(v.status&&["unmarked","canon","reference","noncanon"].includes(v.status))cur.status=v.status;
        if(typeof v.saved==="boolean")cur.saved=v.saved;
        if(typeof v.note==="string")cur.note=v.note;
        merged++;
      }
      saveAnnotations();toast(`Imported ${merged} annotation record${merged===1?"":"s"}`);
      if(lastSearchRan)runSearch();
    }catch(err){alert("Couldn't import this annotation file: "+err);}
    e.target.value="";
  });
}
boot();
