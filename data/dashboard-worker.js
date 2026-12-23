const model=(function createDashboardModel() {
 const PRICE_TTL_MS=48*60*60*1000;
 const instant=value=>typeof value==='string'&&value.includes('T')?Date.parse(value):NaN;
 function priceSignalEligibility(tracking,{asOfMs=Date.now(),price,basis}={}) {
 const empty=state=>({trackingState:state,fresh:false,canLow:false,dropAmt:0});
 if(!tracking)return empty('UNKNOWN');
 if(tracking.status==='STOPPED')return empty('STOPPED');
 if(tracking.status==='RETAINED')return empty('RETAINED');
 if(tracking.status!=='ACTIVE')return empty('UNKNOWN');
 const samples=Array.isArray(tracking.samples)?tracking.samples:[],last=samples.at(-1),prev=samples.at(-2);
 const at=instant(last?.at),saleAt=instant(tracking.saleAt),age=asOfMs-at;
 if(!last||!Number.isFinite(at)||!Number.isFinite(saleAt)||last.price==null||last.price!==price||(basis&&last.basis!==basis))return empty('UNKNOWN');
 if(age<0||saleAt>asOfMs)return empty('UNKNOWN');
 if(age>PRICE_TTL_MS||asOfMs-saleAt>PRICE_TTL_MS)return empty('STALE');
 const distinct=prev&&prev.date!==last.date&&instant(prev.at)<at;
 const comparable=distinct&&prev.basis===last.basis&&at-instant(prev.at)<=PRICE_TTL_MS&&Number.isFinite(prev.price);
 return {trackingState:'CURRENT',fresh:true,canLow:!!distinct&&prev.basis===last.basis,dropAmt:comparable&&prev.price>price?prev.price-price:0};
 }
 // Every instant t where refresh(x,{asOfMs:t}).fresh holds lies in [from, until].
 function freshWindow(x) {
 const tracking=x.tracking,last=Array.isArray(tracking?.samples)?tracking.samples.at(-1):undefined;
 if(tracking?.status!=='ACTIVE'||!last)return null;
 const at=instant(last.at),saleAt=instant(tracking.saleAt);
 if(!Number.isFinite(at)||!Number.isFinite(saleAt)||last.price==null||last.price!==x.my||(x.priceBasis&&last.basis!==x.priceBasis))return null;
 const from=Math.max(at,saleAt),until=Math.min(at,saleAt)+PRICE_TTL_MS;
 return from<=until?{from,until}:null;
 }
 // Idempotent: keep the historical candidate separate from the expiring signal.
 function refresh(x,{asOfMs=Date.now()}={}) {
 const p=priceSignalEligibility(x.tracking,{asOfMs,price:x.my,basis:x.priceBasis});
 x.trackingState=p.trackingState;x.fresh=p.fresh;
 x.isLow=!!x.lowCandidate&&p.canLow&&p.fresh;
 x.dropAmt=p.fresh&&x.dropEligible?p.dropAmt:0;
 return x;
 }
 const brandKey=name=>String(name||'').normalize('NFC').trim().replace(/\s+/g,' ').toLowerCase();
 // Search normalization is deliberately independent of stable brand identity.
 const normalizeSearchText=value=>String(value??'').normalize('NFKC').toLowerCase().replace(/[^\p{L}\p{M}\p{N}]/gu,'');
 const searchTokens=value=>[...new Set(String(value??'').normalize('NFKC').toLowerCase().match(/[\p{L}\p{M}\p{N}]+/gu)||[])];
 const searchFields=item=>[item.b,item.m,item.g,item.n,...(Array.isArray(item.searchAliases)?item.searchAliases:[])].map(normalizeSearchText).filter(Boolean);
 const matchesSearch=(item,tokens)=>tokens.every(token=>(item._searchFields||searchFields(item)).some(field=>field.includes(token)));
 function parseSearchInput(input) {
 const value=String(input??'').normalize('NFKC').trim();
 const invalid=()=>({type:'invalid',message:'상품번호 또는 지원하는 무신사 상품 URL을 입력해 주세요'});
 const product=(source,digits)=>{
 const n=Number(digits);
 return /^\d+$/.test(digits)&&Number.isSafeInteger(n)&&n>0?{type:'product',key:source+':'+n}:invalid();
 };
 if(!value)return {type:'empty'};
 if(/^[+-]?\d+$/.test(value))return product('musinsa',value);
 const prefix=value.match(/^(musinsa|4910):(.*)$/i);
 if(prefix)return product(prefix[1].toLowerCase(),prefix[2]);
 if(/^www\./i.test(value)||/^[a-z][a-z\d+.-]*:/i.test(value)) {
 try {
 const url=new URL(value),match=url.pathname.match(/^\/products\/(\d+)\/?$/);
 if(!['http:','https:'].includes(url.protocol)||!['musinsa.com','www.musinsa.com','m.musinsa.com'].includes(url.hostname)||url.username||url.password||url.port||!match)return invalid();
 return product('musinsa',match[1]);
 }catch{return invalid();}
 }
 const tokens=searchTokens(value);
 return tokens.length?{type:'text',tokens}:invalid();
 }
 const itemKey=(source,id)=>(source==='musinsa'?'musinsa':'4910')+':'+String(id).split(':').pop();
 const resolveKey=value=>String(value).includes(':')?String(value):itemKey('musinsa',value);
 function summarize(raw,{kind=raw.kind||(raw.src==='musinsa'?'musinsa':raw.src==='4910all'?'scan':'liked'),detail={type:'inline'},asOfMs=Date.now()}={}) {
 const x={...raw,k:itemKey(raw.src,raw.n),src:raw.src==='musinsa'?'musinsa':'4910',kind,detail};
 delete x.L;
 for(const f of ["pointEstimate","pointDiscount","pointState","pointCheckedAt","pointMaxUseRate"])x[f]=raw[f]??null;
 x.searchAliases=[...new Set((Array.isArray(raw.searchAliases)?raw.searchAliases:[]).filter(v=>typeof v==='string').map(v=>v.trim()).filter(Boolean))];
 x.b=raw.b||raw.m||(x.src==='4910'?'4910':'무신사');
 x.c=['top','outer','bottom','shoes','bag'].includes(raw.c)?raw.c:'etc';
 x._searchFields=searchFields(x);x.brandKey=brandKey(x.b);x._hay=brandKey([x.b,x.m,x.g,x.n].join(' '));x._init=x.b.trim().charAt(0).toUpperCase();
 const L=raw.L||[];x.tracked=L.length>0;
 Object.assign(x,{rate:-1,dropAmt:0,isOut:x.s==='SOLDOUT',isLow:false,lowEligible:false,my:null,sale:null,normal:null,newbie:null,coupon:0,couponName:null,lowMy:null,lowDate:null});
 if(!L.length)return refresh(x,{asOfMs});
 const last=L.at(-1),prev=L.at(-2);
 Object.assign(x,{my:last[3],sale:last[2],normal:last[1],newbie:last[7]??null,isOut:last[4]===1||x.isOut,coupon:last[6]>0?last[6]:0,couponName:last[5],priceSource:last[8]??null,observedDate:last[0]});
 x.rate=x.normal&&x.my!=null?Math.round((1-x.my/x.normal)*100):0;
 let first=null,moved=false;
 for(const r of L) {
 if((x.src==='4910'||kind==='wide')&&r[5]!==last[5])continue;
 if(r[3]!=null&&(x.lowMy==null||r[3]<x.lowMy)){x.lowMy=r[3];x.lowDate=r[0];}
 if(r[3]!=null){if(first==null)first=r[3];else if(first!==r[3])moved=true;}
 }
 x.lowEligible=kind==='wide' ? moved&&x.priceSource==='DIRECT' : kind!=='scan'||moved;
 x.lowCandidate=x.lowMy!=null&&x.my!=null&&x.my<=x.lowMy&&x.lowEligible;
 x.priceBasis=raw.priceBasis||((kind==='wide'?x.priceSource:null)||last[5]);
 x.dropEligible=kind!=='wide'||x.priceSource==='DIRECT';
 return refresh(x,{asOfMs});
 }
 function mergeSummaries(base,scan) {
 const map=new Map();
 for(const x of [...base,...scan])if(!map.has(x.k)||x.kind==='liked')map.set(x.k,x);
 return [...map.values()];
 }
 function restoreState(saved={}) {
 const src=saved.src==='4910all'?'4910':saved.src;
 const sort=({coupon:'priceAsc',couponRate:'rate'})[saved.sort]||saved.sort;
 return {q:String(saved.q||''),src:['all','musinsa','4910'].includes(src)?src:'all',cat:['all','top','outer','bottom','shoes','bag','etc'].includes(saved.cat)?saved.cat:'all',brandKeys:Array.isArray(saved.brandKeys)?saved.brandKeys.map(brandKey):[],includeHistory:saved.includeHistory===true,filter:['all','lowest','drop','onsale','out'].includes(saved.filter)?saved.filter:'all',sort:['category','rate','priceAsc','priceDesc','dropAmt','brand','new'].includes(sort)?sort:'dropAmt'};
 }
 const quickMatch=(x,f)=>f==='all'||(f==='lowest'?x.isLow:f==='drop'?x.dropAmt>0:f==='out'?x.isOut:!x.isOut);
 function queryCatalog(items,input,{asOfMs=Date.now()}={}) {
 const s=restoreState(input),tokens=searchTokens(s.q),selected=new Set(s.brandKeys);
 const sources={all:0,musinsa:0,'4910':0},quick={all:0,lowest:0,drop:0,onsale:0,out:0},categories={all:0},brands=new Map(),result=[];
 for(const item of items){
 const x=refresh(item,{asOfMs});
 if(!s.includeHistory&&!x.fresh)continue;
 if(!brands.has(x.brandKey))brands.set(x.brandKey,{key:x.brandKey,label:x.b,count:0});
 if(s.q.trim()&&(!tokens.length||!matchesSearch(x,tokens)))continue;
 const src=s.src==='all'||x.src===s.src,cat=s.cat==='all'||x.c===s.cat,brand=!selected.size||selected.has(x.brandKey),filter=quickMatch(x,s.filter);
 if(cat&&brand&&filter){sources.all++;sources[x.src]++;}
 if(src&&brand&&filter){categories.all++;categories[x.c]=(categories[x.c]||0)+1;}
 if(src&&cat&&filter)brands.get(x.brandKey).count++;
 if(src&&cat&&brand){quick.all++;for(const f of ['lowest','drop','onsale','out'])if(quickMatch(x,f))quick[f]++;}
 if(src&&cat&&brand&&filter)result.push(x);
 }
 for(const key of selected)if(!brands.has(key))brands.set(key,{key,label:key,count:0});
 const catOrder={top:1,outer:2,bottom:3,shoes:4,bag:5,etc:9};
 const sorts={
 category:(a,b)=>catOrder[a.c]-catOrder[b.c]||b.rate-a.rate,
 rate:(a,b)=>b.rate-a.rate,
 priceAsc:(a,b)=>(a.my??Infinity)-(b.my??Infinity),
 priceDesc:(a,b)=>(b.my??-Infinity)-(a.my??-Infinity),
 dropAmt:(a,b)=>b.dropAmt-a.dropAmt||b.rate-a.rate,
 brand:(a,b)=>a.b.localeCompare(b.b,'ko')||String(a.g).localeCompare(String(b.g),'ko'),
 new:(a,b)=>(b.fs||'').localeCompare(a.fs||'')||b.n-a.n};
 result.sort((a,b)=>sorts[s.sort](a,b)||a.k.localeCompare(b.k));
 return {items:result,total:result.length,sources,quick,categories,brands:[...brands.values()].filter(b=>b.count>0||selected.has(b.key)).sort((a,b)=>b.count-a.count||a.label.localeCompare(b.label,'ko'))};
 }
 return {parseSearchInput,normalizeSearchText,searchFields,matchesSearch,itemKey,resolveKey,brandKey,summarize,mergeSummaries,queryCatalog,restoreState,refresh,freshWindow,priceSignalEligibility,PRICE_TTL_MS};
})();const index=(function createDashboardIndex(model) {
  const fields = [
    "k",
    "src",
    "kind",
    "n",
    "b",
    "m",
    "g",
    "c",
    "fs",
    "my",
    "sale",
    "normal",
    "newbie",
    "rate",
    "dropAmt",
    "isOut",
    "isLow",
    "lowEligible",
    "lowMy",
    "lowDate",
    "tracked",
    "priceSource",
    "observedDate",
    "card",
    "searchAliases",
    "pointEstimate", "pointDiscount", "pointState", "pointCheckedAt", "pointMaxUseRate",
    "tracking", "priceBasis", "lowCandidate", "dropEligible",
  ];
  function packIndex(items, { revision, id }) {
    const dictionaries = {};
    for (const f of ["src", "kind", "b", "m", "c", "priceSource", "card"])
      dictionaries[f] = [...new Set(items.map((x) => x[f] ?? null))];
    const maps = Object.fromEntries(
      Object.entries(dictionaries).map(([f, a]) => [
        f,
        new Map(a.map((x, i) => [x, i])),
      ]),
    );
    return {
      v: 2,
      revision,
      id,
      dictionaries,
      rows: items.map((x) =>
        fields.map((f) =>
          maps[f] ? maps[f].get(x[f] ?? null) : (x[f] ?? null),
        ),
      ),
    };
  }
  function unpackIndex(part) {
    if (part.v !== 2 || !Array.isArray(part.rows))
      throw Error("Invalid dashboard index");
    return part.rows.map((a) => {
      const x = {};
      fields.forEach((f, i) => {
        x[f] = part.dictionaries[f] ? part.dictionaries[f][a[i]] : a[i];
      });
      x.searchAliases = Array.isArray(x.searchAliases) ? x.searchAliases.filter(v => typeof v === "string" && v.trim()) : [];
      for (const f of ["pointEstimate","pointDiscount","pointState","pointCheckedAt","pointMaxUseRate"]) x[f] = x[f] ?? null;
      x._searchFields = model.searchFields(x);
      x.brandKey = model.brandKey(x.b);
      x._hay = model.brandKey([x.b, x.m, x.g, x.n].join(" "));
      return x;
    });
  }
  function createDashboardQueryEngine({ rows, loadCards }) {
    let serial = 0,
      current = null;
    const byKey = new Map(rows.map((x) => [x.k, x]));
    function requireResult(id) {
      if (!current || current.resultId !== id)
        throw Object.assign(Error("검색 결과가 변경되었습니다"), {
          code: "STALE_RESULT",
        });
      return current;
    }
    async function page(id, offset = 0, limit = 120) {
      const r = requireResult(id);
      offset = Math.max(0, offset);
      limit = Math.max(0, Math.min(120, limit));
      const items = (await loadCards(r.keys.slice(offset, offset + limit))).map(x=>model.refresh(x,{asOfMs:r.asOfMs}));
      requireResult(id);
      return {
        ...r.facets,
        requestId: r.requestId,
        resultId: id,
        items,
        offset,
        nextOffset:
          offset + items.length < r.keys.length ? offset + items.length : null,
      };
    }
    return {
      async query(state, requestId, asOfMs=Date.now()) {
        const q = model.queryCatalog(rows, state,{asOfMs}),
          { items, ...facets } = q;
        const resultId = ++serial;
        current = { resultId, requestId, asOfMs, facets, keys: items.map((x) => x.k) };
        return page(resultId, 0);
      },
      page,
      async lookup(key,asOfMs=Date.now()) {
        if (!byKey.has(key)) return null;
        const item=(await loadCards([key]))[0];return item?model.refresh(item,{asOfMs}):null;
      },
      async neighbor(id, key, delta) {
        const r = requireResult(id),
          i = r.keys.indexOf(key);
        if (i < 0) return null;
        const target = r.keys[i + delta];
        if (!target) return null;
        const card = (await loadCards([target]))[0] || null;
        requireResult(id);
        return card ? { ...model.refresh(card), _position: i + delta } : null;
      },
    };
  }
  return { packIndex, unpackIndex, createDashboardQueryEngine, refresh: model.refresh };
})(model);(function runDashboardWorker({ model, index, scope, transport }) {
  let enginePromise = null;
  const revisionAssets = new Map();
  async function loadAsset(ref) {
    if (!/^assets\/[a-z-]+-\d+\.js$/.test(ref.path))
      throw Error("잘못된 파일 경로");
    const response = await fetch(
      ref.path + "?v=" + encodeURIComponent(revisionAssets.get("revision")),
      { signal: AbortSignal.timeout(15000) },
    );
    if (!response.ok) throw Error("파일 요청 실패: " + response.status);
    const text = await response.text();
    (0, eval)(text);
    const payload = globalThis.__CLOT_ASSETS__?.[ref.id];
    delete globalThis.__CLOT_ASSETS__[ref.id];
    return { payload, bytes: new TextEncoder().encode(text).length };
  }
  onmessage = async ({ data }) => {
    const { requestId, method, args } = data;
    try {
      let result;
      if (method === "init") {
        const manifest = args[0];
        revisionAssets.set("revision", manifest.revision);
        enginePromise = transport({
          manifest,
          index,
          scope,
          loadAsset,
          onProgress: (p) => postMessage({ type: "progress", ...p }),
        });
        await enginePromise;
        result = true;
      } else {
        const engine = await enginePromise;
        if (
          !engine ||
          !["query", "page", "lookup", "neighbor", "cancelQuery"].includes(method)
        )
          throw Error("Unknown method");
        result = await engine[method](...args);
      }
      postMessage({ requestId, ok: true, result, error: null });
    } catch (error) {
      postMessage({
        requestId,
        ok: false,
        result: null,
        error: { code: error.code || "DATA_ERROR", message: error.message },
      });
    }
  };
})({model,index,scope:(function createDashboardScope() {
  const categories = ["all", "top", "outer", "bottom", "shoes", "bag", "etc"];
  // History rows cannot be fresh at or after asOfMs, so only a clock behind the build needs them by default.
  function selectParts(manifest, state = {}, { nowMs = Date.now() } = {}) {
    const history = state.includeHistory || nowMs < manifest.asOfMs;
    return manifest.indexParts.filter(
      (r) =>
        (!state.src || state.src === "all" || r.source === state.src) &&
        (!state.cat || state.cat === "all" || r.category === state.cat) &&
        (history || r.tier !== "history"),
    );
  }
  function facetCoverage(manifest, loadedIds, state, { nowMs = Date.now() } = {}) {
    const covered = (s) =>
      selectParts(manifest, s, { nowMs }).every((r) => loadedIds.has(r.id));
    return {
      sources: Object.fromEntries(
        ["all", "musinsa", "4910"].map((src) => [
          src,
          covered({ ...state, src }),
        ]),
      ),
      categories: Object.fromEntries(
        categories.map((cat) => [cat, covered({ ...state, cat })]),
      ),
    };
  }
  function routeBucket(key) {
    let h = 2166136261;
    for (let i = 0; i < key.length; i++)
      h = Math.imul(h ^ key.charCodeAt(i), 16777619);
    return h & 255;
  }
  return { selectParts, facetCoverage, routeBucket };
})(),transport:(async function createDashboardTransport({
  manifest,
  index,
  scope,
  loadAsset,
  yieldTask = () => Promise.resolve(),
  onProgress = () => {},
  retryDelays = [500, 1500],
  sleep = (ms) => new Promise((r) => setTimeout(r, ms)),
}) {
  function validate(ref, p, bytes) {
    if (
      p?.v !== 2 ||
      p.id !== ref.id ||
      p.revision !== manifest.revision ||
      bytes !== ref.bytes
    )
      throw Error("데이터 파일 버전/크기 불일치");
  }
  // A search needs ~1,300 files; one timeout, 5xx or CDN edge still serving the previous
  // deploy's file at the same path (Pages ignores ?v=) must not fail the whole query.
  async function fetchValid(ref) {
    for (let attempt = 0; ; attempt++) {
      try {
        const v = await loadAsset(ref);
        validate(ref, v.payload, v.bytes);
        return v;
      } catch (error) {
        if (attempt >= retryDelays.length) throw error;
        await sleep(retryDelays[attempt]);
      }
    }
  }
  if (manifest.loadingMode === "scoped") return scoped();
  const chunks = new Array(manifest.indexParts.length);
  let next = 0;
  await Promise.all(
    Array.from(
      { length: Math.min(4, manifest.indexParts.length) },
      async () => {
        while (next < manifest.indexParts.length) {
          const i = next++,
            ref = manifest.indexParts[i],
            v = await fetchValid(ref);
          chunks[i] = index.unpackIndex(v.payload);
          await yieldTask();
        }
      },
    ),
  );
  const rows = chunks.flat(),
    byKey = new Map(rows.map((x) => [x.k, x]));
  if (
    byKey.size !== rows.length ||
    (manifest.totalItems != null && rows.length !== manifest.totalItems)
  )
    throw Error("전체 상품 건수 불일치");
  const cache = new Map(),
    inflight = new Map();
  async function cardPart(ref) {
    if (cache.has(ref.id)) {
      const v = cache.get(ref.id);
      cache.delete(ref.id);
      cache.set(ref.id, v);
      return v;
    }
    if (inflight.has(ref.id)) return inflight.get(ref.id);
    const p = (async () => {
      const v = await fetchValid(ref);
      const items = v.payload.items;
      if (!Array.isArray(items) || items.length !== ref.count)
        throw Error("카드 건수 불일치");
      const map = new Map(items.map((x) => [x.k, x]));
      cache.set(ref.id, map);
      while (cache.size > 8) cache.delete(cache.keys().next().value);
      return map;
    })();
    inflight.set(ref.id, p);
    try {
      return await p;
    } finally {
      inflight.delete(ref.id);
    }
  }
  const bootstrap = new Map(
    (manifest.bootstrap?.items || []).map((x) => [x.k, x]),
  );
  const engine = index.createDashboardQueryEngine({
    rows,
    loadCards: async (keys) => {
      const parts = new Map();
      for (const key of keys) {
        if (bootstrap.has(key)) continue;
        const ref = byKey.get(key)?.card;
        if (!ref) throw Error("카드 참조 없음");
        parts.set(ref.id, ref);
      }
      const loaded = new Map();
      const refs = [...parts.values()];
      let nextPart = 0;
      await Promise.all(
        Array.from({ length: Math.min(4, refs.length) }, async () => {
          while (nextPart < refs.length) {
            const ref = refs[nextPart++];
            loaded.set(ref.id, await cardPart(ref));
          }
        }),
      );
      return keys.map((key) => {
        if (bootstrap.has(key)) return bootstrap.get(key);
        const x = loaded.get(byKey.get(key).card.id).get(key);
        if (!x) throw Error("카드 상품 없음");
        return x;
      });
    },
  });
  return engine;
  function scoped() {
    if (!scope) throw Error("Scope factory required");
    const loaded = new Map(),
      cards = new Map(),
      routes = new Map(),
      inflight = new Map(),
      queue = [];
    const preview = new Map(
      (manifest.previewItems || manifest.bootstrap?.items || []).map((x) => [
        x.k,
        x,
      ]),
    );
    let active = 0,
      generation = 0,
      current = null,
      cancelCurrent = null;
    const stale = () =>
      Object.assign(Error("검색 결과가 변경되었습니다"), {
        code: "STALE_RESULT",
      });
    function pump() {
      while (active < 8 && queue.length) {
        const job = queue.shift();
        active++;
        Promise.resolve()
          .then(() => fetchValid(job.ref))
          .then((v) => job.resolve(v.payload), job.reject)
          .finally(() => {
            active--;
            inflight.delete(job.ref.id);
            pump();
          });
      }
    }
    function request(ref, kind, priority = Infinity) {
      if (inflight.has(ref.id)) {
        const job = inflight.get(ref.id);
        job.priority = Math.max(job.priority, priority);
        queue.sort((a, b) => b.priority - a.priority);
        return job.promise;
      }
      let resolve, reject;
      const promise = new Promise((a, b) => {
        resolve = a;
        reject = b;
      });
      const job = { ref, kind, promise, resolve, reject, priority };
      inflight.set(ref.id, job);
      queue.push(job);
      queue.sort((a, b) => b.priority - a.priority);
      pump();
      return promise;
    }
    async function indexPart(ref, priority) {
      if (loaded.has(ref.id)) return loaded.get(ref.id);
      const payload = await request(ref, "index", priority),
        rows = index.unpackIndex(payload);
      if (
        rows.length !== ref.count ||
        new Set(rows.map((x) => x.k)).size !== rows.length ||
        rows.some((x) => x.src !== ref.source || x.c !== ref.category)
      )
        throw Error("검색 범위/건수 불일치");
      loaded.set(ref.id, rows);
      await yieldTask();
      return rows;
    }
    async function cardPart(ref, priority) {
      if (cards.has(ref.id)) {
        const p = cards.get(ref.id);
        cards.delete(ref.id);
        cards.set(ref.id, p);
        return p;
      }
      const payload = await request(ref, "cards", priority);
      if (
        !Array.isArray(payload.items) ||
        payload.items.length !== ref.count ||
        new Set(payload.items.map((x) => x.k)).size !== ref.count
      )
        throw Error("카드 건수 불일치");
      const map = new Map(payload.items.map((x) => [x.k, x]));
      cards.set(ref.id, map);
      while (cards.size > 8) cards.delete(cards.keys().next().value);
      return map;
    }
    async function loadCards(keys, byKey, priority = Infinity) {
      const values = await Promise.all(
        keys.map(async (key) => {
          if (preview.has(key)) return preview.get(key);
          const ref = byKey.get(key)?.card;
          if (!ref) throw Error("카드 참조 없음");
          const x = (await cardPart(ref, priority)).get(key);
          if (!x) throw Error("카드 상품 없음");
          return x;
        }),
      );
      return values;
    }
    function requireCurrent(id) {
      if (!current || current.id !== id) throw stale();
      return current;
    }
    function mask(result, coverage) {
      for (const axis of ["sources", "categories"])
        for (const [key, complete] of Object.entries(coverage[axis]))
          result[axis][key] = complete ? (result[axis][key] ?? 0) : null;
      return result;
    }
    return {
      async cancelQuery() {
        generation++;
        current = null;
        cancelCurrent?.();
        cancelCurrent = null;
        for (let i = queue.length - 1; i >= 0; i--) {
          if (queue[i].kind !== "index") continue;
          const [job] = queue.splice(i, 1);
          inflight.delete(job.ref.id);
          job.reject(stale());
        }
      },
      async query(state, requestId, asOfMs=Date.now()) {
        const own = ++generation;
        current = null;
        cancelCurrent?.();
        const superseded = new Promise((resolve, reject) => {
          cancelCurrent = () => reject(stale());
        });
        const refs = scope.selectParts(manifest, state, { nowMs: asOfMs }),
          needed = new Set(refs.map((x) => x.id));
        for (let i = queue.length - 1; i >= 0; i--)
          if (queue[i].kind === "index" && !needed.has(queue[i].ref.id)) {
            const [job] = queue.splice(i, 1);
            inflight.delete(job.ref.id);
            job.reject(stale());
          }
        let done = refs.filter((ref) => loaded.has(ref.id)).length;
        const total = refs.length;
        onProgress({ requestId, loaded: done, total });
        try {
          await Promise.race([
            Promise.all(
              refs.map((ref) =>
                loaded.has(ref.id)
                  ? loaded.get(ref.id)
                  : indexPart(ref, own).then((rows) => {
                      if (own === generation)
                        onProgress({ requestId, loaded: ++done, total });
                      return rows;
                    }),
              ),
            ),
            superseded,
          ]);
          if (own !== generation) throw stale();
          const rows = [...loaded.values()].flat(),
            byKey = new Map(rows.map((x) => [x.k, x]));
          if (byKey.size !== rows.length) throw Error("중복 상품 식별자");
          const engine = index.createDashboardQueryEngine({
            rows,
            loadCards: (keys) => loadCards(keys, byKey, own),
          });
          const coverage = scope.facetCoverage(
            manifest,
            new Set(loaded.keys()),
            state,
            { nowMs: asOfMs },
          );
          const result = await Promise.race([
            engine.query(state, requestId,asOfMs),
            superseded,
          ]);
          if (own !== generation) throw stale();
          current = { id: own, engine, internal: result.resultId, coverage };
          return { ...mask(result, coverage), resultId: own };
        } catch (error) {
          if (own !== generation) throw stale();
          throw error;
        }
      },
      async page(id, ...args) {
        const c = requireCurrent(id),
          r = await c.engine.page(c.internal, ...args);
        requireCurrent(id);
        return { ...mask(r, c.coverage), resultId: id };
      },
      async neighbor(id, ...args) {
        const c = requireCurrent(id),
          r = await c.engine.neighbor(c.internal, ...args);
        requireCurrent(id);
        return r;
      },
      async lookup(key,asOfMs=Date.now()) {
        if (preview.has(key)) return index.refresh(preview.get(key),{asOfMs});
        const bucket = scope.routeBucket(key);
        if (!routes.has(bucket)) {
          const map = new Map();
          for (const ref of manifest.routes[bucket] || []) {
            const p = await request(ref, "routes");
            if (!Array.isArray(p.entries) || p.entries.length !== ref.count)
              throw Error("경로 건수 불일치");
            for (const [k, card] of p.entries) {
              if (scope.routeBucket(k) !== bucket || map.has(k))
                throw Error("경로 상품 불일치");
              map.set(k, { card });
            }
          }
          routes.set(bucket, map);
        }
        const row = routes.get(bucket).get(key);
        return row ? index.refresh((await loadCards([key], new Map([[key, row]])))[0],{asOfMs}) : null;
      },
    };
  }
})});