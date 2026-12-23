import './setup-env.js';
import {test} from 'node:test';
import assert from 'node:assert/strict';
import vm from 'node:vm';
import {createDashboardModel} from '../src/dashboard-model.js';
import {exportDashboardBase} from '../src/dashboard-base.js';
import {ClotDatabase} from '../src/db.js';
import {fixtureRaw,defaultState,row,freshTracking} from './helpers/dashboard-fixture.js';
const m=createDashboardModel(), items=fixtureRaw().map(x=>m.summarize(x));
test('union keeps retailer identity and prefers liked over scan in either order',()=>{
 const dup=m.summarize({...fixtureRaw()[2],src:'4910all',L:[row(70)]});
 for(const seq of [[...items,dup],[dup,...items]]) {
 const merged=m.mergeSummaries([],seq);assert.equal(merged.length,5);
 assert.equal(merged.find(x=>x.k==='4910:1').my,90);
 }
 assert.equal(m.resolveKey('1'),'musinsa:1');
});
test('facets exclude only their own dimension',()=>{
 let r=m.queryCatalog(items,defaultState);
 assert.deepEqual(r.sources,{all:5,musinsa:2,'4910':3});
 assert.deepEqual(r.quick,{all:5,lowest:3,drop:2,onsale:4,out:1});
 r=m.queryCatalog(items,{...defaultState,q:'나이키',filter:'lowest'});
 assert.deepEqual(r.items.map(x=>x.k),['4910:1']);
 assert.deepEqual(r.sources,{all:1,musinsa:0,'4910':1});
 assert.deepEqual(r.quick,{all:3,lowest:1,drop:1,onsale:3,out:0});
});
test('crossed facets match independent fixture predicates',()=>{
 for(const src of ['all','musinsa','4910']) for(const filter of ['all','lowest','drop','onsale','out'])
 for(const cat of ['all','top','shoes','outer']) for(const brands of [[],['나이키'],['나이키','gu']])
 for(const q of ['','나이키','absent']) {
 const s={...defaultState,src,filter,cat,brandKeys:brands,q};
 const accepts=(x,skip)=> (skip==='src'||src==='all'||x.src===src)&&
 (skip==='cat'||cat==='all'||x.c===cat)&&(skip==='brand'||!brands.length||brands.includes(x.brandKey))&&
 (skip==='filter'||filter==='all'||(filter==='lowest'?x.isLow:filter==='drop'?x.dropAmt>0:filter==='out'?x.isOut:!x.isOut))&&
 (!q||x.b.toLowerCase().includes(q));
 const r=m.queryCatalog(items,s);
 assert.equal(r.total,items.filter(x=>accepts(x)).length);
 assert.equal(r.quick.all,items.filter(x=>accepts(x,'filter')).length);
 assert.equal(r.sources.all,items.filter(x=>accepts(x,'src')).length);
 for(const b of r.brands) assert.equal(b.count,items.filter(x=>accepts(x,'brand')&&x.brandKey===b.key).length);
 }
});
test('price bases, no history, zero and brand normalization survive summaries',()=>{
 assert.equal(m.summarize({...fixtureRaw()[3],L:[row(100,'a','A'),row(80,'b','B')]}).dropAmt,0);
 assert.equal(items[3].isLow,false);
 assert.equal(m.summarize({...fixtureRaw()[0],L:[]}).my,null);
 assert.equal(m.summarize({...fixtureRaw()[0],L:[row(0)]}).my,0);
 assert.equal(m.brandKey('  나이키  '),m.brandKey('나이키'.normalize('NFD')));
 for(const sort of ['category','rate','priceAsc','priceDesc','dropAmt','brand','new'])
 assert.equal(m.queryCatalog(items,{...defaultState,sort}).total,5);
});
test('legacy state and serialized factory work without free variables',()=>{
 assert.equal(m.restoreState({src:'4910all',sort:'coupon'}).src,'4910');
 assert.equal(m.restoreState({src:'invalid',sort:'invalid'}).sort,'dropAmt');
 const factory=vm.runInNewContext('('+createDashboardModel.toString()+')()');
 assert.equal(factory.resolveKey('3'),'musinsa:3');
});
test('sorts order actual prices, categories and ties without mutating input',()=>{
 const want={
 category:['musinsa:2','4910:3','4910:4','4910:1','musinsa:1'],
 rate:['4910:4','musinsa:2','4910:1','musinsa:1','4910:3'],
 priceAsc:['4910:4','musinsa:2','4910:1','musinsa:1','4910:3'],
 priceDesc:['4910:3','musinsa:1','4910:1','4910:4','musinsa:2'],
 dropAmt:['musinsa:2','4910:1','4910:4','musinsa:1','4910:3'],
 brand:['4910:1','musinsa:1','4910:3','musinsa:2','4910:4'],
 new:['4910:4','4910:3','musinsa:2','4910:1','musinsa:1']};
 const before=JSON.stringify(items);
 for(const [sort,keys] of Object.entries(want))assert.deepEqual(m.queryCatalog(items,{...defaultState,sort}).items.map(x=>x.k),keys);
 assert.equal(JSON.stringify(items),before);
 const missing=m.summarize({...fixtureRaw()[0],n:99,L:[]});
 for(const sort of ['priceAsc','priceDesc'])assert.equal(m.queryCatalog([...items,missing],{...defaultState,sort,includeHistory:true}).items.at(-1).k,'musinsa:99');
});

test('dropAmt defaults preserve saved and legacy sorts',()=>{
 const state=m.restoreState();
 assert.equal(state.src,'all');assert.equal(state.filter,'all');
 assert.deepEqual(m.queryCatalog(items,state).items.map(x=>x.k),['musinsa:2','4910:1','4910:4','musinsa:1','4910:3']);
 for(const sort of ['rate','priceAsc','priceDesc','brand','new','category','dropAmt'])assert.equal(m.restoreState({sort}).sort,sort);
 assert.equal(m.restoreState({sort:'coupon'}).sort,'priceAsc');
 assert.equal(m.restoreState({sort:'couponRate'}).sort,'rate');
 assert.equal(m.restoreState({src:'4910all'}).src,'4910');
});
test('freshWindow matches refresh at every boundary',()=>{
 const H=3600e3,base=Date.parse('2026-10-26T00:00:00Z');
 const x={my:90,priceBasis:null,tracking:freshTracking(90,null,{at:base})};
 const w=m.freshWindow(x);
 assert.deepEqual(w,{from:base-H,until:base-H+48*H});
 for(const t of [w.from-1,w.from,base,w.until,w.until+1])
  assert.equal(m.refresh({...x},{asOfMs:t}).fresh,t>=w.from&&t<=w.until);
 const late={...x,tracking:{...x.tracking,saleAt:new Date(base-30*H).toISOString()}};
 assert.deepEqual(m.freshWindow(late),{from:base-H,until:base-30*H+48*H});
 assert.equal(m.freshWindow({...x,my:80}),null);
 assert.equal(m.freshWindow({...x,tracking:{...x.tracking,status:'STOPPED'}}),null);
 assert.equal(m.freshWindow({...x,tracking:{...x.tracking,samples:[]}}),null);
 assert.equal(m.freshWindow({...x,priceBasis:'회원가'}),null); // sample basis is null
});

test('watched Musinsa lowMy isolates MUSINSA_ESTIMATED from historical MUSINSA_MY rows',()=>{
 const now=Date.parse('2026-12-23T10:00:00Z');
 const db=new ClotDatabase(':memory:');
 try {
  db.upsertItem({goods_no:5329359,goods_name:'아디다스',brand_name:'아디다스',url:'u1',source:'like',status:'ACTIVE'});
  db.recordPriceLog({goods_no:5329359,date:'2026-11-17',normal_price:100000,sale_price:95000,my_price:90000});
  db.recordPriceLog({goods_no:5329359,date:'2026-12-23',normal_price:100000,sale_price:95000,coupon_price:85500,my_price:null,estimated_my_price:95000});

  db.upsertItem({goods_no:6047897,goods_name:'폴로',brand_name:'폴로',url:'u2',source:'like',status:'ACTIVE'});
  db.recordPriceLog({goods_no:6047897,date:'2026-11-17',normal_price:100000,sale_price:95000,my_price:90000});
  db.recordPriceLog({goods_no:6047897,date:'2026-12-22',normal_price:100000,sale_price:95000,coupon_price:85500,my_price:null,estimated_my_price:85000});
  db.recordPriceLog({goods_no:6047897,date:'2026-12-23',normal_price:100000,sale_price:95000,coupon_price:80000,my_price:null,estimated_my_price:80000});

  db.upsertItem({goods_no:7000001,goods_name:'품절상품',brand_name:'브랜드',url:'u3',source:'like',status:'SOLDOUT'});
  db.recordPriceLog({goods_no:7000001,date:'2026-11-17',normal_price:100000,sale_price:95000,my_price:75000});
  db.recordPriceLog({goods_no:7000001,date:'2026-12-23',normal_price:100000,sale_price:95000,my_price:null,estimated_my_price:null,is_sold_out:1});

  const exported=[];
  exportDashboardBase(db,{sink:{add:x=>exported.push(x)}});

  const raw1=exported.find(x=>x.n===5329359);
  assert.equal(raw1.L[0][8],'MUSINSA_MY');
  assert.equal(raw1.L[1][8],'MUSINSA_ESTIMATED');
  const s1=m.summarize(raw1,{asOfMs:now});
  // Must NOT pull historical MUSINSA_MY 90,000 into MUSINSA_ESTIMATED lowMy
  assert.equal(s1.lowMy,95000);
  assert.equal(s1.lowDate,'2026-12-23');
  assert.equal(s1.isLow,false);
  assert.equal(s1.dropAmt,0);

  const raw2=exported.find(x=>x.n===6047897);
  const s2=m.summarize(raw2,{asOfMs:now});
  // Compares only within MUSINSA_ESTIMATED rows (85,000 -> 80,000)
  assert.equal(s2.lowMy,80000);
  assert.equal(s2.lowDate,'2026-12-23');

  const raw3=exported.find(x=>x.n===7000001);
  assert.equal(raw3.L[1][8],null);
  const s3=m.summarize(raw3,{asOfMs:now});
  // Sold-out latest row with null price/basis preserves historical lowMy
  assert.equal(s3.lowMy,75000);
 } finally {
  db.close();
 }
});
