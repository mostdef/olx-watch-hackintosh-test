// Self-contained export of the approval archive: a folder (and optional ZIP) with static HTML + photos + JSON/CSV that opens by double click.
import { copyFileSync, existsSync, mkdirSync, readFileSync, writeFileSync, readdirSync } from 'node:fs';
import { execFileSync } from 'node:child_process';
import { join } from 'node:path';
import { ARCHIVE_DIR, EXPORT_DIR, PHOTO_DIR, type DB } from './db.ts';
import { archivedPhotos, archiveDir, buildSnapshot } from './archive.ts';

const stamp = (d = new Date()) => d.toISOString().slice(0, 16).replace(/[-:]/g, '').replace('T', '-');
const csvCell = (v: unknown) => { const s = v == null ? '' : String(v); return /[",\n;]/.test(s) ? `"${s.replace(/"/g, '""')}"` : s; };

export async function exportArchive(db: DB, o: { itemId?: number; outRoot?: string; zip?: boolean; now?: Date } = {}) {
  const root = o.outRoot ?? EXPORT_DIR; const itemName = o.itemId ? ((db.prepare('SELECT name FROM items WHERE id=?').get(o.itemId) as any)?.name ?? `item-${o.itemId}`) : 'all';
  const slug = itemName.toLowerCase().normalize('NFD').replace(/[̀-ͯ]/g, '').replace(/[^a-z0-9]+/g, '-').replace(/^-|-$/g, '') || 'items';
  const dir = join(root, `olx-watch-${slug}-${stamp(o.now)}`); mkdirSync(join(dir, 'photos'), { recursive: true });
  const ids = (db.prepare(`SELECT DISTINCT oi.offer_id AS id FROM offer_items oi WHERE oi.status='approved' ${o.itemId ? 'AND oi.item_id=?' : ''} ORDER BY oi.decided_at DESC`).all(...(o.itemId ? [o.itemId] : [])) as { id: string }[]).map((r) => r.id);
  const offers: any[] = []; let photoCount = 0;
  for (const id of ids) {
    const snap = buildSnapshot(db, id); if (!snap) continue;
    const photos: string[] = []; const arch = archivedPhotos(id);
    mkdirSync(join(dir, 'photos', id), { recursive: true });
    if (arch.length) for (const f of arch) { copyFileSync(`${archiveDir(id)}/photos/${f}`, join(dir, 'photos', id, f)); photos.push(`photos/${id}/${f}`); }
    else { const pd = `${PHOTO_DIR}/${id}`; if (existsSync(pd)) for (const f of readdirSync(pd).filter((x) => /\.(jpg|png|webp)$/.test(x))) { copyFileSync(`${pd}/${f}`, join(dir, 'photos', id, f)); photos.push(`photos/${id}/${f}`); } }
    photoCount += photos.length;
    const prices = snap.price_history.filter((h: any) => h.price != null); const last = prices.at(-1)?.price ?? snap.offer.price, first = prices[0]?.price ?? null;
    const gone = snap.items.every((l: any) => l.removed_at);
    offers.push({ ...snap, photos, last_price: last, first_price: first, gone, gone_at: gone ? snap.items.map((l: any) => l.removed_at).sort().at(-1) : null });
  }
  const data = { exported_at: new Date().toISOString(), scope: itemName, count: offers.length, offers };
  writeFileSync(join(dir, 'data.json'), JSON.stringify(data, null, 1));
  writeFileSync(join(dir, 'data.js'), 'window.OLXW_DATA = ' + JSON.stringify(data) + ';\n');
  const cols = ['id', 'title', 'item', 'location', 'year', 'first_price', 'last_price', 'currency', 'gone', 'first_seen', 'last_seen', 'url'];
  writeFileSync(join(dir, 'offers.csv'), '﻿' + [cols.join(',')].concat(offers.map((x) => [x.offer.id, x.offer.title, x.items.map((l: any) => l.item_name).join(' / '), x.offer.location, x.offer.year, x.first_price, x.last_price, x.offer.currency, x.gone ? 'gone' : 'active', x.offer.first_seen, x.offer.last_seen, x.offer.url].map(csvCell).join(','))).join('\n'));
  writeFileSync(join(dir, 'index.html'), VIEWER_HTML);
  writeFileSync(join(dir, 'README.txt'), `olx·watch export (${itemName}) — ${offers.length} offers, ${photoCount} photos.\nOpen index.html in any browser (no server needed). data.json / offers.csv hold the raw data.\n`);
  let zip: string | null = null;
  if (o.zip) { try { zip = `${dir}.zip`; execFileSync('/usr/bin/zip', ['-qr', zip, '.'], { cwd: dir }); } catch { zip = null; } }
  return { dir, zip, offers: offers.length, photos: photoCount, index: join(dir, 'index.html') };
}
void ARCHIVE_DIR; void readFileSync;

const VIEWER_HTML = `<!doctype html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>olx·watch export</title>
<style>:root{color-scheme:dark}*{box-sizing:border-box}body{margin:0;background:#070a10;color:#e6ecf7;font:14px/1.5 -apple-system,system-ui,sans-serif}header{position:sticky;top:0;background:rgba(7,10,16,.92);backdrop-filter:blur(10px);border-bottom:1px solid #1c2536;padding:10px 14px;display:flex;gap:10px;flex-wrap:wrap;align-items:center}h1{font-size:17px;margin:0 8px 0 0;color:#5ee0ff}input,select{background:#0a0f18;color:inherit;border:1px solid #26334a;border-radius:8px;padding:7px 10px;font:inherit}main{padding:14px;display:grid;grid-template-columns:repeat(auto-fill,minmax(220px,1fr));gap:12px}
.c{background:#0d121b;border:1px solid #1c2536;border-radius:14px;overflow:hidden;cursor:pointer}.c:hover{border-color:#5ee0ff}.c img{width:100%;aspect-ratio:4/3;object-fit:cover;display:block;background:#0a0f18}.c div{padding:10px 12px}.c b{display:block;font:600 16px ui-monospace,monospace}.t{font-weight:600;display:-webkit-box;-webkit-line-clamp:2;-webkit-box-orient:vertical;overflow:hidden;min-height:2.6em}.m{color:#8393ad;font-size:12px}.g{color:#ffc46b}
dialog{background:#0d121b;color:inherit;border:1px solid #26334a;border-radius:16px;width:min(900px,96vw);max-height:92vh;overflow:auto;padding:0}dialog::backdrop{background:#000a}.d{padding:16px}.gal{display:flex;gap:8px;overflow:auto;padding-bottom:8px}.gal img{height:240px;border-radius:10px;cursor:zoom-in}.big{position:fixed;inset:0;background:#000;z-index:9;display:flex;align-items:center;justify-content:center}.big img{max-width:100%;max-height:100%}svg{width:100%;height:150px;background:#0a0f18;border-radius:10px}pre{white-space:pre-wrap;color:#c3cde0}button{background:#12303f;color:#5ee0ff;border:1px solid #2a7a96;border-radius:8px;padding:7px 12px;font:inherit;cursor:pointer}a{color:#5ee0ff}</style></head><body>
<header><h1>olx·watch</h1><input id="q" placeholder="Search…" type="search"><select id="it"><option value="">All items</option></select><select id="st"><option value="">Active + gone</option><option value="active">Active</option><option value="gone">Gone from OLX</option></select><select id="so"><option value="new">Newest</option><option value="price">Price ↑</option><option value="last">Price ↓</option></select><span id="n" class="m"></span></header>
<main id="g"></main><dialog id="d"></dialog><script src="data.js"></script><script>
var D=window.OLXW_DATA,$=function(s){return document.querySelector(s)},esc=function(s){return String(s==null?'':s).replace(/[&<>"]/g,function(c){return{'&':'&amp;','<':'&lt;','>':'&gt;','"':'&quot;'}[c]})};
var items={};D.offers.forEach(function(o){o.items.forEach(function(l){items[l.item_name]=1})});Object.keys(items).sort().forEach(function(n){$('#it').insertAdjacentHTML('beforeend','<option>'+esc(n)+'</option>')});
var zl=function(v){return v==null?'—':Math.round(v).toLocaleString('pl-PL')+' zł'};
function draw(){var q=$('#q').value.toLowerCase(),it=$('#it').value,st=$('#st').value,so=$('#so').value;var r=D.offers.filter(function(o){return(!q||(o.offer.title+' '+o.offer.description+' '+o.offer.location).toLowerCase().indexOf(q)>=0)&&(!it||o.items.some(function(l){return l.item_name===it}))&&(!st||(st==='gone')===o.gone)});
if(so==='price')r.sort(function(a,b){return(a.last_price==null)-(b.last_price==null)||a.last_price-b.last_price});else if(so==='last')r.sort(function(a,b){return(b.last_price||0)-(a.last_price||0)});
$('#n').textContent=r.length+' offers';$('#g').innerHTML=r.map(function(o){var ch=o.first_price&&o.last_price&&o.first_price!==o.last_price?((o.last_price/o.first_price-1)*100).toFixed(1)+'%':'';return'<div class="c" data-id="'+esc(o.offer.id)+'">'+(o.photos[0]?'<img loading="lazy" src="'+esc(o.photos[0])+'">':'<img>')+'<div><div class="t">'+esc(o.offer.title)+'</div><b>'+zl(o.last_price)+'</b><div class="m">'+esc(o.items.map(function(l){return l.item_name}).join(' / '))+(ch?' · '+ch:'')+(o.gone?' · <span class="g">gone '+esc((o.gone_at||'').slice(0,10))+'</span>':'')+'</div></div></div>'}).join('')}
function chart(h){h=h.filter(function(x){return x.price!=null});if(h.length<1)return'';var t0=Date.parse(h[0].t),t1=Date.parse(h[h.length-1].t),lo=Math.min.apply(0,h.map(function(x){return x.price})),hi=Math.max.apply(0,h.map(function(x){return x.price}));if(hi===lo){hi+=1;lo-=1}if(!(t1>t0))t1=t0+1;var p='',py=0;h.forEach(function(x,i){var X=10+((Date.parse(x.t)-t0)/(t1-t0))*480,Y=135-((x.price-lo)/(hi-lo))*115;p+=i?'L'+X+','+py+'L'+X+','+Y:'M'+X+','+Y;py=Y});return'<svg viewBox="0 0 500 150"><path d="'+p+'" fill="none" stroke="#5ee0ff" stroke-width="2"/><text x="10" y="14" fill="#8393ad" font-size="11">'+zl(hi)+'</text><text x="10" y="148" fill="#8393ad" font-size="11">'+zl(lo)+'</text></svg>'}
$('#g').onclick=function(e){var c=e.target.closest('.c');if(!c)return;var o=D.offers.filter(function(x){return x.offer.id===c.dataset.id})[0],f=o.offer;$('#d').innerHTML='<div class="d"><div style="display:flex;justify-content:space-between;gap:10px"><h2 style="margin:0">'+esc(f.title)+'</h2><button onclick="$(\\'#d\\').close()">Close</button></div><p class="m">'+esc(f.location||'')+' · '+esc(f.seller_type||'')+(f.year?' · '+f.year:'')+' · first seen '+esc(f.first_seen.slice(0,10))+(o.gone?' · <span class="g">gone from OLX '+esc((o.gone_at||'').slice(0,10))+'</span>':'')+'</p><div class="gal">'+o.photos.map(function(p){return'<img src="'+esc(p)+'" onclick="big(this.src)">'}).join('')+'</div><h3>'+zl(o.last_price)+(o.first_price&&o.first_price!==o.last_price?' <span class="m">(first '+zl(o.first_price)+')</span>':'')+'</h3>'+chart(o.price_history)+'<h3>Description</h3><pre>'+esc(f.description)+'</pre><p><a href="'+esc(f.url)+'" target="_blank" rel="noopener">Original listing on OLX</a> <span class="m">(may no longer exist — this is your saved copy)</span></p></div>';$('#d').showModal()};
function big(s){var b=document.createElement('div');b.className='big';b.innerHTML='<img src="'+s+'">';b.onclick=function(){b.remove()};document.body.appendChild(b)}
['#q','#it','#st','#so'].forEach(function(s){$(s).oninput=draw});draw();</script></body></html>`;
