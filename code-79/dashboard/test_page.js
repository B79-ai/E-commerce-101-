const { chromium } = require('playwright'); const fs=require('fs'); const S=process.argv[2];
(async()=>{
const csv=fs.readFileSync(S+'/stocks/prices.csv','utf8').trim().split('\n');const cols=csv[0].split(',');
const prices=csv.slice(1).map(l=>Object.fromEntries(l.split(',').map((v,i)=>[cols[i],v])));
const src={risk_metrics:JSON.parse(fs.readFileSync(S+'/quant/risk_metrics.json')).rows,risk_rolling:(()=>{const L=fs.readFileSync(S+'/quant/risk_rolling.csv','utf8').trim().split('\n');const h=L[0].split(',');return L.slice(1).map(l=>Object.fromEntries(l.split(',').map((v,i)=>[h[i],v])));})(),ai_meta:JSON.parse(fs.readFileSync(S+'/ai/ai_meta.json')),us_breadth:JSON.parse(fs.readFileSync(S+'/ai/us_breadth.json')),ai_bars:(()=>{const L=fs.readFileSync(S+'/ai/ai_bars.csv','utf8').trim().split('\n');const h=L[0].split(',');return L.slice(1).map(l=>Object.fromEntries(l.split(',').map((v,i)=>[h[i],v])));})(),map_markets:JSON.parse(fs.readFileSync(S+'/map/map_markets.json')),map_companies:JSON.parse(fs.readFileSync(S+'/map/map_companies.json')),sector_products:JSON.parse(fs.readFileSync(S+'/map/sector_products.json')),single_stock_funds:JSON.parse(fs.readFileSync(S+'/map/single_stock_funds.json')),btc_history:JSON.parse(fs.readFileSync(S+'/crypto/btc_history.json')),crypto:JSON.parse(fs.readFileSync(S+'/crypto/crypto.json')),index_products:JSON.parse(fs.readFileSync(S+'/stocks/index_products.json')),indices:JSON.parse(fs.readFileSync(S+'/stocks/indices.json')),instruments:JSON.parse(fs.readFileSync(S+'/stocks/instruments.json')),market:JSON.parse(fs.readFileSync(S+'/stocks/market.json')),top_companies:JSON.parse(fs.readFileSync(S+'/stocks/top_companies.json')),movers:JSON.parse(fs.readFileSync(S+'/stocks/movers.json')),stocks:JSON.parse(fs.readFileSync(S+'/stocks/stocks.json')),news:JSON.parse(fs.readFileSync(S+'/stocks/news.json')),prices};
const html=fs.readFileSync(S+'/stocks/index.html','utf8');
const d3=fs.readFileSync(S+'/harness/node_modules/d3/dist/d3.min.js','utf8');
const shim=`window.dash=(()=>{const src=${JSON.stringify(src)};const calcs={},draws={};
const data=id=>{if(src[id])return{status:'ok',data:src[id]};const c=calcs[id];return{status:"ok",data:c.fn(...c.inputs.map(i=>data(i).data))}};
return{data,calc:(id,o)=>calcs[id]=o,draw:(n,f)=>{if(f){draws[n]=f;return}document.querySelectorAll('[data-draw="'+n+'"]').forEach(el=>{try{draws[n](el)}catch(e){console.error('draw '+n+': '+e.stack)}})},colors:['#2563eb'],onData:f=>f(),params:()=>({}),setParams(){},run(){for(const n in draws)this.draw(n)}}})();`;
const css='--color-ok:#1a7f37;--color-bad:#c62828;--cds-chart-reference:#888;--cds-chart-muted:#ddd;--color-fg:#111;--color-fg-muted:#666;--color-bg:#fff;--color-panel:#fff;--color-border-line:#ddd;--cds-gap-sm:8px;--cds-gap-md:12px;--cds-gap-lg:20px;--cds-pad-lg:20px;--cds-radius:8px;--cds-font-size-caption:12px;--cds-font-size-body:14px;--cds-font-size-heading:17px;--cds-font-size-title:28px;--cds-text-secondary:#666;--cds-surface-popover:#fff;--cds-border:#ccc';
const b=await chromium.launch();
for(const w of [1200,800,400]){const p=await b.newPage({viewport:{width:w,height:900}});
p.on('console',m=>console.log(w,m.type(),m.text()));p.on('pageerror',e=>console.log(w,'PAGEERR',e.message));
await p.setContent('<html><body style="margin:0;font:14px sans-serif;padding:16px;'+css+'"><div id="dash-root">'+html.replace(/<script>[\s\S]*<\/script>/,'')+'</div></body></html>');
await p.addScriptTag({content:d3});await p.addScriptTag({content:shim});
await p.addScriptTag({content:html.match(/<script>([\s\S]*)<\/script>/)[1]});
await p.evaluate(()=>dash.run()); if(w===800){await p.click('[data-reg=Asia]');} await p.evaluate(()=>{window.srPick&&0;}); await p.evaluate(()=>{window.wmSel='gb:HSBC';dash.draw('wm-detail');dash.draw('wm-map');});

console.log(w,'scrollW',await p.evaluate(()=>document.documentElement.scrollWidth));
await p.screenshot({path:S+'/harness/st'+w+'.png',fullPage:true});await (await p.$('#risk')).screenshot({path:S+'/harness/wi'+w+'.png'});}
await b.close();})();
