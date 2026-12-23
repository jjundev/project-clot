import './setup-env.js';
import { test, describe } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { ClotDatabase } from '../src/db.js';
import {
  fetchLikedGoodsViaHttps,
  LikesIncompleteError,
  LIKES_TAB_URL,
  LIKED_GOODS_URL,
  LIKES_TOTAL_LAG_TOLERANCE,
} from '../src/likes-https.js';
import { syncLikedItemsFromMusinsa } from '../src/sync.js';
import { fetchJsonApiPriceInfo, classifyPolicyTier, SessionExpiredError } from '../src/myprice.js';
import { collectPricesForActiveItems, collectJsonApiPrices } from '../src/collector.js';
import { runAudit, formatAuditTerminal } from '../src/audit.js';
import { handleCloudRenewCookie, parseArgs } from '../src/cli.js';
import { estimateMemberPrice } from '../src/discovery.js';
import { notifySessionLost } from '../src/notifier.js';

const COOKIE = 'app_atk=secret-atk; app_rtk=secret-rtk';
const FIRST = `${LIKED_GOODS_URL}?size=30`;

function fakeFetch(route) {
  const calls = [];
  const fn = async (url, init) => {
    calls.push({ url, headers: init?.headers ?? {} });
    const r = route(url, calls.length);
    const status = r.status ?? 200;
    return {
      status,
      ok: status >= 200 && status < 300,
      headers: { getSetCookie: () => r.setCookie ?? [] },
      json: async () => {
        if (r.body === undefined) throw new SyntaxError('not json');
        return r.body;
      },
    };
  };
  fn.calls = calls;
  return fn;
}

describe('Cloud JSON-API likes extraction and small shortfall tolerance', () => {
  test('extracts brand slug, thumbnail, and all price fields from like.musinsa.com', async () => {
    const fetchFn = fakeFetch((url) => {
      if (url === LIKES_TAB_URL) return { body: { meta: { result: 'SUCCESS' }, data: { goods: 1 } } };
      return {
        body: {
          meta: { result: 'SUCCESS' },
          data: [
            {
              itemType: 'GOODS',
              goodsNo: 2915811,
              goodsName: '테스트 상품',
              brandName: '로맨틱무브',
              brand: 'romanticmove',
              thumbnail: 'https://image.msscdn.net/test.jpg',
              normalPrice: 79000,
              price: 72680,
              couponPrice: 61780,
              finalPrice: 61780,
              finalDiscount: 22,
              extraDiscountAmount: 0,
              isSoldOut: false,
            },
          ],
          link: { next: null },
        },
      };
    });

    const items = await fetchLikedGoodsViaHttps(COOKIE, { fetchFn, delayMs: 0, retryDelayMs: 0 });
    assert.equal(items.length, 1);
    assert.equal(items[0].brand, 'romanticmove');
    assert.equal(items[0].thumbnail, 'https://image.msscdn.net/test.jpg');
    assert.equal(items[0].normalPrice, 79000);
    assert.equal(items[0].salePrice, 72680);
    assert.equal(items[0].couponPrice, 61780);
    assert.equal(items[0].finalPrice, 61780);
    assert.equal(items[0].saleRate, 22);
    assert.equal(items[0].isSoldOut, false);
  });

  test('allowSmallShortfall keeps items for shortfall <= 3 and throws for shortfall > 3', async () => {
    const mkItem = (n) => ({ itemType: 'GOODS', goodsNo: n, goodsName: `G${n}`, brandName: `B${n}`, isSoldOut: false });
    const okShort = fakeFetch((url) =>
      url === LIKES_TAB_URL
        ? { body: { meta: { result: 'SUCCESS' }, data: { goods: 5 } } }
        : { body: { meta: { result: 'SUCCESS' }, data: [mkItem(1), mkItem(2), mkItem(3)], link: { next: null } } }
    );
    const items = await fetchLikedGoodsViaHttps(COOKIE, {
      fetchFn: okShort,
      delayMs: 0,
      retryDelayMs: 0,
      allowSmallShortfall: true,
    });
    assert.equal(items.length, 3);
    assert.equal(items.shortfall, 2);

    const tooShort = fakeFetch((url) =>
      url === LIKES_TAB_URL
        ? { body: { meta: { result: 'SUCCESS' }, data: { goods: 10 } } }
        : { body: { meta: { result: 'SUCCESS' }, data: [mkItem(1), mkItem(2), mkItem(3)], link: { next: null } } }
    );
    await assert.rejects(
      fetchLikedGoodsViaHttps(COOKIE, {
        fetchFn: tooShort,
        delayMs: 0,
        retryDelayMs: 0,
        allowSmallShortfall: true,
      }),
      LikesIncompleteError
    );
    assert.equal(LIKES_TOTAL_LAG_TOLERANCE, 3);
  });

  test('syncLikedItemsFromMusinsa skips UNLIKED on small shortfall and exposes likedPriceMap', async () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'clot-sync-shortfall-'));
    const dbi = new ClotDatabase(path.join(tmpDir, 'prices.db'));
    try {
      for (const n of [1, 2, 3]) {
        dbi.upsertItem({
          goods_no: n,
          goods_name: `Goods ${n}`,
          brand_name: `Brand ${n}`,
          url: `https://www.musinsa.com/products/${n}`,
          source: 'like',
          status: 'ACTIVE',
        });
      }
      const list = [
        {
          goodsNo: 1,
          goodsName: 'Goods 1',
          brandName: 'Brand 1',
          brand: 'b1',
          thumbnail: 'https://img/1.jpg',
          normalPrice: 50000,
          salePrice: 40000,
          couponPrice: 36000,
          isSoldOut: false,
        },
        {
          goodsNo: 2,
          goodsName: 'Goods 2',
          brandName: 'Brand 2',
          brand: 'b2',
          thumbnail: 'https://img/2.jpg',
          normalPrice: 60000,
          salePrice: 50000,
          couponPrice: 45000,
          isSoldOut: false,
        },
      ];
      Object.defineProperty(list, 'shortfall', { value: 1, enumerable: false });

      const summary = await syncLikedItemsFromMusinsa({
        dbInstance: dbi,
        sessionProvider: async () => COOKIE,
        httpsFetchFn: async () => list,
        httpsDelayMs: 0,
        allowOpenCli: false,
      });

      assert.equal(summary.source, 'https');
      assert.equal(summary.shortfall, 1);
      assert.equal(summary.unlikedItems.length, 0);
      assert.equal(dbi.getItem(3).status, 'ACTIVE');
      assert.equal(dbi.getItem(1).image_url, 'https://img/1.jpg');
      assert.equal(summary.likedPriceMap.size, 2);
      assert.equal(summary.likedPriceMap.get(1).brand, 'b1');
    } finally {
      dbi.close();
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  test('syncLikedItemsFromMusinsa marks absent SOLDOUT liked items as UNLIKED when list is complete', async () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'clot-sync-soldout-'));
    const dbi = new ClotDatabase(path.join(tmpDir, 'prices.db'));
    try {
      dbi.upsertItem({ goods_no: 1, goods_name: 'Active', brand_name: 'B', url: 'u1', source: 'like', status: 'ACTIVE' });
      dbi.upsertItem({ goods_no: 2, goods_name: 'OldSoldOut', brand_name: 'B', url: 'u2', source: 'like', status: 'SOLDOUT' });
      const summary = await syncLikedItemsFromMusinsa({
        dbInstance: dbi,
        sessionProvider: async () => COOKIE,
        httpsFetchFn: async () => [{ goodsNo: 1, goodsName: 'Active', brandName: 'B', isSoldOut: false }],
        httpsDelayMs: 0,
        allowOpenCli: false,
      });
      assert.deepEqual(summary.unlikedItems.map((i) => i.goods_no), [2]);
      assert.equal(dbi.getItem(2).status, 'UNLIKED');
    } finally {
      dbi.close();
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });
});

describe('fetchJsonApiPriceInfo', () => {
  const sampleItem = {
    goodsNo: 2915811,
    goodsName: '테스트 슈즈',
    brandName: '로맨틱무브',
    brand: 'romanticmove',
    thumbnail: 'https://img/shoe.jpg',
    normalPrice: 79000,
    salePrice: 72680,
    couponPrice: 72680,
    finalPrice: 72680,
    saleRate: 8,
    extraDiscountAmount: 0,
    isSoldOut: false,
  };

  test('applies best usable coupon with comId=brand and computes estimatedMyPrice', async () => {
    const seen = [];
    const fetchFn = fakeFetch((url) => {
      seen.push(url);
      return {
        status: 200,
        setCookie: ['app_atk=rotated; Path=/'],
        body: {
          meta: { result: 'SUCCESS' },
          data: {
            list: [
              { couponName: '기본 5%', salePrice: 3630 },
              { couponName: '회원 전용 15%', salePrice: 10900 },
            ],
          },
        },
      };
    });
    const absorbed = [];
    const info = await fetchJsonApiPriceInfo(sampleItem, {
      cookie: COOKIE,
      fetchFn,
      onSetCookie: (h) => absorbed.push(h),
      retryDelayMs: 0,
    });

    assert.equal(seen.length, 1);
    const parsedUrl = new URL(seen[0]);
    assert.equal(parsedUrl.searchParams.get('goodsNo'), '2915811');
    assert.equal(parsedUrl.searchParams.get('brand'), 'romanticmove');
    assert.equal(parsedUrl.searchParams.get('comId'), 'romanticmove');
    assert.equal(parsedUrl.searchParams.get('salePrice'), '72680');

    assert.equal(info.myPrice, null);
    assert.equal(info.couponPrice, 61780);
    assert.equal(info.couponDiscount, 10900);
    assert.equal(info.couponName, '회원 전용 15%');
    assert.equal(info.estimatedMyPrice, estimateMemberPrice(61780, false));
    assert.equal(info.priceSource, 'https-json');
    assert.deepEqual(absorbed, [['app_atk=rotated; Path=/']]);
  });

  test('sold-out item short-circuits without calling coupon API', async () => {
    let calls = 0;
    const info = await fetchJsonApiPriceInfo(
      { ...sampleItem, isSoldOut: true },
      { cookie: COOKIE, fetchFn: async () => { calls++; throw new Error('must not call'); } }
    );
    assert.equal(calls, 0);
    assert.equal(info.isSoldOut, true);
    assert.equal(info.myPrice, null);
    assert.equal(info.estimatedMyPrice, null);
  });

  test('HTTP 400 from coupon API falls back to like.musinsa.com couponPrice', async () => {
    const fetchFn = fakeFetch(() => ({ status: 400, body: { meta: { result: 'FAIL', errorCode: 'BAD_COM_ID' } } }));
    const info = await fetchJsonApiPriceInfo(
      { ...sampleItem, couponPrice: 65000 },
      { cookie: COOKIE, fetchFn, retryDelayMs: 0 }
    );
    assert.equal(info.couponPrice, 65000);
    assert.equal(info.couponDiscount, 72680 - 65000);
    assert.equal(info.estimatedMyPrice, estimateMemberPrice(65000, false));
  });

  test('HTTP 401 from coupon API throws SessionExpiredError', async () => {
    const fetchFn = fakeFetch(() => ({ status: 401, body: { meta: { result: 'FAIL', errorCode: 'AUTH-0001' } } }));
    await assert.rejects(
      fetchJsonApiPriceInfo(sampleItem, { cookie: COOKIE, fetchFn, retryDelayMs: 0 }),
      SessionExpiredError
    );
  });
});

describe('Collector JSON-API Stage 1, coupon_price drop alerts, and lowest price preservation', () => {
  test('uses JSON API stage, triggers couponPrice drop alert, preserves lowest_my_price, skips missing manual item without HTML 403', async () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'clot-json-collect-'));
    const dbi = new ClotDatabase(path.join(tmpDir, 'prices.db'));
    try {
      const yesterday = new Date(Date.now() - 86400000).toISOString().slice(0, 10);
      dbi.upsertItem({
        goods_no: 101,
        goods_name: '자켓',
        brand_name: '브랜드A',
        url: 'https://www.musinsa.com/products/101',
        source: 'like',
        status: 'ACTIVE',
      });
      dbi.updateLowestPrice(101, 50000, 58000, '2026-10-01');
      dbi.recordPriceLog({
        goods_no: 101,
        date: yesterday,
        normal_price: 80000,
        sale_price: 70000,
        coupon_price: 65000,
        my_price: null,
        estimated_my_price: 59500,
      });

      // Manual item not in likedPriceMap -> must NOT call direct HTML parser
      dbi.upsertItem({
        goods_no: 202,
        goods_name: '수동상품',
        brand_name: '브랜드B',
        url: 'https://www.musinsa.com/products/202',
        source: 'manual',
        status: 'ACTIVE',
      });

      const likedPriceMap = new Map([
        [
          101,
          {
            goodsNo: 101,
            goodsName: '자켓',
            brandName: '브랜드A',
            brand: 'branda',
            thumbnail: 'https://img/101.jpg',
            normalPrice: 80000,
            salePrice: 70000,
            couponPrice: 55000,
            isSoldOut: false,
          },
        ],
      ]);

      let directCalls = 0;
      let legacyAuthCalls = 0;
      const results = await collectPricesForActiveItems({
        dbInstance: dbi,
        source: 'like',
        skipOpenCli: true,
        likesSynced: true,
        sessionProvider: async () => COOKIE,
        likedPriceMap,
        jsonFetchFn: async (likedItem) => ({
          goodsNo: likedItem.goodsNo,
          goodsName: likedItem.goodsName,
          brandName: likedItem.brandName,
          imageUrl: likedItem.thumbnail,
          url: `https://www.musinsa.com/products/${likedItem.goodsNo}`,
          normalPrice: 80000,
          salePrice: 70000,
          couponPrice: 55000,
          saleRate: 31,
          myPrice: null,
          estimatedMyPrice: estimateMemberPrice(55000, false),
          couponName: '시즌 15,000원 쿠폰',
          couponDiscount: 15000,
          isSoldOut: false,
          discontinued: false,
          priceSource: 'https-json',
        }),
        authFetchFn: async () => { legacyAuthCalls++; throw new Error('legacy HTML auth must not run'); },
        fetchFn: async () => { directCalls++; throw new Error('direct HTML fetch must not run'); },
        execFn: () => { throw new Error('OpenCLI must not run'); },
        jsonDelayMs: 0,
        delayMs: 0,
      });

      assert.equal(legacyAuthCalls, 0);
      assert.equal(directCalls, 0);
      assert.equal(results.mode, 'full');
      assert.equal(results.success, 1);
      assert.equal(results.failed, 1);
      assert.equal(results.priceDropped.length, 1);
      assert.equal(results.priceDropped[0].priceType, 'couponPrice');
      assert.equal(results.priceDropped[0].prevPrice, 65000);
      assert.equal(results.priceDropped[0].currentPrice, 55000);
      assert.equal(results.priceDropped[0].dropAmount, 10000);

      const updatedItem = dbi.getItem(101);
      assert.equal(updatedItem.lowest_my_price, 50000, 'historical lowest_my_price preserved');
      assert.equal(updatedItem.lowest_price_date, '2026-10-01', 'historical lowest_price_date preserved');
      assert.equal(updatedItem.lowest_estimated_price, estimateMemberPrice(55000, false));
    } finally {
      dbi.close();
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  test('collectJsonApiPrices refreshes cookie once on SessionExpiredError and retries', async () => {
    const providerCalls = [];
    const sessionProvider = async ({ refresh }) => {
      providerCalls.push(refresh);
      return refresh ? 'app_atk=new; app_rtk=new' : 'app_atk=old; app_rtk=old';
    };
    const likedPriceMap = new Map([[1, { goodsNo: 1, goodsName: 'A', brandName: 'B', brand: 'b', salePrice: 10000, isSoldOut: false }]]);
    const map = await collectJsonApiPrices({
      goodsNos: [1],
      likedPriceMap,
      sessionProvider,
      jsonFetchFn: async (item, { cookie }) => {
        if (cookie.includes('old')) throw new SessionExpiredError();
        return { goodsNo: item.goodsNo, couponPrice: 9000, myPrice: null, priceSource: 'https-json' };
      },
      delayMs: 0,
      concurrency: 1,
    });
    assert.deepEqual(providerCalls, [false, true]);
    assert.equal(map.get(1).couponPrice, 9000);
  });
});

describe('Audit cloud JSON-API recognition', () => {
  test('marks full cloud JSON-API run (my_price=NULL, coupon_price/estimated populated + soldout) as PASS', () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'clot-audit-json-'));
    const logDir = path.join(tmpDir, 'logs');
    const dataDir = path.join(tmpDir, 'data');
    fs.mkdirSync(logDir, { recursive: true });
    fs.mkdirSync(dataDir, { recursive: true });
    fs.writeFileSync(path.join(logDir, 'daily.log'), 'Daily Run: 2026-12-23 (cloud/https mode)\n');
    fs.writeFileSync(path.join(logDir, 'daily.err'), '');
    fs.writeFileSync(path.join(dataDir, 'dashboard.html'), '<html>' + 'x'.repeat(2000) + '</html>');
    fs.writeFileSync(path.join(dataDir, 'latest_prices.json'), JSON.stringify({ updated_at: '2026-12-23T09:35:00Z' }));

    const dbi = new ClotDatabase(path.join(tmpDir, 'test.db'));
    try {
      dbi.upsertItem({ goods_no: 1, goods_name: '재고상품', brand_name: 'A', url: 'u1', status: 'ACTIVE' });
      dbi.upsertItem({ goods_no: 2, goods_name: '품절상품', brand_name: 'B', url: 'u2', status: 'SOLDOUT' });
      dbi.recordPriceLog({
        goods_no: 1,
        date: '2026-12-23',
        normal_price: 80000,
        sale_price: 70000,
        coupon_price: 60000,
        my_price: null,
        estimated_my_price: 55000,
        is_sold_out: 0,
      });
      dbi.recordPriceLog({
        goods_no: 2,
        date: '2026-12-23',
        normal_price: 50000,
        sale_price: 50000,
        coupon_price: 50000,
        my_price: null,
        estimated_my_price: null,
        is_sold_out: 1,
      });
      dbi.recordDailyRun({ date: '2026-12-23', total_tracked: 2, duration_ms: 15000, mode: 'full' });

      const audit = runAudit({ dateStr: '2026-12-23', dbInstance: dbi, logDir, dataDir });
      assert.equal(audit.overallVerdict, 'PASS');
      assert.equal(audit.dimensions.authRate.verdict, 'PASS');
      assert.match(audit.dimensions.authRate.details, /JSON API/);
      assert.equal(audit.metrics.authPercent, 100);
      assert.match(formatAuditTerminal(audit), /3\. Auth Coverage:\s+✅ PASS/);

      // Hybrid day: some items also carry my_price alongside JSON-API coupon_price -> still PASS
      dbi.recordPriceLog({
        goods_no: 1,
        date: '2026-12-23',
        normal_price: 80000,
        sale_price: 70000,
        coupon_price: 60000,
        my_price: 52000,
        estimated_my_price: 55000,
        is_sold_out: 0,
      });
      const hybridAudit = runAudit({ dateStr: '2026-12-23', dbInstance: dbi, logDir, dataDir });
      assert.equal(hybridAudit.overallVerdict, 'PASS');
      assert.equal(hybridAudit.dimensions.authRate.verdict, 'PASS');
    } finally {
      dbi.close();
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });
});

describe('cloud-renew-cookie CLI command', () => {
  test('pipes cookie via stdin to gh secret set and dispatches daily + musinsa-wide', async () => {
    const calls = [];
    const execFileFn = (cmd, args, opts) => {
      calls.push({ cmd, args, input: opts?.input });
      return '';
    };
    const res = await handleCloudRenewCookie(
      {},
      { sessionProvider: async () => COOKIE, execFileFn, log: () => {}, errorLog: () => {} }
    );
    assert.equal(res.ok, true);
    assert.equal(res.secretUpdated, true);
    assert.deepEqual(res.dispatched, ['daily.yml', 'musinsa-wide.yml']);
    assert.equal(calls.length, 3);
    assert.deepEqual(calls[0].args, ['secret', 'set', 'MUSINSA_COOKIE']);
    assert.equal(calls[0].input, COOKIE);
    assert.deepEqual(calls[1].args, ['workflow', 'run', 'daily.yml', '--ref', 'main', '-f', 'mode=daily', '-f', 'force=true']);
    assert.deepEqual(calls[2].args, ['workflow', 'run', 'musinsa-wide.yml', '--ref', 'main', '-f', 'mode=scan']);
  });

  test('--no-dispatch updates secret only', async () => {
    const calls = [];
    const res = await handleCloudRenewCookie(
      { 'no-dispatch': true },
      { sessionProvider: async () => COOKIE, execFileFn: (cmd, args) => { calls.push([cmd, ...args]); }, log: () => {}, errorLog: () => {} }
    );
    assert.equal(res.ok, true);
    assert.deepEqual(res.dispatched, []);
    assert.equal(calls.length, 1);
  });

  test('fails without calling gh when session is unavailable', async () => {
    let ghCalled = false;
    const res = await handleCloudRenewCookie(
      {},
      { sessionProvider: async () => null, execFileFn: () => { ghCalled = true; }, log: () => {}, errorLog: () => {} }
    );
    assert.equal(res.ok, false);
    assert.equal(ghCalled, false);
  });

  test('parseArgs recognizes --prefer-opencli and --no-dispatch as boolean flags', () => {
    const a = parseArgs(['daily', '--prefer-opencli', '--skip-opencli']);
    assert.equal(a.flags['prefer-opencli'], true);
    assert.equal(a.flags['skip-opencli'], true);
    const b = parseArgs(['cloud-renew-cookie', '--no-dispatch']);
    assert.equal(b.command, 'cloud-renew-cookie');
    assert.equal(b.flags['no-dispatch'], true);
  });
});

describe('VIP policy tier calibration from historical my_price logs', () => {
  test('classifyPolicyTier maps median post-coupon discount into discrete policy tiers', () => {
    assert.deepEqual(classifyPolicyTier([]), {
      tier: 'default',
      isRestrictedUsePoint: false,
      isLimitedDc: false,
    });
    assert.deepEqual(classifyPolicyTier(null), {
      tier: 'default',
      isRestrictedUsePoint: false,
      isLimitedDc: false,
    });
    assert.deepEqual(classifyPolicyTier([0, 0, 0.2]), {
      tier: 'restricted',
      isRestrictedUsePoint: true,
      isLimitedDc: true,
    });
    assert.deepEqual(classifyPolicyTier([1.5, 1.5, 1.4]), {
      tier: 'restricted',
      isRestrictedUsePoint: true,
      isLimitedDc: false,
    });
    assert.deepEqual(classifyPolicyTier([7.0, 6.99, 7.01]), {
      tier: 'point_only',
      isRestrictedUsePoint: false,
      isLimitedDc: true,
    });
    assert.deepEqual(classifyPolicyTier([8.4, 8.39, 8.41]), {
      tier: 'grade_and_point',
      isRestrictedUsePoint: false,
      isLimitedDc: false,
    });
    // One-time card promo spike (>10.5%) must not distort median tier for a point-only item
    assert.deepEqual(classifyPolicyTier([7.0, 7.0, 14.5, 6.98, 7.01]), {
      tier: 'point_only',
      isRestrictedUsePoint: false,
      isLimitedDc: true,
    });
    // Ignores NaN / Infinity
    assert.deepEqual(classifyPolicyTier([NaN, Infinity, 0, 0]), {
      tier: 'restricted',
      isRestrictedUsePoint: true,
      isLimitedDc: true,
    });
  });

  test('db.getHistoricalPostCouponRatios computes post-coupon discount pct per goods_no', () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'clot-policy-ratios-'));
    const dbi = new ClotDatabase(path.join(tmpDir, 'prices.db'));
    try {
      dbi.upsertItem({ goods_no: 5329359, goods_name: '아디다스', brand_name: '아디다스', url: 'u1' });
      dbi.upsertItem({ goods_no: 6047897, goods_name: '폴로', brand_name: '폴로', url: 'u2' });
      // Restricted (0% post-coupon discount)
      dbi.recordPriceLog({
        goods_no: 5329359,
        date: '2026-11-10',
        sale_price: 100000,
        coupon_discount: 10000,
        my_price: 90000,
      });
      // Point-only (7% post-coupon discount)
      dbi.recordPriceLog({
        goods_no: 6047897,
        date: '2026-11-10',
        sale_price: 100000,
        coupon_discount: 0,
        my_price: 93000,
      });
      // Null my_price row must be ignored
      dbi.recordPriceLog({
        goods_no: 5329359,
        date: '2026-12-23',
        sale_price: 100000,
        coupon_discount: 14500,
        my_price: null,
        estimated_my_price: 78330,
      });
      // Invalid afterCoupon <= 0 row must be ignored
      dbi.recordPriceLog({
        goods_no: 6047897,
        date: '2026-11-11',
        sale_price: 10000,
        coupon_discount: 10000,
        my_price: 0,
      });

      assert.equal(dbi.getHistoricalPostCouponRatios([]).size, 0);
      const map = dbi.getHistoricalPostCouponRatios([5329359, 6047897, 9999999]);
      assert.equal(map.get(5329359).length, 1);
      assert.ok(Math.abs(map.get(5329359)[0] - 0) < 0.01);
      assert.equal(map.get(6047897).length, 1);
      assert.ok(Math.abs(map.get(6047897)[0] - 7) < 0.01);
      assert.equal(map.has(9999999), false);
    } finally {
      dbi.close();
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  test('fetchJsonApiPriceInfo applies policyTier flags and exposes them on result', async () => {
    const item = {
      goodsNo: 5329359,
      goodsName: '아디다스',
      brandName: '아디다스',
      brand: 'adidas',
      normalPrice: 100000,
      salePrice: 95000,
      couponPrice: 85500,
      isSoldOut: false,
    };
    const fetchFn = fakeFetch(() => ({
      status: 200,
      body: { meta: { result: 'SUCCESS' }, data: { list: [{ couponName: '10% 쿠폰', salePrice: 9500 }] } },
    }));

    const restricted = await fetchJsonApiPriceInfo(item, {
      cookie: COOKIE,
      fetchFn,
      retryDelayMs: 0,
      policyTier: { tier: 'restricted', isRestrictedUsePoint: true, isLimitedDc: true },
    });
    assert.equal(restricted.couponPrice, 85500);
    assert.equal(restricted.estimatedMyPrice, 85500);
    assert.equal(restricted.isRestrictedUsePoint, true);
    assert.equal(restricted.isLimitedDc, true);

    const pointOnly = await fetchJsonApiPriceInfo(item, {
      cookie: COOKIE,
      fetchFn,
      retryDelayMs: 0,
      policyTier: { tier: 'point_only', isRestrictedUsePoint: false, isLimitedDc: true },
    });
    assert.equal(pointOnly.estimatedMyPrice, estimateMemberPrice(85500, false, { isLimitedDc: true }));
    assert.equal(pointOnly.isRestrictedUsePoint, false);
    assert.equal(pointOnly.isLimitedDc, true);
  });

  test('collectPricesForActiveItems calibrates estimated_my_price per item from DB history', async () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'clot-calibrated-collect-'));
    const dbi = new ClotDatabase(path.join(tmpDir, 'prices.db'));
    try {
      // 5329359: historical restricted (0% discount after coupon)
      dbi.upsertItem({ goods_no: 5329359, goods_name: '아디다스', brand_name: '아디다스', url: 'u1', source: 'like', status: 'ACTIVE' });
      dbi.recordPriceLog({ goods_no: 5329359, date: '2026-11-10', sale_price: 100000, coupon_discount: 10000, my_price: 90000 });
      dbi.recordPriceLog({ goods_no: 5329359, date: '2026-11-17', sale_price: 100000, coupon_discount: 10000, my_price: 90000 });

      // 6047897: historical point-only (7% discount after coupon)
      dbi.upsertItem({ goods_no: 6047897, goods_name: '폴로', brand_name: '폴로', url: 'u2', source: 'like', status: 'ACTIVE' });
      dbi.recordPriceLog({ goods_no: 6047897, date: '2026-11-17', sale_price: 100000, coupon_discount: 0, my_price: 93000 });

      // 7777777: new item with no my_price history -> default 8.4%
      dbi.upsertItem({ goods_no: 7777777, goods_name: '신규', brand_name: '브랜드', url: 'u3', source: 'like', status: 'ACTIVE' });

      const likedPriceMap = new Map([
        [5329359, { goodsNo: 5329359, goodsName: '아디다스', brandName: '아디다스', brand: 'adidas', normalPrice: 100000, salePrice: 95000, couponPrice: 85500, isSoldOut: false }],
        [6047897, { goodsNo: 6047897, goodsName: '폴로', brandName: '폴로', brand: 'polo', normalPrice: 100000, salePrice: 100000, couponPrice: 100000, isSoldOut: false }],
        [7777777, { goodsNo: 7777777, goodsName: '신규', brandName: '브랜드', brand: 'brand', normalPrice: 100000, salePrice: 100000, couponPrice: 100000, isSoldOut: false }],
      ]);

      const mockFetch = fakeFetch(() => ({ status: 200, body: { meta: { result: 'SUCCESS' }, data: { list: [] } } }));

      await collectPricesForActiveItems({
        dbInstance: dbi,
        source: 'like',
        skipOpenCli: true,
        likesSynced: true,
        sessionProvider: async () => COOKIE,
        likedPriceMap,
        jsonFetchFn: (item, opts) => fetchJsonApiPriceInfo(item, { ...opts, fetchFn: mockFetch, retryDelayMs: 0 }),
        jsonDelayMs: 0,
        delayMs: 0,
      });

      assert.equal(dbi.getLatestPrice(5329359).estimated_my_price, 85500);
      assert.equal(dbi.getLatestPrice(6047897).estimated_my_price, estimateMemberPrice(100000, false, { isLimitedDc: true }));
      assert.equal(dbi.getLatestPrice(7777777).estimated_my_price, estimateMemberPrice(100000, false));
    } finally {
      dbi.close();
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  test('notifySessionLost({ cloudOnly: true }) sends cloud-renew-cookie guidance via Telegram', async () => {
    const prevToken = process.env.TELEGRAM_BOT_TOKEN;
    const prevChat = process.env.TELEGRAM_CHAT_ID;
    process.env.TELEGRAM_BOT_TOKEN = 'test-token';
    process.env.TELEGRAM_CHAT_ID = 'test-chat';
    try {
      const sent = [];
      const ok = await notifySessionLost({
        cloudOnly: true,
        fetchFn: async (url, init) => {
          sent.push({ url, body: JSON.parse(init.body) });
          return { ok: true };
        },
      });
      assert.equal(ok, true);
      assert.equal(sent.length, 1);
      assert.match(sent[0].body.text, /cloud-renew-cookie/);
      assert.doesNotMatch(sent[0].body.text, /Chrome에서/);
    } finally {
      if (prevToken === undefined) delete process.env.TELEGRAM_BOT_TOKEN;
      else process.env.TELEGRAM_BOT_TOKEN = prevToken;
      if (prevChat === undefined) delete process.env.TELEGRAM_CHAT_ID;
      else process.env.TELEGRAM_CHAT_ID = prevChat;
    }
  });
});
