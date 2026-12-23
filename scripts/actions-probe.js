#!/usr/bin/env node
// GitHub Actions reachability check: can a runner (datacenter IP) reach Musinsa's cloud JSON APIs and stay logged in?
// Read-only — no DB writes, no commit. Prints statuses and prices only, never a cookie value.
// Usage: actions-probe.js [goodsNo] [--only-4910] [--with-4910]
//   Default: probes Musinsa JSON APIs (login-status, like.musinsa.com prices, api.musinsa.com coupons).
//   --only-4910 skips every Musinsa check (no session needed) and runs just the 4910.kr probe.
//   --with-4910 runs both Musinsa and 4910.kr probes.
import { readSessionCookie, verifySession } from '../src/session.js';
import { USER_AGENT, fetchJsonApiPriceInfo } from '../src/myprice.js';
import { LIKES_TAB_URL, LIKED_GOODS_URL } from '../src/likes-https.js';
import { createClient } from '../src/site4910/client.js';
import { probe4910 } from '../src/site4910/track.js';
import { readAblyToken } from '../src/site4910/liked.js';

const args = process.argv.slice(2);
const only4910 = args.includes('--only-4910');
const with4910 = args.includes('--with-4910');
const targetGoodsNo = Number(args.find((a) => !a.startsWith('--'))) || null;
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

// Cloudflare challenges answer 403/503 with cf-mitigated or an HTML challenge page.
async function plainGet(url, headers) {
  try {
    const res = await fetch(url, { headers, redirect: 'manual', signal: AbortSignal.timeout(15_000) });
    const cf = res.headers.get('cf-mitigated') ? ` cf-mitigated=${res.headers.get('cf-mitigated')}` : '';
    return { ok: res.ok, line: `${res.status}${cf}`, res };
  } catch (err) {
    return { ok: false, line: `error ${err.name}`, res: null };
  }
}

const checks = [];
const record = (name, ok, detail) => {
  checks.push({ name, ok });
  console.log(`${ok ? '✅' : '❌'} ${name}: ${detail}`);
};

if (!only4910) {
  const cookie = readSessionCookie();
  if (!cookie) {
    console.error('::error::No usable Musinsa session in ~/.clot (run actions-session.js restore first).');
    process.exit(1);
  }

  const login = await verifySession(cookie, { diagnostics: true });
  record('login-status', login.loggedIn === true, `status ${login.status ?? 'error'}, loggedIn=${login.loggedIn}`);
  const activeCookie = login.cookie || cookie;
  await sleep(500);

  const likeHeaders = {
    'User-Agent': USER_AGENT,
    Referer: 'https://www.musinsa.com/',
    Origin: 'https://www.musinsa.com',
    Accept: 'application/json',
    Cookie: activeCookie,
  };

  const likesTab = await plainGet(LIKES_TAB_URL, likeHeaders);
  let total = '?';
  if (likesTab.ok) {
    try {
      total = (await likesTab.res.json())?.data?.goods ?? '?';
    } catch {
      total = 'unparseable';
    }
  }
  record('liked goods total', likesTab.ok && Number.isInteger(total), `${likesTab.line}, goods=${total}`);
  await sleep(500);

  const likesPage = await plainGet(`${LIKED_GOODS_URL}?size=30`, likeHeaders);
  let sampleItem = null;
  let pageSummary = likesPage.line;
  if (likesPage.ok) {
    try {
      const body = await likesPage.res.json();
      const goodsList = (Array.isArray(body?.data) ? body.data : []).filter((it) => it?.itemType === 'GOODS');
      sampleItem =
        (targetGoodsNo ? goodsList.find((it) => it.goodsNo === targetGoodsNo) : null) ||
        goodsList.find((it) => !it.isSoldOut && it.brand && it.price > 0) ||
        goodsList[0] ||
        null;
      const priced = goodsList.filter((it) => Number.isFinite(Number(it.price))).length;
      pageSummary = `${likesPage.line}, page1=${goodsList.length} goods (${priced} with price)`;
    } catch {
      pageSummary = `${likesPage.line}, unparseable JSON`;
    }
  }
  record('liked goods price snapshot', Boolean(likesPage.ok && sampleItem && Number.isFinite(Number(sampleItem.price))), pageSummary);
  await sleep(500);

  if (sampleItem && !sampleItem.isSoldOut) {
    try {
      const likedSnapshot = {
        goodsNo: sampleItem.goodsNo,
        goodsName: sampleItem.goodsName,
        brandName: sampleItem.brandName,
        brand: sampleItem.brand || '',
        thumbnail: sampleItem.thumbnail || '',
        normalPrice: sampleItem.normalPrice ?? null,
        salePrice: sampleItem.price ?? null,
        couponPrice: sampleItem.couponPrice ?? sampleItem.finalPrice ?? sampleItem.price ?? null,
        finalPrice: sampleItem.finalPrice ?? null,
        saleRate: sampleItem.finalDiscount ?? sampleItem.saleRate ?? 0,
        extraDiscountAmount: sampleItem.extraDiscountAmount ?? 0,
        isSoldOut: Boolean(sampleItem.isSoldOut),
      };
      const info = await fetchJsonApiPriceInfo(likedSnapshot, { cookie: activeCookie });
      const ok = Number.isFinite(info.couponPrice) && Number.isFinite(info.estimatedMyPrice);
      record(
        'usable coupons JSON API',
        ok,
        `goods ${info.goodsNo} (${likedSnapshot.brand}) → sale=${info.salePrice}, coupon=${info.couponPrice}, estMy=${info.estimatedMyPrice} (${info.couponName})`
      );
    } catch (err) {
      record('usable coupons JSON API', false, `${err.name}: ${err.message}`);
    }
  } else {
    record('usable coupons JSON API', false, 'no in-stock sample item available from like page 1');
  }
}

if (only4910 || with4910) {
  // 4910.kr (Ably) sits behind Cloudflare too; a 403 here means the runner IP is blocked for the 4910 step.
  for (const c of await probe4910({ client: createClient(), memberToken: readAblyToken() })) record(c.name, c.ok, c.detail);
}

const failed = checks.filter((c) => !c.ok).length;
console.log(failed ? `\n${failed}/${checks.length} checks failed from this runner.` : `\nAll ${checks.length} checks passed from this runner.`);
process.exit(failed ? 1 : 0);
