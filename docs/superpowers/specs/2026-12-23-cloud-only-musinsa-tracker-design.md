# Cloud VIP Point Calibration & Dashboard Basis Fix Design (2026-12-23)

이미 `main`에 반영된 클라우드 JSON API 전환(`99b5107`, `a2861d6`) 위에, ① 찜 상품 적립금·등급 할인 추정 정확도 보정, ② 대시보드 `lowMy` 교차 기준 오염 버그 수정, ③ `daily.yml` 실행 중 세션 만료 텔레그램 알림 보강만 얹습니다.

## 요청 이해 내용
| # | 요청 | 결과 |
|---|---|---|
| 1 | "적립금도 추정치로 보정할 수 있나?" | 현재 `fetchJsonApiPriceInfo`가 모든 찜 상품에 일괄 8.4%(`estimateMemberPrice(couponPrice, false)`)를 빼는 대신, DB 과거 실측 `my_price` 중앙값으로 상품별 적립금·등급 적용 등급을 분류해 보정한 `estimated_my_price`를 기록함 |
| 2 | "최근 커밋을 확인하고, 이 설계가 유효한지 검증해줘" / "설계를 수정해줘." | `99b5107`·`a2861d6`에서 이미 완료된 클라우드 전환·`cloud-renew-cookie`·`actions-probe.js`·4910 아카이브는 범위에서 제외하고, 현재 `HEAD`(`373d49e`)에 남은 미해결 보정·버그만 설계 범위로 축소함 |

## 명시되지 않아 먼저 정한 사항 (❓는 확인 필요)
| # | 상황 | 선택한 방안 | 다른 대안 |
|---|---|---|---|
| 3 [confirmed] | 클라우드 `daily.yml`이 찜 상품의 적립금·등급 할인을 추정할 때 | 과거 실측 `my_price` 중앙값으로 상품별 3단계 이산 정책 등급(제한 0% / 적립금 7% / 등급+적립금 ~8.4%)을 판별해 `estimated_my_price`에 저장하고, 실측 이력이 없는 신규 찜만 등급+적립금(8.4%) 기본 적용 | 현재 `99b5107`의 일괄 8.4% 공식 유지 / 신규 찜은 보수적으로 적립금 미적용(`couponPrice`) 그대로 기록 |
| 4 [confirmed] | 대시보드(`dashboard-model.js`)가 찜 상품의 역대 최저가(`lowMy`)와 `최저가` 배지를 계산할 때 | 마지막 행과 같은 가격 기준(`MUSINSA_ESTIMATED` vs `MUSINSA_MY`) 행들 안에서만 `lowMy`를 계산해, 추정가가 과거 실측 최저가를 덮어쓰는 교차 기준 오염을 차단 | 실측·추정 구분 없이 전체 시계열 최솟값을 계속 표시 |
| 5 [confirmed] | `goods-detail` 403으로 꺼둔 무신사 와이드(30만 상품) 적립금 예상가 | `CLOT_MUSINSA_POINTS_ENABLED=0` 유지(확인된 쿠폰가만 표시, 제한 상품 7% 과대할인 방지) | 제한 여부 미확인 상품에도 일괄 7% 예상가를 참고용으로 병기(오차 안내 문구 포함) |
| 6 [confirmed] | 오늘(`2026-12-23`) 이미 커밋된 121건의 일괄 8.4% `estimated_my_price` 행 처리 | 과거 행을 소급 재작성하지 않고, 배포 후 다음 `daily.yml` 실행(또는 `--force` 재실행)부터 보정값을 기록 | 배포 직후 `daily.yml --force`로 오늘(`2026-12-23`) 행을 보정값으로 덮어씀 |
| 7 [confirmed] | `daily.yml` 실행 도중 쿠키가 만료·취소되어 `actions-session.js check`가 `cleared`를 반환할 때 | `Fail when the session is gone` 단계에서도 `notifySessionLost({ cloudOnly: true })` 텔레그램 알림을 발송해, 시작 전(pre-flight)뿐 아니라 실행 도중 만료도 텔레그램으로 즉시 알림 | 기존처럼 pre-flight 알림 + GitHub 실패 메일만 유지 |

- `#3` 이산 정책 등급은 본인 찜 135개(`2026-11-17`) 실측 대조 시 일괄 8.4% 대비 중앙값 오차가 `550원 → 0원`, 3% 이내 적중률이 `79% → 89%`로 개선되며(예: 아디다스 `5329359` 같은 적립금 제한 상품의 8.4% 과대할인 해소), 고정 등급이라 일시 카드할인 스파이크 고착이 발생하지 않습니다.

**따르는 기존 규칙:**
- 클라우드 JSON API 수집(`like.musinsa.com` + `getUsableCouponsByGoodsNo`), `mode='full'`, 품절 품목 쿠폰 조회 생략, `cloud-renew-cookie`, `CLOT_ACTIONS_DAILY=true` 유지 (`src/myprice.js:105-250`, `src/collector.js:241-320,418-427`, `.github/workflows/daily.yml:27-29`)
- 텔레그램 가격 하락 알림은 추정치가 아닌 실측 `coupon_price`(쿠폰 없으면 `sale_price`) 기준 비교 유지 (`src/collector.js:707-784`)
- `items.lowest_price_date`는 실측 최저가(`lowest_my_price`)가 존재하면 추정가로 덮어쓰지 않음 (`src/db.js:301-311`)
- `dashboard-base.js`는 `my_price` 유무로 `MUSINSA_MY`/`MUSINSA_ESTIMATED` 기준을 나누고 `dashboard-model.js`는 서로 다른 기준 간 `dropAmt`를 0 처리함 (`src/dashboard-base.js:49-50`, `src/dashboard-model.js:15-16`)
- 4910 자동 스케줄 중단·기존 스냅샷 아카이브 유지 및 `musinsa-points.yml` 비활성화(`0`) 유지 (`docs/superpowers/specs/2026-12-23-cloud-only-musinsa-design.md`)

**포함하지 않음:**
- `99b5107`·`a2861d6`에서 이미 완료된 클라우드 JSON API 전환, `cloud-renew-cookie`, `actions-probe.js`, `audit.js` — 이미 `main` 반영 완료
- Cloudflare/WAF 우회 인프라, 90일 만료 자동 로그인, 4910.kr 클라우드 복구 및 `4910.db` 2 GiB Release 용량 초과 해결 — 별도 독립 범위

### Lateral
| # | 기법 | 후보 | 채택 / 부분 채택 / 기각 및 이유 |
|---|---|---|---|
| 3 | Assumption Inversion | A. 과거 실측 중앙값으로 3단계 이산 정책 등급 분류 + 조회 시점 투영 / B. 실측 `coupon_price`만으로 알림·최저가 판정하고 예상가는 UI 보조 표시 / C. 브랜드 사전확률 + 1-bit 수동 토글 | **A 부분 채택(이산 정책 등급 분류 채택, 조회 시점 투영은 기각), B는 이미 `99b5107`이 알림에 반영 완료, C 기각**: 연속 비율 방식은 일시 카드할인 스파이크를 영구 고착시키는 결함이 있어 A의 중앙값 기반 3단계 이산 등급이 우월함(실측 중앙값 오차 0원). 과거 차트 불변성과 기존 `price_logs` 스키마 보존을 위해 조회 시점 투영 대신 `estimated_my_price`에 일일 저장 유지. C는 SKU 단위 예외와 100% 자동화 목표에 어긋나 기각 |

---

## Implementation Spec

### 1. Components & Files to Touch

1. **Historical Post-Coupon Discount Query (`src/db.js`)**
   - Add `getHistoricalPostCouponRatios(goodsNos = [])`:
     - Queries `price_logs` where `my_price IS NOT NULL AND sale_price IS NOT NULL AND goods_no IN (...)`.
     - For each row where `afterCoupon = sale_price - COALESCE(coupon_discount, 0) > 0`, computes `discPct = (1 - my_price / afterCoupon) * 100`.
     - Returns `Map<number, number[]>` mapping `goodsNo` to its observed post-coupon discount percentages.

2. **Discrete Policy Tier Classifier & Calibrated Estimation (`src/myprice.js`)**
   - Export `classifyPolicyTier(discountPcts = [])`:
     - Empty or non-array → `{ tier: 'default', isRestrictedUsePoint: false, isLimitedDc: false }`.
     - Sort finite values and compute median `med = sorted[Math.floor(sorted.length / 2)]`.
     - `med < 3.5` → `{ tier: 'restricted', isRestrictedUsePoint: true, isLimitedDc: med < 0.75 }`.
     - `med < 7.75` → `{ tier: 'point_only', isRestrictedUsePoint: false, isLimitedDc: true }`.
     - Otherwise → `{ tier: 'grade_and_point', isRestrictedUsePoint: false, isLimitedDc: false }`.
   - Update `fetchJsonApiPriceInfo(likedItem, { cookie, fetchFn = fetch, onSetCookie = null, retryDelayMs = 1500, policyTier = null } = {})` (`src/myprice.js:105,229`):
     - Replace hardcoded `estimateMemberPrice(couponPrice, false)` at `src/myprice.js:229` with:
       ```js
       const isRestrictedUsePoint = Boolean(policyTier?.isRestrictedUsePoint);
       const isLimitedDc = Boolean(policyTier?.isLimitedDc);
       const estimatedMyPrice = couponPrice
         ? estimateMemberPrice(couponPrice, isRestrictedUsePoint, { isLimitedDc })
         : null;
       ```
     - Expose `isRestrictedUsePoint` and `isLimitedDc` on the returned price info object (matching `fetchAuthenticatedPriceInfo`).
     - When `policyTier` is omitted/null, behavior remains backward-compatible (`isRestrictedUsePoint = false, isLimitedDc = false`).

3. **Wire Policy Tiers into Cloud Collector (`src/collector.js`)**
   - In `collectJsonApiPrices()` (`src/collector.js:241-320`):
     - Accept optional `policyTierMap = null` (`Map<goodsNo, PolicyTier>`).
     - Pass `policyTier: policyTierMap?.get(goodsNo) ?? null` into `jsonFetchFn(likedItem, { cookie, onSetCookie, policyTier })`.
   - In `collectPricesForActiveItems()` (`src/collector.js:418-427`):
     - When `useJsonApiStage1` is true and `typeof dbInstance.getHistoricalPostCouponRatios === 'function'`, query `const ratioMap = dbInstance.getHistoricalPostCouponRatios(vipGoodsNos)`, build `policyTierMap = new Map(vipGoodsNos.map((g) => [g, classifyPolicyTier(ratioMap.get(g) || [])]))`, and pass `policyTierMap` into `collectJsonApiPrices()`.
   - Keep existing `coupon_price` drop comparison (`src/collector.js:707-784`) and `lowest_estimated_price` update (`src/collector.js:702-703`) intact.

4. **Dashboard Cross-Basis `lowMy` Isolation (`src/dashboard-base.js`, `src/dashboard-model.js`)**
   - `src/dashboard-base.js:38-46`:
     - Extend watched Musinsa `L` tuple from 7 to 9 slots (`[date, normal, sale, effectiveMy, isSoldOut, couponName, couponDiscount, null, basis]`) where `basis = r.my_price != null ? 'MUSINSA_MY' : 'MUSINSA_ESTIMATED'` (slot `8` matches `dashboard-musinsa.js:126` and `dashboard-model.js:72`).
   - `src/dashboard-model.js:75-85`:
     - In `summarize()`'s `lowMy` loop (`src/dashboard-model.js:75-79`), when `kind === 'musinsa'` and `last[8]` is present, skip rows whose `r[8]` differs from `last[8]`:
       ```js
       if (kind === 'musinsa' && last[8] && r[8] && r[8] !== last[8]) continue;
       ```
     - Preserves backward compatibility with legacy 7-slot fixtures (when `last[8]` is null/undefined, all rows still participate).

5. **Mid-Run Session Expiry Telegram Alert (`.github/workflows/daily.yml`)**
   - In `.github/workflows/daily.yml:119-123` (`Fail when the session is gone`):
     - Pass `TELEGRAM_BOT_TOKEN` and `TELEGRAM_CHAT_ID` secrets into the step and invoke `notifySessionLost()` (from `src/notifier.js`, best-effort) before exiting `1`, ensuring mid-run cookie revocations also trigger Telegram notification.

### 2. Data Flow

```
collectPricesForActiveItems (useJsonApiStage1 = true)
  1. db.getHistoricalPostCouponRatios(vipGoodsNos) -> Map<goodsNo, discPct[]>
  2. classifyPolicyTier(discPct[]) -> { tier, isRestrictedUsePoint, isLimitedDc }
  3. collectJsonApiPrices({ policyTierMap })
       -> fetchJsonApiPriceInfo(likedItem, { cookie, policyTier })
       -> couponPrice (observed) -> estimateMemberPrice(couponPrice, isRestrictedUsePoint, { isLimitedDc })
  4. recordPriceLog (my_price=NULL, coupon_price, estimated_my_price)
     & drop alert compares observed coupon_price (unchanged)
  5. pages.yml -> dashboard-base.js tags L[i][8] = 'MUSINSA_MY' | 'MUSINSA_ESTIMATED'
     -> dashboard-model.js computes lowMy strictly within matching basis
```

### 3. Error Handling
- **Missing or empty historical `my_price` logs (new items or fresh test DB)**: `classifyPolicyTier([])` falls back cleanly to `{ isRestrictedUsePoint: false, isLimitedDc: false }`.
- **Card-promo or anomaly outliers in historical logs**: median ignores sporadic >10.5% promo spikes and negative anomalies; rows with `sale_price - coupon_discount <= 0` are excluded.
- **Legacy 7-slot `L` tuples in existing dashboard tests**: `last[8] && r[8]` guard keeps all legacy tests passing without schema breakage.
- **Telegram failure in `daily.yml` expiry step**: wrapped in best-effort `try/catch` so the step still prints `::error::` and exits `1`.

### 4. Verification Plan
1. `npm test` — all existing tests plus new tests:
   - `tests/cloud-json-pricing.test.js`: unit tests for `classifyPolicyTier` (empty, restricted `<0.75%`, restricted-with-grade `0.75..3.5%`, point-only `3.5..7.75%`, grade+point `>=7.75%`, card-promo spike resilience), `db.getHistoricalPostCouponRatios`, and end-to-end `collectPricesForActiveItems` verifying a point-restricted item (e.g., `5329359`) gets `estimatedMyPrice === couponPrice` instead of `-8.4%`.
   - `tests/dashboard-model.test.js` & `npm run test:dashboard:browser`: verify a watched Musinsa item switching from `MUSINSA_MY` (e.g., 90,000) to `MUSINSA_ESTIMATED` (e.g., 85,000) does not compare `lowMy` across bases and does not trigger false Day-1 `isLow`/`dropAmt`.
2. Verify `scripts/verify-dashboard-build.js` passes on a real local build of `data/prices.db`.

---

## Technical Choices
| # | Choice | Answer | Why |
|---|---|---|---|
| 8 | `getHistoricalPostCouponRatios` SQL 범위 | `price_logs` 전체 기간의 `my_price IS NOT NULL AND sale_price IS NOT NULL` 행을 조회하고 `sale_price - COALESCE(coupon_discount, 0) > 0`인 행만 비율 산출 | 11/17 이전 2개월치 실측 표본을 모두 포함해 일시 프로모션이 섞여도 중앙값이 안정적이며, 141개 상품 조회는 SQLite 인덱스(`idx_price_logs_goods_date`)로 <5ms 소요 (`src/db.js:65`) |
| 9 | `classifyPolicyTier` 중앙값 경계 | `<0.75%`: 제한+등급제외, `0.75~<3.5%`: 제한+등급적용, `3.5~<7.75%`: 적립금만(`isLimitedDc=true`), `>=7.75%`: 등급+적립금 | 본인 찜 135개(`2026-11-17`) 실측 분포(0% 18건, 0.5~3% 3건, 6~8% 56건, 8~10.5% 51건)의 자연 간극에 정확히 대응해 중앙값 오차 0원 달성 (`src/discovery.js:26-43`) |
| 10 | `policyTier` 기본값 호환성 | `fetchJsonApiPriceInfo`의 `policyTier` 옵션을 선택 파라미터(기본 `null` → 기존 8.4%)로 유지 | 기존 `tests/cloud-json-pricing.test.js` 및 외부 호출부의 시그니처 호환성을 깨지 않고 점진 확장 (`src/myprice.js:105-108`) |
| 11 | 대시보드 `L` 튜플 기준 슬롯 위치 | `dashboard-base.js:38-46` 튜플의 9번째 슬롯(`r[8]`)에 `'MUSINSA_MY'`/`'MUSINSA_ESTIMATED'` 저장 후 `dashboard-model.js:76`에서 비교 | `dashboard-musinsa.js:126`의 `r[8]`(`priceSource`)과 동일한 슬롯 규약을 따르며, 구형 7슬롯 테스트 픽스처(`r[8] === undefined`)와 하위 호환 (`src/dashboard-base.js:38-50`, `src/dashboard-model.js:72-78`) |
