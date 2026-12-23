import {trackingFromLogs,priceSignalEligibility} from './price-observation.js';
import { db } from './db.js';
import { execSync } from 'node:child_process';
import { getExecOptions } from './env.js';
import { mapConcurrent } from './pool.js';
import { estimateMemberPrice } from './discovery.js';
import { fetchAuthenticatedPriceInfo, fetchJsonApiPriceInfo, classifyPolicyTier } from './myprice.js';
import { formatSessionSummary } from './session.js';

const USER_AGENT =
  'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/130.0.0.0 Safari/537.36';

/**
 * Pre-warms the Chrome browser with Musinsa session in the background.
 * Triggers silent auto-refresh of login tokens and ensures OpenCLI bridge is responsive.
 * @param {object} options
 * @returns {Promise<boolean>}
 */
export async function prewarmMusinsaSession({
  execFn = execSync,
  waitMs = 3000,
  platform = process.platform,
} = {}) {
  if (platform !== 'darwin') {
    return false;
  }
  try {
    // Open in background (-g) without stealing window focus
    execFn('open -g -a "Google Chrome" "https://www.musinsa.com"', { stdio: 'ignore' });
    if (waitMs > 0) {
      await new Promise((resolve) => setTimeout(resolve, waitMs));
    }
    return true;
  } catch (err) {
    // Non-fatal: if Chrome isn't installed or running in a headless sandbox
    console.warn(`⚠️ [Session Pre-warm Notice] Could not pre-warm Chrome: ${err.message}`);
    return false;
  }
}

export async function fetchProductPriceInfo(goodsNo, cookieHeader = '', retries = 4, backoffBaseMs = 2000) {

  const url = `https://www.musinsa.com/products/${goodsNo}`;
  const headers = {
    'User-Agent': USER_AGENT,
    Accept: 'text/html,application/xhtml+xml,application/xml;q=0.9,*/*;q=0.8',
    'Accept-Language': 'ko-KR,ko;q=0.9,en-US;q=0.8,en;q=0.7',
    Referer: 'https://www.musinsa.com/',
  };
  if (cookieHeader) {
    headers['Cookie'] = cookieHeader;
  }

  for (let attempt = 1; attempt <= retries; attempt++) {
    try {
      const response = await fetch(url, { headers });

      if (response.status === 404) {
        return { status: 404, discontinued: true };
      }

      if (response.status === 429) {
        if (attempt === retries) {
          throw new Error(`HTTP 429 Rate Limited on goods ${goodsNo} after ${retries} attempts`);
        }
        const waitTime = Math.pow(2, attempt - 1) * backoffBaseMs + Math.floor(Math.random() * 500);
        console.warn(
          `⏳ [RateLimit 429] Waiting ${(waitTime / 1000).toFixed(1)}s before retrying goods ${goodsNo} (attempt ${attempt}/${retries})...`
        );
        await new Promise((r) => setTimeout(r, waitTime));
        continue;
      }

      if (!response.ok) {
        throw new Error(`HTTP ${response.status} when fetching goods ${goodsNo}`);
      }

      const html = await response.text();
      const nextDataMatch = html.match(/<script id="__NEXT_DATA__"[^>]*>([\s\S]*?)<\/script>/);

      if (!nextDataMatch) {
        throw new Error(`Could not find __NEXT_DATA__ for goods ${goodsNo}`);
      }

      const nextData = JSON.parse(nextDataMatch[1]);
      const queries = nextData.props?.pageProps?.dehydratedState?.queries || [];
      const detailQuery = queries.find(
        (q) => q.queryKey?.[0] === 'Detail' && Number(q.queryKey?.[1]) === Number(goodsNo)
      );

      const detail = detailQuery?.state?.data?.data;
      if (!detail) {
        return {
          goodsNo: Number(goodsNo),
          goodsName: 'Unknown Product',
          brandName: '',
          normalPrice: null,
          salePrice: null,
          couponPrice: null,
          saleRate: null,
          myPrice: null,
          estimatedMyPrice: null,
          isRestrictedUsePoint: false,
          isLimitedDc: false,
          isSoldOut: false,
        };
      }

      const gp = detail.goodsPrice || {};
      const normalPrice = gp.normalPrice ?? null;
      const salePrice = gp.salePrice ?? normalPrice;
      const couponPrice = gp.couponPrice ?? gp.finalPrice ?? salePrice;
      const finalPrice = gp.finalPrice ?? couponPrice ?? salePrice;
      const finalDiscount = gp.finalDiscount ?? gp.discountRate ?? 0;
      const isSoldOut = Boolean(detail.isSoldOut || detail.goodsSaleType === 'SOLDOUT');
      const isRestrictedUsePoint = Boolean(detail.isRestrictedUsePoint ?? detail.isRestictedUsePoint);
      const isLimitedDc = Boolean(
        detail.isLimitedDc ??
        detail.goodsPrice?.isLimitedDc ??
        detail.isRestrictedMemberDiscount ??
        (detail.isGradeDiscountEligible === false)
      );
      const estimatedMyPrice = estimateMemberPrice(couponPrice, isRestrictedUsePoint, { isLimitedDc });

      let couponDiscount = 0;
      let couponName = '';
      if (salePrice && couponPrice && couponPrice < salePrice) {
        couponDiscount = salePrice - couponPrice;
        couponName = '쿠폰 적용가';
      }

      const brandName = detail.brandInfo?.brandName || detail.brand || '';

      return {
        goodsNo: Number(goodsNo),
        goodsName: detail.goodsNm || '',
        brandName,
        imageUrl: detail.thumbnailImageUrl || detail.goodsImage || '',
        url,
        normalPrice,
        salePrice,
        couponPrice,
        saleRate: finalDiscount,
        myPrice: null, // Public unauthenticated fetch cannot know member discount
        estimatedMyPrice,
        isRestrictedUsePoint,
        isLimitedDc,
        couponName,
        couponDiscount,
        isSoldOut,
        discontinued: false,
      };
    } catch (err) {
      if (attempt === retries) throw err;
      await new Promise((r) => setTimeout(r, attempt * 1000));
    }
  }

  throw new Error(`Failed to fetch product ${goodsNo} after ${retries} attempts`);
}

const AUTH_MAX_CONSECUTIVE_FAILURES = 3;

/**
 * Stage 1 of VIP price collection: exact myPrice over authenticated HTTPS.
 * Sequential with a delay — concurrent product-page requests get soft rate-limited
 * (HTTP 200 without __NEXT_DATA__). On SessionExpiredError the cookie is refreshed once.
 */
export async function collectAuthenticatedPrices({
  goodsNos,
  sessionProvider,
  authFetchFn = fetchAuthenticatedPriceInfo,
  authDelayMs = 700,
  into = new Map(),
}) {
  const getCookie = async (refresh) => {
    try {
      return await sessionProvider(refresh ? { refresh: true, failedCookie: cookie } : { refresh: false });
    } catch (err) {
      console.warn(`[HTTPS Auth Notice] Session provider failed: ${err.message}`);
      return null;
    }
  };

  let cookie = await getCookie(false);
  if (sessionProvider.describe) {
    console.log(`🔐 [Session] ${cookie ? 'ready' : 'unavailable'} — ${formatSessionSummary(sessionProvider.describe())}`);
  }
  if (!cookie) return into;
  // A rotated cookie seen on any product-page response is used from the next request on.
  const onSetCookie = sessionProvider.absorb
    ? (headers) => {
        const absorbed = sessionProvider.absorb(headers);
        if (absorbed?.cookie) cookie = absorbed.cookie;
      }
    : undefined;
  let refreshed = false;
  let consecutiveFailures = 0;

  for (let i = 0; i < goodsNos.length; i++) {
    const goodsNo = goodsNos[i];
    try {
      into.set(goodsNo, await authFetchFn(goodsNo, { cookie, onSetCookie }));
      consecutiveFailures = 0;
    } catch (err) {
      if (err?.name === 'SessionExpiredError') {
        if (refreshed) {
          console.warn('[HTTPS Auth Notice] Session still expired after refresh; falling back for remaining items.');
          break;
        }
        refreshed = true;
        cookie = await getCookie(true);
        if (!cookie) {
          console.warn('[HTTPS Auth Notice] Session expired and could not be refreshed; falling back for remaining items.');
          break;
        }
        i--; // retry the same item with the fresh cookie
        continue;
      }
      console.warn(`[HTTPS Auth Notice] ${goodsNo}: ${err.message}`);
      if (++consecutiveFailures >= AUTH_MAX_CONSECUTIVE_FAILURES) {
        console.warn(
          `⚡ [HTTPS Auth CircuitBreaker] ${consecutiveFailures} consecutive failures (rate limit or page change?). Leaving ${goodsNos.length - i - 1} items for fallback.`
        );
        break;
      }
    }
    if (authDelayMs > 0 && i < goodsNos.length - 1) {
      await new Promise((r) => setTimeout(r, authDelayMs));
    }
  }
  return into;
}

/**
 * Stage 1 (cloud-safe default): VIP price collection via non-Cloudflare-blocked JSON APIs.
 * Uses the liked-list snapshot from like.musinsa.com + usable coupons from api.musinsa.com.
 * Sold-out items short-circuit without calling the coupon API.
 * On SessionExpiredError the cookie is refreshed once and the item is retried.
 */
export async function collectJsonApiPrices({
  goodsNos,
  likedPriceMap,
  sessionProvider,
  jsonFetchFn = fetchJsonApiPriceInfo,
  policyTierMap = null,
  delayMs = 300,
  concurrency = 2,
  into = new Map(),
}) {
  const getCookie = async (refresh, failedCookie = null) => {
    try {
      return await sessionProvider(refresh ? { refresh: true, failedCookie } : { refresh: false });
    } catch (err) {
      console.warn(`[HTTPS JSON Notice] Session provider failed: ${err.message}`);
      return null;
    }
  };

  let cookie = await getCookie(false);
  if (sessionProvider.describe) {
    console.log(`🔐 [Session] ${cookie ? 'ready' : 'unavailable'} — ${formatSessionSummary(sessionProvider.describe())}`);
  }
  if (!cookie) return into;

  const onSetCookie = sessionProvider.absorb
    ? (headers) => {
        const absorbed = sessionProvider.absorb(headers);
        if (absorbed?.cookie) cookie = absorbed.cookie;
      }
    : undefined;

  let refreshPromise = null;
  let refreshedOnce = false;
  let sessionDead = false;

  const refreshCookieOnce = async (failedCookie) => {
    if (sessionDead) return null;
    if (refreshedOnce) {
      sessionDead = true;
      return null;
    }
    if (!refreshPromise) {
      refreshPromise = (async () => {
        refreshedOnce = true;
        const fresh = await getCookie(true, failedCookie);
        if (fresh) {
          cookie = fresh;
          return fresh;
        }
        sessionDead = true;
        return null;
      })();
    }
    return await refreshPromise;
  };

  const targets = [];
  for (const goodsNo of goodsNos) {
    const likedItem = likedPriceMap?.get(goodsNo);
    if (!likedItem) {
      console.warn(`[HTTPS JSON Notice] ${goodsNo}: missing from likedPriceMap; skipping HTML PDP fetch.`);
      continue;
    }
    targets.push({ goodsNo, likedItem });
  }

  await mapConcurrent(targets, Math.max(1, concurrency), async ({ goodsNo, likedItem }) => {
    if (sessionDead) return;
    const isSoldOut = Boolean(likedItem.isSoldOut || likedItem.status === '품절');
    const attemptCookie = cookie;
    const policyTier = policyTierMap?.get(goodsNo) ?? null;
    try {
      into.set(goodsNo, await jsonFetchFn(likedItem, { cookie: attemptCookie, onSetCookie, policyTier }));
    } catch (err) {
      if (err?.name === 'SessionExpiredError') {
        const fresh = await refreshCookieOnce(attemptCookie);
        if (!fresh) {
          console.warn('[HTTPS JSON Notice] Session expired and could not be refreshed; stopping remaining coupon fetches.');
          return;
        }
        try {
          into.set(goodsNo, await jsonFetchFn(likedItem, { cookie: fresh, onSetCookie, policyTier }));
        } catch (retryErr) {
          if (retryErr?.name === 'SessionExpiredError') {
            sessionDead = true;
            console.warn('[HTTPS JSON Notice] Session still expired after refresh; stopping remaining items.');
          } else {
            console.warn(`[HTTPS JSON Notice] ${goodsNo}: ${retryErr.message}`);
          }
        }
      } else {
        console.warn(`[HTTPS JSON Notice] ${goodsNo}: ${err.message}`);
      }
    }
    if (!isSoldOut && delayMs > 0 && !sessionDead) {
      await new Promise((r) => setTimeout(r, delayMs));
    }
  });

  return into;
}

export async function collectPricesForActiveItems({
  concurrency = 3,
  delayMs = 250,
  onProgress = null,
  openCliTimeoutMs = 25000,
  openCliChunkSize = 2,
  dbInstance = db,
  execFn = execSync,
  fetchFn = fetchProductPriceInfo,
  prewarmFn = null,
  enableSelfHealing = false,
  onSessionWarning = null,
  items = null,
  source = null,
  skipOpenCli = false,
  preferOpenCli = false,
  sessionProvider = null,
  authFetchFn = fetchAuthenticatedPriceInfo,
  authDelayMs = 700,
  likedPriceMap = null,
  jsonFetchFn = fetchJsonApiPriceInfo,
  jsonDelayMs = 300,
  jsonConcurrency = 2,
  forceHttpsAuth = false,
  // Deferred runs only: the liked list was synced this run, so an all-HTTPS price run needs no awake upgrade.
  likesSynced = false,
} = {}) {
  let activeItems;
  if (items) {
    activeItems = items;
  } else if (source === 'discovery') {
    activeItems = dbInstance.getDiscoveredActiveItems ? dbInstance.getDiscoveredActiveItems() : [];
  } else if (source === 'like') {
    activeItems = dbInstance.getActiveVipItems ? dbInstance.getActiveVipItems() : [];
  } else {
    activeItems = dbInstance.getActiveItems();
  }

  const today = new Date().toISOString().split('T')[0];

  const results = {
    date: today,
    total: activeItems.length,
    success: 0,
    failed: 0,
    priceDropped: [],
    restocked: [],
    newlySoldOut: [],
    discontinued: [],
    items: [],
    sessionWarningTriggered: false,
    authPriced: 0,
    aborted: false,
    abortReason: null,
    // 'full' = every VIP item has an authenticated price (HTTPS or OpenCLI); a deferred run counts
    // only if it also synced the liked list. 'deferred' = OpenCLI intentionally skipped (Mac asleep /
    // DarkWake) and HTTPS did not cover everything. 'degraded' = OpenCLI attempted but failed -> direct parser.
    mode: 'full',
  };

  const startTime = Date.now();

  // Try batching via OpenCLI my-prices first with Circuit Breaker (strictly VIP items)
  let openCliPriceMap = new Map();
  const vipItems = activeItems.filter((it) => it.source !== 'discovery');
  const vipGoodsNos = vipItems.map((it) => it.goods_no);
  let consecutiveOpenCliErrors = 0;

  // Stage 1: authenticated HTTPS with the cached Musinsa session (no browser needed).
  // Uses JSON APIs (like.musinsa.com + api.musinsa.com coupons) when likedPriceMap is available,
  // falling back to legacy HTML product fetch only when --force-https-auth or no likedPriceMap is passed.
  const authPriceMap = new Map();
  let skipOpenCliDueToAuth = false;
  const useJsonApiStage1 = Boolean(likedPriceMap && !forceHttpsAuth);
  if (sessionProvider && vipGoodsNos.length > 0 && (!preferOpenCli || skipOpenCli)) {
    if (useJsonApiStage1) {
      let policyTierMap = null;
      if (typeof dbInstance.getHistoricalPostCouponRatios === 'function') {
        const ratioMap = dbInstance.getHistoricalPostCouponRatios(vipGoodsNos);
        policyTierMap = new Map(vipGoodsNos.map((g) => [g, classifyPolicyTier(ratioMap.get(g) || [])]));
      }
      await collectJsonApiPrices({
        goodsNos: vipGoodsNos,
        likedPriceMap,
        sessionProvider,
        jsonFetchFn,
        policyTierMap,
        delayMs: jsonDelayMs,
        concurrency: jsonConcurrency,
        into: authPriceMap,
      });
      results.authPriced = authPriceMap.size;
      console.log(`🔐 [HTTPS JSON] ${authPriceMap.size}/${vipGoodsNos.length} VIP items priced via JSON API.`);
    } else {
      await collectAuthenticatedPrices({ goodsNos: vipGoodsNos, sessionProvider, authFetchFn, authDelayMs, into: authPriceMap });
      results.authPriced = authPriceMap.size;
      console.log(`🔐 [HTTPS Auth] ${authPriceMap.size}/${vipGoodsNos.length} VIP items priced via authenticated HTTPS.`);
    }
  } else if (preferOpenCli && !skipOpenCli && vipGoodsNos.length > 0) {
    if (sessionProvider) {
      let verifiedCookie = null;
      try {
        verifiedCookie = await sessionProvider({ refresh: false });
      } catch {}
      if (!verifiedCookie) {
        skipOpenCliDueToAuth = true;
        results.sessionWarningTriggered = true;
        console.warn(`⚠️ [OpenCLI Auth] No logged-in Musinsa session in cache or Chrome; skipping OpenCLI batch.`);
        if (onSessionWarning) {
          try {
            await onSessionWarning({
              reason: 'Chrome 무신사 로그인 세션이 만료되었거나 로그아웃 상태입니다.',
            });
          } catch (warnErr) {
            console.warn(`[Warning Handler Error] ${warnErr.message}`);
          }
        }
      }
    }
    if (!skipOpenCliDueToAuth) {
      console.log(`⚡ [OpenCLI First] Skipping Stage 1 HTTPS product fetch for ${vipGoodsNos.length} VIP items.`);
    }
  }
  // Stage 2 (OpenCLI) and Stage 3 (direct parser) only handle what Stage 1 left behind.
  const remainingVipGoodsNos = vipGoodsNos.filter((g) => !authPriceMap.has(g));
  const jsonStageCoveredAllLiked =
    useJsonApiStage1 &&
    authPriceMap.size > 0 &&
    vipGoodsNos.every((g) => authPriceMap.has(g) || !likedPriceMap.has(g));

  if (skipOpenCli && vipGoodsNos.length > 0) {
    // 'full' (no awake upgrade) only when this run also synced the liked list and HTTPS priced every VIP item
    // (or every liked item present in likedPriceMap when using the JSON API pipeline).
    results.mode = likesSynced && (remainingVipGoodsNos.length === 0 || jsonStageCoveredAllLiked) ? 'full' : 'deferred';
    if (remainingVipGoodsNos.length > 0 && !jsonStageCoveredAllLiked) {
      console.warn(
        `⏸ [OpenCLI Deferred] Browser bridge unavailable (Mac asleep/DarkWake). Skipping OpenCLI for ${remainingVipGoodsNos.length} VIP items; using fast direct parser.`
      );
    }
  }

  // Pre-warm Chrome Musinsa session in background before batching VIP items
  if (!skipOpenCli && !skipOpenCliDueToAuth && remainingVipGoodsNos.length > 0 && prewarmFn) {
    try {
      console.log('🌅 Pre-warming Chrome Musinsa session in background...');
      await prewarmFn({ waitMs: process.env.NODE_ENV === 'test' ? 0 : 3000 });
    } catch (pwErr) {
      console.warn(`[Pre-warm Notice] Pre-warm failed: ${pwErr.message}`);
    }
  }

  const ingestOpenCliList = (list) => {
    if (!Array.isArray(list) || list.length === 0) return { loggedOut: false, count: 0 };
    const inStock = list.filter((it) => it.status !== '품절');
    if (inStock.length > 0 && inStock.every((it) => it.isGradeEnabled === false)) {
      return { loggedOut: true, count: 0 };
    }
    let count = 0;
    for (const it of list) {
      const isSoldOut = it.status === '품절';
      if (!isSoldOut && it.isGradeEnabled === false) continue;
      openCliPriceMap.set(Number(it.goodsNo), {
        normalPrice: Number(String(it.normalPrice).replace(/[^0-9]/g, '')) || null,
        salePrice: Number(String(it.salePrice).replace(/[^0-9]/g, '')) || null,
        couponPrice: Number(String(it.couponPrice).replace(/[^0-9]/g, '')) || null,
        myPrice: Number(String(it.myPrice).replace(/[^0-9]/g, '')) || null,
        isSoldOut,
      });
      count++;
    }
    return { loggedOut: false, count };
  };

  for (let i = 0; skipOpenCli || skipOpenCliDueToAuth ? false : i < remainingVipGoodsNos.length; i += openCliChunkSize) {
    if (consecutiveOpenCliErrors >= 2) {
      console.warn(
        `⚡ [OpenCLI CircuitBreaker] 2 consecutive OpenCLI batch failures/timeouts. Skipping remaining ${remainingVipGoodsNos.length - i} items and proceeding to fast direct parser.`
      );
      results.sessionWarningTriggered = true;
      if (onSessionWarning) {
        try {
          await onSessionWarning({
            reason: 'OpenCLI 브라우저 세션 실패 또는 무신사 로그아웃 2회 연속 발생 (서킷 브레이커 작동)',
          });
        } catch (warnErr) {
          console.warn(`[Warning Handler Error] ${warnErr.message}`);
        }
      }
      break;
    }

    const chunk = remainingVipGoodsNos.slice(i, i + openCliChunkSize).join(',');
    try {
      const raw = execFn(
        `opencli musinsa my-prices "${chunk}" -f json`,
        getExecOptions({
          encoding: 'utf-8',
          timeout: openCliTimeoutMs,
        })
      );
      const jsonStart = raw ? raw.indexOf('[') : -1;
      if (jsonStart !== -1) {
        const list = JSON.parse(raw.slice(jsonStart));
        const parsed = ingestOpenCliList(list);
        if (parsed.loggedOut) {
          consecutiveOpenCliErrors++;
          console.warn(`[OpenCLI Notice] Chrome Musinsa session appears logged out (isGradeEnabled=false) (${consecutiveOpenCliErrors}/2).`);
        } else {
          consecutiveOpenCliErrors = 0; // reset on success
        }
      } else {
        consecutiveOpenCliErrors++;
        console.warn(`[OpenCLI Notice] Browser bridge returned non-JSON output (${consecutiveOpenCliErrors}/2).`);
      }
    } catch (err) {
      // If first failure and self-healing enabled, attempt session pre-warm and retry this chunk once
      if (enableSelfHealing && consecutiveOpenCliErrors === 0 && prewarmFn) {
        console.warn(`[OpenCLI Notice] First batch failed. Attempting self-healing session pre-warm and retry...`);
        try {
          await prewarmFn({ waitMs: process.env.NODE_ENV === 'test' ? 0 : 4000 });
          const retryRaw = execFn(
            `opencli musinsa my-prices "${chunk}" -f json`,
            getExecOptions({
              encoding: 'utf-8',
              timeout: openCliTimeoutMs,
            })
          );
          const retryJsonStart = retryRaw ? retryRaw.indexOf('[') : -1;
          if (retryJsonStart !== -1) {
            const list = JSON.parse(retryRaw.slice(retryJsonStart));
            const parsed = ingestOpenCliList(list);
            if (!parsed.loggedOut) {
              consecutiveOpenCliErrors = 0;
              continue; // recovered successfully!
            }
            console.warn(`[OpenCLI Notice] Chrome Musinsa session appears logged out after retry (isGradeEnabled=false).`);
          }
        } catch (retryErr) {
          // Self-healing attempt failed; fall through to increment error count
        }
      }
      consecutiveOpenCliErrors++;
      console.warn(`[OpenCLI Notice] Browser bridge batch error (${consecutiveOpenCliErrors}/2): ${err.message}`);
    }
  }


  if (!skipOpenCli && vipGoodsNos.length > 0 && remainingVipGoodsNos.length === 0) {
    results.mode = 'full'; // every VIP item has an authenticated HTTPS price
  } else if (!skipOpenCli && remainingVipGoodsNos.length > 0) {
    results.mode = results.sessionWarningTriggered || openCliPriceMap.size === 0 ? 'degraded' : 'full';
  }

  let completedCount = 0;
  let consecutiveDirect403 = 0;
  let directCircuitBroken = false;
  const orderedItems = new Array(activeItems.length);


  await mapConcurrent(activeItems, concurrency, async (item, itemIndex) => {
    try {
      let priceInfo;
      const authData = authPriceMap.get(item.goods_no);
      const liveData = openCliPriceMap.get(item.goods_no);

      if (authData) {
        priceInfo = authData;
      } else if (liveData && (liveData.myPrice || liveData.isSoldOut)) {
        priceInfo = {
          goodsNo: item.goods_no,
          goodsName: item.goods_name,
          brandName: item.brand_name,
          normalPrice: liveData.normalPrice,
          salePrice: liveData.salePrice,
          couponPrice: liveData.couponPrice,
          myPrice: liveData.myPrice,
          estimatedMyPrice: liveData.couponPrice ? estimateMemberPrice(liveData.couponPrice, false) : null,
          couponName: '나의 할인가',
          couponDiscount: liveData.couponPrice && liveData.salePrice ? liveData.salePrice - liveData.couponPrice : 0,
          isSoldOut: liveData.isSoldOut,
          discontinued: false,
        };
      } else {
        if (useJsonApiStage1 && item.source !== 'discovery') {
          // Do not hit Cloudflare-blocked www.musinsa.com/products/:id for items absent from likedPriceMap
          // (e.g., manual watch items or 1-3 item likes shortfall).
          results.failed++;
          completedCount++;
          return;
        }
        if (directCircuitBroken) {
          results.failed++;
          completedCount++;
          return;
        }
        try {
          priceInfo = await fetchFn(item.goods_no);
          consecutiveDirect403 = 0;
        } catch (directErr) {
          if (/HTTP 403\b/.test(directErr?.message || '')) {
            consecutiveDirect403++;
            if (consecutiveDirect403 >= 5 && !directCircuitBroken) {
              directCircuitBroken = true;
              console.warn(
                `⚡ [Direct Parser CircuitBreaker] 5 consecutive HTTP 403 blocks. Skipping remaining direct fetches.`
              );
            }
          } else {
            consecutiveDirect403 = 0;
          }
          throw directErr;
        }
      }

      if (priceInfo.discontinued) {
        dbInstance.updateItemStatus(item.goods_no, 'DISCONTINUED');
        results.discontinued.push(item);
        completedCount++;
        if (onProgress) {
          onProgress({ current: completedCount, total: activeItems.length, item, priceInfo });
        }
        return;
      }

      if (priceInfo.goodsName) {
        dbInstance.updateItemDetails(item.goods_no, priceInfo.goodsName, priceInfo.brandName, priceInfo.imageUrl || item.image_url);
      }

      // Check status changes (Restock / Soldout)
      const prevPriceLog = dbInstance.getLatestPrice(item.goods_no);
      // Price-drop baseline: latest log *before today*, so a same-day re-run (deferred -> full
      // upgrade) compares against yesterday's snapshot instead of this morning's estimate.
      const baselinePriceLog = dbInstance.getLatestPriceBefore
        ? dbInstance.getLatestPriceBefore(item.goods_no, today)
        : prevPriceLog;
      const wasSoldOut = prevPriceLog ? Boolean(prevPriceLog.is_sold_out) : item.status === 'SOLDOUT';

      if (wasSoldOut && !priceInfo.isSoldOut) {
        dbInstance.updateItemStatus(item.goods_no, 'ACTIVE');
        results.restocked.push({ item, priceInfo });
      } else if (!wasSoldOut && priceInfo.isSoldOut) {
        dbInstance.updateItemStatus(item.goods_no, 'SOLDOUT');
        results.newlySoldOut.push({ item, priceInfo });
      }

      // Lowest price tracking for both VIP and discovery catalog items (executed BEFORE price drop check)
      let lowestMyPrice = item.lowest_my_price;
      let lowestSalePrice = item.lowest_sale_price;

      const hasNewLowestMyPrice = Boolean(priceInfo.myPrice && (!lowestMyPrice || priceInfo.myPrice < lowestMyPrice));
      const hasNewLowestSalePrice = Boolean(!priceInfo.myPrice && priceInfo.salePrice && (!lowestSalePrice || priceInfo.salePrice < lowestSalePrice));
      const hasNewLowestEstimated = Boolean(
        (item.source === 'discovery' || priceInfo.myPrice == null) &&
        priceInfo.estimatedMyPrice &&
        (!item.lowest_estimated_price || priceInfo.estimatedMyPrice < item.lowest_estimated_price)
      );

      if (hasNewLowestMyPrice || hasNewLowestSalePrice) {
        if (hasNewLowestMyPrice) {
          lowestMyPrice = priceInfo.myPrice;
        }
        if (hasNewLowestSalePrice) {
          lowestSalePrice = priceInfo.salePrice;
        }
        dbInstance.updateLowestPrice(item.goods_no, lowestMyPrice, lowestSalePrice, today);
      }
      if (hasNewLowestEstimated && dbInstance.updateLowestEstimatedPrice) {
        dbInstance.updateLowestEstimatedPrice(item.goods_no, priceInfo.estimatedMyPrice, today);
      }

      // Check for price drop: compare like-for-like (my_price -> observed coupon_price -> sale_price)
      const comparisonKey =
        item.source === 'discovery'
          ? 'estimated_my_price'
          : priceInfo.myPrice && baselinePriceLog?.my_price
            ? 'my_price'
            : priceInfo.couponPrice && baselinePriceLog?.coupon_price
              ? 'coupon_price'
              : 'sale_price';
      const currentComparisonValue =
        comparisonKey === 'my_price'
          ? priceInfo.myPrice
          : comparisonKey === 'coupon_price'
            ? priceInfo.couponPrice
            : comparisonKey === 'sale_price'
              ? priceInfo.salePrice
              : priceInfo.estimatedMyPrice;
      const baselineObservedAt =
        comparisonKey === 'my_price'
          ? baselinePriceLog?.my_observed_at
          : comparisonKey === 'estimated_my_price'
            ? baselinePriceLog?.estimated_observed_at
            : baselinePriceLog?.sale_observed_at;
      const currentComparison = { date: today, created_at: new Date().toISOString(), [comparisonKey]: currentComparisonValue };
      const comparison = trackingFromLogs(
        baselinePriceLog ? [{ ...baselinePriceLog, created_at: baselineObservedAt || baselinePriceLog.created_at }, currentComparison] : [],
        { priceOf: (r) => r[comparisonKey], basisOf: () => comparisonKey }
      );
      if (baselinePriceLog && priceSignalEligibility(comparison, { price: currentComparison[comparisonKey], basis: comparisonKey }).dropAmt > 0) {
        if (item.source === 'discovery') {
          // Like-for-like comparison for estimated prices
          const prevEst = baselinePriceLog.estimated_my_price;
          if (prevEst && priceInfo.estimatedMyPrice && priceInfo.estimatedMyPrice < prevEst) {
            const dropAmount = prevEst - priceInfo.estimatedMyPrice;
            const dropRate = Math.round((dropAmount / prevEst) * 100);
            results.priceDropped.push({
              item,
              priceInfo,
              priceType: 'estimated',
              prevPrice: prevEst,
              currentPrice: priceInfo.estimatedMyPrice,
              dropAmount,
              dropRate,
              isNewLowest: Boolean(hasNewLowestEstimated && item.lowest_estimated_price),
            });
          }
        } else if (priceInfo.myPrice && baselinePriceLog.my_price) {
          // Both have authentic personalized prices: compare myPrice
          if (priceInfo.myPrice < baselinePriceLog.my_price) {
            const dropAmount = baselinePriceLog.my_price - priceInfo.myPrice;
            const dropRate = Math.round((dropAmount / baselinePriceLog.my_price) * 100);
            results.priceDropped.push({
              item,
              priceInfo,
              priceType: 'myPrice',
              prevPrice: baselinePriceLog.my_price,
              currentPrice: priceInfo.myPrice,
              dropAmount,
              dropRate,
              isNewLowest: Boolean(hasNewLowestMyPrice && item.lowest_my_price),
            });
          }
        } else if (priceInfo.couponPrice && baselinePriceLog.coupon_price) {
          // Observed coupon price comparison (cloud JSON API primary drop signal)
          if (priceInfo.couponPrice < baselinePriceLog.coupon_price) {
            const dropAmount = baselinePriceLog.coupon_price - priceInfo.couponPrice;
            const dropRate = Math.round((dropAmount / baselinePriceLog.coupon_price) * 100);
            results.priceDropped.push({
              item,
              priceInfo,
              priceType: 'couponPrice',
              prevPrice: baselinePriceLog.coupon_price,
              currentPrice: priceInfo.couponPrice,
              dropAmount,
              dropRate,
              isNewLowest: Boolean(hasNewLowestEstimated && item.lowest_estimated_price),
            });
          }
        } else if (priceInfo.salePrice && baselinePriceLog.sale_price) {
          // At least one snapshot lacks couponPrice/myPrice: compare public salePrice
          if (priceInfo.salePrice < baselinePriceLog.sale_price) {
            const dropAmount = baselinePriceLog.sale_price - priceInfo.salePrice;
            const dropRate = Math.round((dropAmount / baselinePriceLog.sale_price) * 100);
            results.priceDropped.push({
              item,
              priceInfo,
              priceType: 'salePrice',
              prevPrice: baselinePriceLog.sale_price,
              currentPrice: priceInfo.salePrice,
              dropAmount,
              dropRate,
              isNewLowest: Boolean(hasNewLowestSalePrice && item.lowest_sale_price),
            });
          }
        }
      }

      // Record in price_logs
      dbInstance.recordPriceLog({
        goods_no: item.goods_no,
        date: today,
        normal_price: priceInfo.normalPrice,
        sale_price: priceInfo.salePrice,
        coupon_price: priceInfo.couponPrice,
        sale_rate: priceInfo.saleRate || 0,
        my_price: priceInfo.myPrice,
        estimated_my_price: priceInfo.estimatedMyPrice,
        coupon_name: priceInfo.couponName,
        coupon_discount: priceInfo.couponDiscount,
        member_discount: 0,
        point_discount: 0,
        is_sold_out: priceInfo.isSoldOut,
      });

      results.success++;
      orderedItems[itemIndex] = priceInfo;

      completedCount++;
      if (onProgress) {
        onProgress({
          current: completedCount,
          total: activeItems.length,
          item,
          priceInfo,
        });
      }

      if (delayMs > 0) {
        await new Promise((r) => setTimeout(r, delayMs));
      }
    } catch (err) {
      results.failed++;
      completedCount++;
      console.error(`\n[Error] Failed to collect price for ${item.goods_no} (${item.goods_name}):`, err.message);
    }
  });

  // Preserve index correlation in results.items
  results.items = orderedItems.filter(Boolean);

  const durationMs = Date.now() - startTime;
  results.durationMs = durationMs;

  if (activeItems.length > 0 && results.success === 0 && results.discontinued.length === 0) {
    results.aborted = true;
    results.abortReason = 'zero_items_collected';
    return results;
  }

  dbInstance.recordDailyRun({
    date: today,
    total_tracked: results.success,
    price_dropped_count: results.priceDropped.length,
    restocked_count: results.restocked.length,
    duration_ms: durationMs,
    mode: results.mode,
  });

  return results;
}
