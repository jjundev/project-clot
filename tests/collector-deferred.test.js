import './setup-env.js';
import { test, describe } from 'node:test';
import assert from 'node:assert/strict';
import { collectPricesForActiveItems } from '../src/collector.js';

const items = [
  { goods_no: 1, goods_name: 'A', brand_name: 'B', status: 'ACTIVE', source: 'like' },
  { goods_no: 2, goods_name: 'C', brand_name: 'D', status: 'ACTIVE', source: 'like' },
];

function makeDb(overrides = {}) {
  const recorded = { runs: [], logs: [] };
  const db = {
    getActiveItems: () => items,
    getLatestPrice: () => null,
    updateItemDetails: () => {},
    updateItemStatus: () => {},
    updateLowestPrice: () => {},
    recordPriceLog: (row) => recorded.logs.push(row),
    recordDailyRun: (row) => recorded.runs.push(row),
    ...overrides,
  };
  return { db, recorded };
}

const directFetch = async (goodsNo) => ({
  goodsNo,
  goodsName: `Name ${goodsNo}`,
  brandName: 'Brand',
  normalPrice: 20000,
  salePrice: 15000,
  myPrice: null,
  isSoldOut: false,
  discontinued: false,
});

describe('Deferred (sleep-aware) collection mode', () => {
  test('skipOpenCli never spawns OpenCLI, never pre-warms, never warns, and records mode=deferred', async () => {
    const { db, recorded } = makeDb();
    let execCalls = 0;
    let prewarmCalls = 0;
    let warnings = 0;

    const results = await collectPricesForActiveItems({
      dbInstance: db,
      execFn: () => { execCalls++; throw new Error('should not be called'); },
      prewarmFn: async () => { prewarmCalls++; },
      fetchFn: directFetch,
      skipOpenCli: true,
      enableSelfHealing: true,
      onSessionWarning: async () => { warnings++; },
      delayMs: 0,
    });

    assert.equal(execCalls, 0);
    assert.equal(prewarmCalls, 0);
    assert.equal(warnings, 0);
    assert.equal(results.sessionWarningTriggered, false);
    assert.equal(results.mode, 'deferred');
    assert.equal(results.success, 2);
    assert.equal(recorded.runs.length, 1);
    assert.equal(recorded.runs[0].mode, 'deferred');
  });

  test('mode=full when OpenCLI answers, mode=degraded when the circuit breaker trips', async () => {
    const okExec = () =>
      JSON.stringify([
        { goodsNo: 1, normalPrice: '20,000', salePrice: '15,000', couponPrice: '14,000', myPrice: '13,000', status: '판매중' },
        { goodsNo: 2, normalPrice: '20,000', salePrice: '15,000', couponPrice: '14,000', myPrice: '13,000', status: '판매중' },
      ]);
    const full = makeDb();
    const fullRes = await collectPricesForActiveItems({
      dbInstance: full.db, execFn: okExec, fetchFn: directFetch, openCliChunkSize: 2, delayMs: 0,
    });
    assert.equal(fullRes.mode, 'full');
    assert.equal(full.recorded.runs[0].mode, 'full');

    const degraded = makeDb();
    const degradedRes = await collectPricesForActiveItems({
      dbInstance: degraded.db,
      execFn: () => { throw new Error('spawnSync /bin/sh ETIMEDOUT'); },
      fetchFn: directFetch,
      openCliChunkSize: 1,
      delayMs: 0,
    });
    assert.equal(degradedRes.mode, 'degraded');
    assert.equal(degraded.recorded.runs[0].mode, 'degraded');
  });

  test('price drops are measured against the pre-today baseline, not this morning\'s deferred row', async () => {
    const today = new Date().toISOString().split('T')[0];
    const { db } = makeDb({
      // "latest" is today's deferred snapshot (public sale price only)
      getLatestPrice: () => ({ date: today, sale_price: 15000, my_price: null, is_sold_out: 0 }),
      // baseline is yesterday's authenticated snapshot
      getLatestPriceBefore: (goodsNo, date) => {
        assert.equal(date, today);
        return { date: new Date(Date.now()-86400000).toISOString().slice(0,10), sale_price: 15000, my_price: 14000, is_sold_out: 0 };
      },
    });
    const okExec = () =>
      JSON.stringify([
        { goodsNo: 1, normalPrice: '20,000', salePrice: '15,000', couponPrice: '13,000', myPrice: '12,000', status: '판매중' },
        { goodsNo: 2, normalPrice: '20,000', salePrice: '15,000', couponPrice: '15,000', myPrice: '14,000', status: '판매중' },
      ]);
    const results = await collectPricesForActiveItems({
      dbInstance: db, execFn: okExec, fetchFn: directFetch, openCliChunkSize: 2, delayMs: 0,
    });
    assert.equal(results.mode, 'full');
    assert.equal(results.priceDropped.length, 1);
    assert.equal(results.priceDropped[0].priceType, 'myPrice');
    assert.equal(results.priceDropped[0].prevPrice, 14000);
    assert.equal(results.priceDropped[0].currentPrice, 12000);
  });

  test('deferred run is recorded as full only when likes synced and HTTPS priced every VIP item', async () => {
    const authInfo = (goodsNo) => ({
      goodsNo, goodsName: `Name ${goodsNo}`, brandName: 'Brand', normalPrice: 20000, salePrice: 15000,
      couponPrice: 14000, myPrice: 13000, estimatedMyPrice: 12500, couponName: 'c', couponDiscount: 1000,
      isSoldOut: false, discontinued: false, priceSource: 'https-auth',
    });
    const run = async ({ likesSynced, pricedByHttps }) => {
      const { db, recorded } = makeDb();
      const res = await collectPricesForActiveItems({
        dbInstance: db,
        execFn: () => { throw new Error('should not be called'); },
        fetchFn: directFetch,
        skipOpenCli: true,
        delayMs: 0,
        sessionProvider: async () => 'app_atk=a; app_rtk=r',
        authDelayMs: 0,
        authFetchFn: async (g) => {
          if (!pricedByHttps.includes(g)) throw new Error('boom');
          return authInfo(g);
        },
        likesSynced,
      });
      return [res.mode, recorded.runs[0].mode];
    };
    assert.deepEqual(await run({ likesSynced: true, pricedByHttps: [1, 2] }), ['full', 'full']);
    assert.deepEqual(await run({ likesSynced: false, pricedByHttps: [1, 2] }), ['deferred', 'deferred']);
    assert.deepEqual(await run({ likesSynced: true, pricedByHttps: [1] }), ['deferred', 'deferred']);
  });

  test('preferOpenCli skips Stage 1 HTTPS auth and goes directly to OpenCLI', async () => {
    const { db, recorded } = makeDb();
    let authCalls = 0;
    const okExec = () =>
      JSON.stringify([
        { goodsNo: 1, normalPrice: '20,000', salePrice: '15,000', couponPrice: '14,000', myPrice: '13,000', status: '판매중', isGradeEnabled: true },
        { goodsNo: 2, normalPrice: '20,000', salePrice: '15,000', couponPrice: '14,000', myPrice: '13,500', status: '판매중', isGradeEnabled: true },
      ]);
    const res = await collectPricesForActiveItems({
      dbInstance: db,
      execFn: okExec,
      fetchFn: directFetch,
      sessionProvider: async () => 'app_atk=a; app_rtk=r',
      authFetchFn: async () => { authCalls++; throw new Error('Stage 1 should be skipped'); },
      preferOpenCli: true,
      openCliChunkSize: 2,
      delayMs: 0,
    });
    assert.equal(authCalls, 0);
    assert.equal(res.aborted, false);
    assert.equal(res.mode, 'full');
    assert.equal(res.success, 2);
    assert.equal(recorded.runs.length, 1);
  });

  test('zero items collected aborts without recording daily_runs and trips direct 403 circuit breaker', async () => {
    const manyItems = Array.from({ length: 8 }, (_, idx) => ({
      goods_no: idx + 1, goods_name: `Item ${idx + 1}`, brand_name: 'Brand', status: 'ACTIVE', source: 'like',
    }));
    const { db, recorded } = makeDb({ getActiveItems: () => manyItems });
    let directCalls = 0;
    const res = await collectPricesForActiveItems({
      dbInstance: db,
      execFn: () => { throw new Error('should not run'); },
      fetchFn: async (goodsNo) => {
        directCalls++;
        throw new Error(`HTTP 403 when fetching goods ${goodsNo}`);
      },
      skipOpenCli: true,
      concurrency: 1,
      delayMs: 0,
    });
    assert.equal(res.aborted, true);
    assert.equal(res.abortReason, 'zero_items_collected');
    assert.equal(res.success, 0);
    assert.equal(res.failed, 8);
    assert.equal(directCalls, 5, 'circuit breaker stops after 5 consecutive HTTP 403s');
    assert.equal(recorded.runs.length, 0, 'never records daily_runs when 0 items succeeded');
  });

  test('OpenCLI logged-out responses (isGradeEnabled: false) trip circuit breaker and abort on 403 fallback', async () => {
    const threeItems = [
      { goods_no: 1, goods_name: 'A', brand_name: 'B', status: 'ACTIVE', source: 'like' },
      { goods_no: 2, goods_name: 'C', brand_name: 'D', status: 'ACTIVE', source: 'like' },
      { goods_no: 3, goods_name: 'E', brand_name: 'F', status: 'ACTIVE', source: 'like' },
    ];
    const { db, recorded } = makeDb({ getActiveItems: () => threeItems });
    let warnings = 0;
    let execCalls = 0;
    const res = await collectPricesForActiveItems({
      dbInstance: db,
      execFn: (cmd) => {
        execCalls++;
        const m = cmd.match(/"(\d+)"/);
        const g = Number(m[1]);
        return JSON.stringify([
          { goodsNo: g, normalPrice: '20,000', salePrice: '20,000', couponPrice: '20,000', myPrice: '20,000', status: '판매중', isGradeEnabled: false },
        ]);
      },
      fetchFn: async (g) => { throw new Error(`HTTP 403 when fetching goods ${g}`); },
      preferOpenCli: true,
      openCliChunkSize: 1,
      onSessionWarning: async () => { warnings++; },
      concurrency: 1,
      delayMs: 0,
    });
    assert.equal(execCalls, 2, 'stops after 2 consecutive logged-out chunks');
    assert.equal(warnings, 1);
    assert.equal(res.sessionWarningTriggered, true);
    assert.equal(res.aborted, true);
    assert.equal(res.success, 0);
    assert.equal(recorded.runs.length, 0);
    assert.equal(recorded.logs.length, 0);
  });

  test('preferOpenCli keeps sold-out items (isGradeEnabled: false) and skips OpenCLI upfront when sessionProvider returns null', async () => {
    const soldOutItems = [
      { goods_no: 1, goods_name: 'SoldOut1', brand_name: 'B', status: 'SOLDOUT', source: 'like' },
      { goods_no: 2, goods_name: 'SoldOut2', brand_name: 'D', status: 'SOLDOUT', source: 'like' },
    ];
    const okSoldOut = makeDb({ getActiveItems: () => soldOutItems });
    const resSoldOut = await collectPricesForActiveItems({
      dbInstance: okSoldOut.db,
      execFn: () =>
        JSON.stringify([
          { goodsNo: 1, normalPrice: '20,000', salePrice: '15,000', couponPrice: '15,000', myPrice: null, status: '품절', isGradeEnabled: false },
          { goodsNo: 2, normalPrice: '20,000', salePrice: '15,000', couponPrice: '15,000', myPrice: null, status: '품절', isGradeEnabled: false },
        ]),
      fetchFn: async () => { throw new Error('direct parser must not be called for OpenCLI sold-out items'); },
      sessionProvider: async () => 'app_atk=a; app_rtk=r',
      preferOpenCli: true,
      openCliChunkSize: 2,
      delayMs: 0,
    });
    assert.equal(resSoldOut.aborted, false);
    assert.equal(resSoldOut.success, 2);
    assert.equal(resSoldOut.sessionWarningTriggered, false);

    const loggedOut = makeDb();
    let execCalls = 0;
    let warnings = 0;
    const resLoggedOut = await collectPricesForActiveItems({
      dbInstance: loggedOut.db,
      execFn: () => { execCalls++; return '[]'; },
      fetchFn: async (g) => { throw new Error(`HTTP 403 when fetching goods ${g}`); },
      sessionProvider: async () => null,
      preferOpenCli: true,
      onSessionWarning: async () => { warnings++; },
      delayMs: 0,
    });
    assert.equal(execCalls, 0);
    assert.equal(warnings, 1);
    assert.equal(resLoggedOut.aborted, true);
    assert.equal(loggedOut.recorded.runs.length, 0);
  });
});
