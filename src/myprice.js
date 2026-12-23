import { floor10, estimateMemberPrice } from './discovery.js';

/**
 * Reproduces the "나의 할인가" math that the Musinsa product page runs client-side.
 * Verified 109/109 against OpenCLI `musinsa my-prices` on 2026-09-26.
 * @returns {{ myPrice: number, breakdown: object }}
 */
export function computeMyPrice({
  salePrice,
  couponDiscount = 0,
  extraDiscountAmount = 0,
  memberDiscountRate = 0,
  isLimitedDc = false,
  isRestrictedUsePoint = false,
  maxUsePointRate = 0.07,
  memberPoint = 0,
  isPrePoint = false,
  isGivenPoint = false,
  memberSavePointRate = 0,
  savePoint = 0,
  cardPromotions = [],
}) {
  const base = salePrice - couponDiscount - extraDiscountAmount;
  const gradeDiscount = isLimitedDc ? 0 : floor10((base * memberDiscountRate) / 100);
  const afterGrade = base - gradeDiscount;
  const pointMax = isRestrictedUsePoint ? 0 : floor10(afterGrade * maxUsePointRate);
  const pointDiscount = Math.min(pointMax, Math.max(0, memberPoint || 0));
  const basicPrice = afterGrade - pointDiscount;
  const prePointDiscount = isPrePoint
    ? floor10((basicPrice * memberSavePointRate) / 100) + (isGivenPoint ? savePoint || 0 : 0)
    : 0;
  const afterPrePoint = basicPrice - prePointDiscount;
  const eligible = (cardPromotions || []).filter(
    (p) => p && p.isApplicable && afterPrePoint >= (p.minAmount ?? 0)
  );
  const instantDiscount = eligible.length ? Math.max(...eligible.map((p) => p.discountAmount || 0)) : 0;

  return {
    myPrice: afterPrePoint - instantDiscount,
    breakdown: { base, gradeDiscount, pointDiscount, basicPrice, prePointDiscount, instantDiscount },
  };
}

export const USER_AGENT =
  'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/130.0.0.0 Safari/537.36';

const sleep = (ms) => (ms > 0 ? new Promise((r) => setTimeout(r, ms)) : Promise.resolve());

export class SessionExpiredError extends Error {
  constructor(message = 'Musinsa session expired (page reports logged out)') {
    super(message);
    this.name = 'SessionExpiredError';
  }
}

/**
 * @returns {{ detail: object|null, loggedIn: boolean|null } | null} null when __NEXT_DATA__ is absent
 */
export function extractProductDetail(html, goodsNo) {
  const m = String(html || '').match(/<script id="__NEXT_DATA__"[^>]*>([\s\S]*?)<\/script>/);
  if (!m) return null;
  const queries = JSON.parse(m[1]).props?.pageProps?.dehydratedState?.queries || [];
  const detail =
    queries.find((q) => q.queryKey?.[0] === 'Detail' && Number(q.queryKey?.[1]) === Number(goodsNo))?.state?.data
      ?.data ?? null;
  // null = page carried no LoginStatus (unknown); only an explicit false means the session expired.
  const loginStatus = queries.find((q) => q.queryKey?.[0] === 'Detail' && q.queryKey?.[1] === 'LoginStatus')?.state?.data
    ?.data;
  const loggedIn = typeof loginStatus?.loggedIn === 'boolean' ? loginStatus.loggedIn : null;
  return { detail, loggedIn };
}

async function fetchProductPage(goodsNo, headers, fetchFn, retries, backoffBaseMs, onSetCookie) {
  const url = `https://www.musinsa.com/products/${goodsNo}`;
  for (let attempt = 1; attempt <= retries; attempt++) {
    const res = await fetchFn(url, { headers: { ...headers, Accept: 'text/html,application/xhtml+xml' } });
    const setCookies = res.headers?.getSetCookie?.() ?? [];
    if (onSetCookie && setCookies.length) onSetCookie(setCookies);
    if (res.status === 404) return { discontinued: true };
    if (res.ok) {
      const parsed = extractProductDetail(await res.text(), goodsNo);
      if (parsed) return parsed;
    } else if (res.status !== 429) {
      throw new Error(`HTTP ${res.status} when fetching goods ${goodsNo}`);
    }
    // 429 or a 200 page stripped of __NEXT_DATA__ (Musinsa's soft rate limit): back off and retry
    if (attempt < retries) await sleep(2 ** (attempt - 1) * backoffBaseMs);
  }
  throw new Error(`Product page for ${goodsNo} unavailable after ${retries} attempts (rate limited?)`);
}

async function fetchJson(url, headers, fetchFn) {
  const res = await fetchFn(url, { headers: { ...headers, Accept: 'application/json' } });
  if (!res.ok) throw new Error(`HTTP ${res.status} for ${url.split('?')[0]}`);
  return res.json();
}

export const COUPON_API_URL = 'https://api.musinsa.com/api2/coupon/coupons/getUsableCouponsByGoodsNo';

/**
 * Classifies a product's discrete member-grade / reward-point discount policy
 * from its historical post-coupon discount percentages (`(1 - my_price / afterCoupon) * 100`).
 * Using median + discrete tiers prevents one-time card promo spikes (>10.5%) from locking in.
 */
export function classifyPolicyTier(discountPcts = []) {
  if (!Array.isArray(discountPcts) || discountPcts.length === 0) {
    return { tier: 'default', isRestrictedUsePoint: false, isLimitedDc: false };
  }
  const sorted = discountPcts.filter((v) => typeof v === 'number' && Number.isFinite(v)).sort((a, b) => a - b);
  if (sorted.length === 0) {
    return { tier: 'default', isRestrictedUsePoint: false, isLimitedDc: false };
  }
  const med = sorted[Math.floor(sorted.length / 2)];
  if (med < 3.5) {
    return { tier: 'restricted', isRestrictedUsePoint: true, isLimitedDc: med < 0.75 };
  }
  if (med < 7.75) {
    return { tier: 'point_only', isRestrictedUsePoint: false, isLimitedDc: true };
  }
  return { tier: 'grade_and_point', isRestrictedUsePoint: false, isLimitedDc: false };
}

/**
 * Cloud-safe VIP pricing via non-Cloudflare-blocked JSON APIs:
 * combines the liked-list snapshot (like.musinsa.com) with per-item usable coupons (api.musinsa.com).
 * Never fetches www.musinsa.com/products/:id or goods-detail.musinsa.com.
 */
export async function fetchJsonApiPriceInfo(
  likedItem,
  { cookie, fetchFn = fetch, onSetCookie = null, retryDelayMs = 1500, policyTier = null } = {}
) {
  const goodsNo = Number(likedItem.goodsNo);
  const goodsName = likedItem.goodsName || '';
  const brandName = likedItem.brandName || likedItem.brand || '';
  const brandSlug = likedItem.brand || '';
  const imageUrl = likedItem.thumbnail || likedItem.imageUrl || '';
  const url = likedItem.url || `https://www.musinsa.com/products/${goodsNo}`;
  const normalPrice = likedItem.normalPrice ?? null;
  const salePrice = likedItem.salePrice ?? likedItem.price ?? normalPrice;
  const baseCouponPrice = likedItem.couponPrice ?? likedItem.finalPrice ?? salePrice;
  const extraDiscountAmount = Number(likedItem.extraDiscountAmount) || 0;
  const isSoldOut = Boolean(likedItem.isSoldOut || likedItem.status === '품절');

  if (isSoldOut) {
    return {
      goodsNo,
      goodsName,
      brandName,
      imageUrl,
      url,
      normalPrice,
      salePrice,
      couponPrice: baseCouponPrice,
      saleRate: likedItem.saleRate ?? 0,
      myPrice: null,
      estimatedMyPrice: null,
      couponName: '',
      couponDiscount: 0,
      isSoldOut: true,
      discontinued: false,
      priceSource: 'https-json',
    };
  }

  let couponPrice = baseCouponPrice;
  let couponDiscount =
    salePrice && baseCouponPrice != null && baseCouponPrice < salePrice ? salePrice - baseCouponPrice : 0;
  let couponName = couponDiscount > 0 ? '쿠폰 적용가' : '판매가';

  if (brandSlug && salePrice > 0 && cookie) {
    const params = new URLSearchParams({
      goodsNo: String(goodsNo),
      brand: brandSlug,
      comId: brandSlug,
      salePrice: String(salePrice),
    });
    const headers = {
      'User-Agent': USER_AGENT,
      Referer: 'https://www.musinsa.com/',
      Origin: 'https://www.musinsa.com',
      Accept: 'application/json',
      Cookie: cookie,
    };

    let res = null;
    let body = null;
    let networkErr = null;
    for (let attempt = 1; attempt <= 2; attempt++) {
      networkErr = null;
      try {
        res = await fetchFn(`${COUPON_API_URL}?${params}`, { headers });
      } catch (err) {
        networkErr = err;
        if (attempt === 1) {
          await sleep(retryDelayMs);
          continue;
        }
        break;
      }
      const setCookies = res.headers?.getSetCookie?.() ?? [];
      if (onSetCookie && setCookies.length) onSetCookie(setCookies);
      try {
        body = await res.json();
      } catch {
        body = null;
      }
      const errCode = String(body?.meta?.errorCode || '');
      if (res.status === 401 || /AUTH|LOGIN|LOGOUT/i.test(errCode)) {
        throw new SessionExpiredError(`Musinsa coupon API reports logged out (${res.status}${errCode ? ` ${errCode}` : ''})`);
      }
      if ((res.status === 429 || res.status >= 500) && attempt === 1) {
        await sleep(retryDelayMs);
        continue;
      }
      break;
    }

    if (networkErr) {
      console.warn(`[JSON Price Notice] ${goodsNo}: coupon API error (${networkErr.message}); falling back to like price`);
    } else if (!res?.ok || !Array.isArray(body?.data?.list)) {
      console.warn(`[JSON Price Notice] ${goodsNo}: coupon API fallback (HTTP ${res?.status ?? 'unknown'})`);
    } else {
      const coupons = body.data.list;
      const bestCoupon = coupons.reduce(
        (best, c) => ((Number(c?.salePrice) || 0) > (Number(best?.salePrice) || 0) ? c : best),
        null
      );
      const apiCouponDiscount = Number(bestCoupon?.salePrice) || 0;
      const apiCouponPrice = Math.max(0, salePrice - apiCouponDiscount - extraDiscountAmount);

      if (baseCouponPrice == null || apiCouponPrice <= baseCouponPrice) {
        couponPrice = apiCouponPrice;
        if (apiCouponDiscount > 0) {
          couponDiscount = apiCouponDiscount;
          couponName = bestCoupon?.couponName || '쿠폰 적용가';
        } else if (couponPrice < salePrice) {
          couponDiscount = salePrice - couponPrice;
          couponName = '쿠폰 적용가';
        } else {
          couponDiscount = 0;
          couponName = '판매가';
        }
      } else {
        // like.musinsa.com already reflected a lower display coupon price
        couponPrice = baseCouponPrice;
        couponDiscount = Math.max(0, salePrice - baseCouponPrice);
        couponName = couponDiscount > 0 ? '쿠폰 적용가' : '판매가';
      }
    }
  }

  const isRestrictedUsePoint = Boolean(policyTier?.isRestrictedUsePoint);
  const isLimitedDc = Boolean(policyTier?.isLimitedDc);
  const estimatedMyPrice = couponPrice
    ? estimateMemberPrice(couponPrice, isRestrictedUsePoint, { isLimitedDc })
    : null;
  let saleRate = likedItem.saleRate ?? 0;
  if (!saleRate && normalPrice && couponPrice && normalPrice > couponPrice) {
    saleRate = Math.round(((normalPrice - couponPrice) / normalPrice) * 100);
  }

  return {
    goodsNo,
    goodsName,
    brandName,
    imageUrl,
    url,
    normalPrice,
    salePrice,
    couponPrice,
    saleRate,
    myPrice: null,
    estimatedMyPrice,
    isRestrictedUsePoint,
    isLimitedDc,
    couponName,
    couponDiscount,
    isSoldOut: false,
    discontinued: false,
    priceSource: 'https-json',
  };
}

/**
 * Exact personalized myPrice over HTTPS using the logged-in Musinsa cookie.
 * Throws (never guesses) when any input is missing so the caller can fall back.
 */
export async function fetchAuthenticatedPriceInfo(
  goodsNo,
  { cookie, fetchFn = fetch, retries = 4, backoffBaseMs = 2000, onSetCookie = null } = {}
) {
  const headers = { 'User-Agent': USER_AGENT, Referer: 'https://www.musinsa.com/', Cookie: cookie };

  const page = await fetchProductPage(goodsNo, headers, fetchFn, retries, backoffBaseMs, onSetCookie);
  if (page.discontinued) return { status: 404, discontinued: true };
  if (page.loggedIn === false) throw new SessionExpiredError();
  if (page.loggedIn !== true) throw new Error(`Goods ${goodsNo}: login status unknown (no LoginStatus on page)`);
  const det = page.detail;
  if (!det) throw new Error(`No Detail query for goods ${goodsNo}`);

  const gp = det.goodsPrice || {};
  const salePrice = gp.salePrice ?? gp.normalPrice;
  if (!salePrice) throw new Error(`No salePrice for goods ${goodsNo}`);

  const couponParams = new URLSearchParams({
    goodsNo: String(goodsNo),
    brand: det.brand || '',
    comId: det.comId || det.brand || '',
    salePrice: String(salePrice),
  });
  if (det.specialtyCodes?.length) couponParams.set('specialtyCodes', det.specialtyCodes.join(','));

  const [couponRes, promoRes] = await Promise.all([
    fetchJson(`https://api.musinsa.com/api2/coupon/coupons/getUsableCouponsByGoodsNo?${couponParams}`, headers, fetchFn),
    fetchJson(
      `https://goods-detail.musinsa.com/api2/goods/${goodsNo}/card-promotion?brand=${encodeURIComponent(det.brand || '')}`,
      headers,
      fetchFn
    ),
  ]);
  const coupons = couponRes?.data?.list;
  if (!Array.isArray(coupons)) throw new Error(`Unexpected coupon API response for goods ${goodsNo}`);
  const promotions = promoRes?.data?.promotions;
  if (!Array.isArray(promotions)) throw new Error(`Unexpected card-promotion API response for goods ${goodsNo}`);
  const bestCoupon = coupons.reduce((best, c) => ((c.salePrice || 0) > (best?.salePrice || 0) ? c : best), null);

  const isLimitedDc = Boolean(det.isLimitedDc);
  const isRestrictedUsePoint = Boolean(det.isRestrictedUsePoint ?? det.isRestictedUsePoint);
  const { myPrice } = computeMyPrice({
    salePrice,
    couponDiscount: bestCoupon?.salePrice || 0,
    extraDiscountAmount: gp.extraDiscountAmount || 0,
    memberDiscountRate: gp.memberDiscountRate || 0,
    isLimitedDc,
    isRestrictedUsePoint,
    maxUsePointRate: det.maxUsePointRate ?? 0.07,
    memberPoint: det.point?.memberPoint ?? 0,
    isPrePoint: Boolean(det.isPrePoint),
    isGivenPoint: Boolean(det.isGivenPoint),
    memberSavePointRate: gp.memberSavePointRate || 0,
    savePoint: gp.savePoint || 0,
    cardPromotions: promotions,
  });

  const couponPrice = gp.couponPrice ?? salePrice;
  return {
    goodsNo: Number(goodsNo),
    goodsName: det.goodsNm || '',
    brandName: det.brandInfo?.brandName || det.brand || '',
    imageUrl: det.thumbnailImageUrl || det.goodsImage || '',
    url: `https://www.musinsa.com/products/${goodsNo}`,
    normalPrice: gp.normalPrice ?? null,
    salePrice,
    couponPrice,
    saleRate: gp.finalDiscount ?? gp.discountRate ?? 0,
    myPrice,
    estimatedMyPrice: estimateMemberPrice(couponPrice, isRestrictedUsePoint, { isLimitedDc }),
    isRestrictedUsePoint,
    isLimitedDc,
    couponName: bestCoupon?.couponName || '나의 할인가',
    couponDiscount: bestCoupon?.salePrice || 0,
    isSoldOut: Boolean(det.isSoldOut || det.goodsSaleType === 'SOLDOUT'),
    discontinued: false,
    priceSource: 'https-auth',
  };
}
