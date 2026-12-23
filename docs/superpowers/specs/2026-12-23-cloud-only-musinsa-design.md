# Cloud-Only Musinsa Price Collection Design (2026-12-23)

로컬 Mac 데몬과 Chrome 브라우저 자동화를 완전히 배제하고, GitHub Actions 클라우드만으로 무신사 찜 상품 일일 가격 추적·무신사 와이드 스캔·GitHub Pages 대시보드 배포를 매일 자동 실행할 수 있게 전환합니다.

## 요청 이해 내용
| # | 요청 | 결과 |
|---|---|---|
| 1 | "로컬 수집은 안할거야. 어짜피 클라우드로만 하는데?" | [confirmed] Mac `launchd` 데몬(`com.musinsa.price-tracker`, `com.clot.4910-tracker`)과 자동 Chrome 열기를 사용하지 않고, GitHub Actions(`CLOT_ACTIONS_DAILY=true`, `musinsa-wide.yml`, `pages.yml`)에서만 수집·배포가 동작함 |
| 2 | "확인해줘." (차단 안 되는 무신사 JSON API 기반 클라우드 전환) | [confirmed] `daily` 수집이 Cloudflare 403이 뜨는 상품 HTML(`www.musinsa.com/products/:id`) 대신 `like.musinsa.com`(찜 목록+정가/판매가/쿠폰가/품절)과 `api.musinsa.com`(상품별 사용 가능 쿠폰) JSON API만 호출해 클라우드에서 매일 찜 품목 전건의 가격을 기록하고 `data/prices.db`를 `main`에 push함 |

## 명시되지 않아 먼저 정한 사항   (모두 확정됨)
| # | 상황 | 내 선택 | 다른 선택지 |
|---|---|---|---|
| 3 | `goods-detail` 403 차단으로 정확한 최종 회원가(`my_price`)는 알 수 없고, 실측 쿠폰가(`coupon_price`)와 추정 회원가(`estimated_my_price`)만 확보될 때 | [confirmed] DB에는 실측 정가·판매가·쿠폰가와 함께 `estimated_my_price`를 기록하고 `my_price`는 비워둠(대시보드는 `MUSINSA_ESTIMATED`로 표시). 텔레그램 가격 하락 알림은 추정치가 아닌 **실측 `coupon_price` 인하**(쿠폰 없으면 `sale_price`) 기준으로 발송 | `estimated_my_price` 변동 기준으로 알림(대시보드 숫자와 일치) / 상품별 쿠폰 API 호출을 생략하거나 브랜드 대표·변동 품목만 조회(API 호출 절감, 회원 전용 SKU 쿠폰 누락 가능) |
| 4 | 4910(`api.a-bly.com`)이 GitHub Actions IP를 403 차단해 클라우드 자동 수집이 불가능할 때 | [confirmed] `4910.yml`·`4910-full.yml` 자동 스케줄은 끈 채 유지하고, 대시보드는 기존 `data-4910` Release의 마지막 스냅샷(2026-12-22 기준)을 그대로 표시(갱신 안 됨) | 대시보드에서 4910 섹션·데이터 로드 자체를 제거(`pages.yml`에서 `4910-db pull` 제외) / 4910만 브라우저 팝업 없는 로컬 백그라운드로 유지 |
| 5 | 로컬 데몬이 없는 클라우드 환경에서 `MUSINSA_COOKIE`가 만료·해지됐을 때 | [confirmed] `daily.yml`은 시작 직후 세션 검증 실패 시 커밋 없이 텔레그램 경고 1회 발송 후 중단. `musinsa-wide.yml`은 30만 상품 스캔 DB를 저장한 뒤 기존처럼 쿠폰 검증 실패로 알림을 띄우되, **단일 수동 복구 명령(`node src/cli.js cloud-renew-cookie`)**으로 로컬 쿠키를 `MUSINSA_COOKIE` Secret에 갱신하고 `daily.yml` + `musinsa-wide.yml --resume-pricing`을 즉시 실행해 70분 재스캔 없이 몇 분 내 대시보드를 복구 | 쿠키가 만료돼도 `musinsa-wide.yml`이 쿠폰 검증을 건너뛰고 공개 가격만으로 대시보드를 계속 배포(쿠폰 미갱신 배너 표시) / 만료 24~48시간 전에 토큰 경과일 기반 텔레그램 사전 알림 추가 |
| 6 | 구현 완료 직후 만료된 `MUSINSA_COOKIE` Secret 갱신과 클라우드 검증 실행 여부 | [confirmed] 현재 로컬 `~/.clot/session.json`의 유효 쿠키를 `gh secret set MUSINSA_COOKIE`로 반영하고, `CLOT_ACTIONS_DAILY=true`로 켠 뒤 `daily.yml`·`musinsa-wide.yml` 클라우드 실행 통과까지 바로 검증 | 코드만 push하고 `MUSINSA_COOKIE` 갱신과 `CLOT_ACTIONS_DAILY` 활성화는 사용자가 직접 실행 |
| 7 | `like.musinsa.com` 탭 총합(예: 142)보다 목록 페이지네이션 결과(예: 141)가 1~3개 적게 내려올 때(실제 12/21 Actions에서 전체 목록 폐기 원인) | [confirmed] 부족분이 허용 오차(3개) 이내이면 목록을 버리지 않고 내려온 품목 가격은 정상 수집하되, 오탐 방지를 위해 해당 실행의 자동 `UNLIKED`(찜 해제) 처리만 건너뜀 | 1개라도 부족하면 기존처럼 전체 목록 폐기 / 부족분과 무관하게 누락 품목을 즉시 `UNLIKED` 처리 |
| 8 | 로컬 CLI `node src/cli.js daily` 및 기존 OpenCLI·`launchd` 코드 처리 | [confirmed] `daily` 기본 수집 경로를 상품 HTML 대신 JSON API로 바꾸고, OpenCLI는 명시적 `--prefer-opencli` 수동 실행 시에만 동작하도록 비활성화(기존 데몬·OpenCLI 코드는 삭제하지 않고 보존) | OpenCLI 및 `launchd` 데몬 관련 코드를 저장소에서 완전 삭제 |

- `#3` 선택 시 11/17 이전의 실측 `my_price` 기록은 그대로 보존되며, 12/23 이후 기록은 `MUSINSA_ESTIMATED` 기준으로 이어지므로 기준 전환으로 인한 가짜 가격 하락 알림이나 대시보드 오탐 배지가 발생하지 않습니다.
- `#5` 선택 시 쿠키가 만료되면 갱신 명령을 한 번 실행할 때까지 GitHub Pages 배포가 직전 정상 스냅샷에서 멈춰 있습니다(쿠키 자동 로테이션이 정상 동작하는 동안은 무인 유지).

### Lateral
| # | 기법 | 후보 | 채택 / 부분 채택 / 기각 및 이유 |
|---|---|---|---|
| 3 | Assumption Inversion | A. 실측 기반 알림(`my_price` 추정 없이 `like`+쿠폰 실측치 기준 알림) / B. 브랜드 대표 1건+변동 품목만 쿠폰 조회 / C. 비차단 체크아웃·혜택 미리보기 API 탐색 | **A 부분 채택, B·C 기각**: A의 "텔레그램 하락 알림은 추정치가 아닌 실측 `coupon_price` 기준"을 채택하되 대시보드 연속성(`src/dashboard-base.js:43,51-53`)을 위해 `estimated_my_price` 저장은 유지. B는 평일 정가 유지+SKU 전용 쿠폰을 놓치고 125건 쿠폰 조회도 ~20초라 대안으로만 보존. C는 비공식 트랜잭션 경로의 부작용·WAF 리스크로 기각 |
| 5 | Assumption Inversion | A. 쿠키 갱신 즉시 복구 트리거(`cloud-renew-cookie` → Secret 갱신 + `resume-pricing` + `daily` 디스패치) / B. 만료 24~48h 전 사전 텔레그램 경고 / C. 쿠폰 미검증 상태로 공개 가격만 배포+배너 | **A 채택, B·C 대안 보존**: `musinsa-wide.yml`에 이미 `mode=resume-pricing`이 구현돼 있어(`.github/workflows/musinsa-wide.yml:59-61`) A가 기존 엄격한 커버리지 규칙(`src/musinsaWide/coverage.js:33-42`)을 깨지 않고도 70분 재스캔 부담을 없앰. B·C는 `#5` 다른 선택지로 보존 |

**따르는 기존 규칙:**
- `daily.yml` 스케줄은 repo 변수 `CLOT_ACTIONS_DAILY == 'true'`일 때만 실행 (`.github/workflows/daily.yml:29`)
- `daily.yml`과 `musinsa-wide.yml`은 `concurrency: group: clot-daily`를 공유해 `MUSINSA_COOKIE` 로테이션 충돌을 방지 (`.github/workflows/daily.yml:21-23`, `.github/workflows/musinsa-wide.yml:17-20`)
- 대시보드는 `my_price`가 없을 때 `estimated_my_price`를 렌더링하고 `priceBasis`를 `MUSINSA_ESTIMATED`로 구분해 기준 전환 시 오탐 하락 신호를 차단 (`src/dashboard-base.js:43,51-53`)
- `pages.yml`은 `main`의 `data/prices.db` push 및 `musinsa-wide.yml` 성공 시 자동 배포되며, `4910.db`가 없어도 무신사 대시보드를 정상 배포 (`.github/workflows/pages.yml:4-7,21-24,59-64`)
- `musinsa-points.yml`은 `CLOT_MUSINSA_POINTS_ENABLED=0`으로 비활성화 유지 (`.github/workflows/musinsa-points.yml:25`, `src/musinsaWide/point-cli.js:21`)
- 활성 품목이 있는데 수집 성공이 0건이면 `daily_runs` 기록과 git 커밋을 중단 (`src/collector.js:670`, `src/cli.js:1058`)

**포함하지 않음:**
- Cloudflare WAF / 봇 챌린지 우회(스텔스 브라우저, 유료 주거용 프록시) — 정책·유지보수 리스크 및 비용 문제로 제외
- `goods-detail.musinsa.com` 기반 적립금 선할인·카드사 즉시할인 정밀 수집 및 `musinsa-points.yml` 재가동 — 해당 호스트 전체가 Cloudflare 403 차단
- 2026-11-18 ~ 2026-12-21 누락 기간의 과거 가격 복원 — 지나간 시점 가격은 사후 복원 불가

---

## Implementation Spec

### 1. Components & Files to Touch

1. **Preserve price & brand metadata in `src/likes-https.js`**
   - Extend each item returned by `fetchLikedGoodsViaHttps()` (`src/likes-https.js:107-115`) to include the fields already present in `like.musinsa.com/api2/like/like-page/v1/tab/goods`:
     - `brand` (slug string, e.g. `romanticmove`), `thumbnail` (image URL), `normalPrice` (`Number|null`), `salePrice` (`it.price ?? null`), `couponPrice` (`it.couponPrice ?? it.finalPrice ?? it.price ?? null`), `finalPrice` (`it.finalPrice ?? null`), `saleRate` (`it.finalDiscount ?? it.saleRate ?? 0`), `extraDiscountAmount` (`it.extraDiscountAmount ?? 0`), `isSoldOut` (`Boolean(it.isSoldOut)`).
   - Return metadata alongside items or attach a non-breaking flag/helper (`fetchLikedGoodsWithMetaViaHttps` or keep `fetchLikedGoodsViaHttps` returning an array with `.shortfall` / separate options `{ allowSmallShortfall = false }`):
     - When `0 < expected - received <= LIKES_TOTAL_LAG_TOLERANCE` (3) and `allowSmallShortfall` is enabled, log a warning and return the received items with `shortfall: expected - received` so callers can price all received items while skipping automatic `UNLIKED` deactivation for that run.
     - Keep throwing `LikesIncompleteError` if shortfall exceeds `LIKES_TOTAL_LAG_TOLERANCE` or `after !== expected`.

2. **Pass liked price snapshots through `src/sync.js`**
   - `syncLikedItemsFromMusinsa()` (`src/sync.js:97-192`):
     - When `remoteLikes` came from HTTPS with a small shortfall (`shortfall > 0`), skip Step 2 (`UNLIKED` detection) with a clear guardrail log instead of discarding the entire list.
     - Update `image_url` on `upsertItem` if `r.thumbnail` is present.
     - Include `likedPriceMap: Map<goodsNo, LikedSnapshot>` in the returned `summary` so `handleDailyRun()` can pass it directly to `collectPricesForActiveItems()` without fetching `like.musinsa.com` a second time.

3. **JSON-API VIP price collector (`src/myprice.js` + `src/collector.js`)**
   - Add `fetchJsonApiPriceInfo(likedItem, { cookie, fetchFn = fetch, onSetCookie = null })` in `src/myprice.js` (or a dedicated `src/likes-pricing.js` imported by `src/collector.js`):
     - Input: a `likedItem` snapshot from `like.musinsa.com` (`goodsNo`, `goodsName`, `brandName`, `brand`, `thumbnail`, `normalPrice`, `salePrice`, `couponPrice`, `finalPrice`, `saleRate`, `extraDiscountAmount`, `isSoldOut`).
     - If `isSoldOut` is true: return immediately without calling the coupon API (`myPrice: null`, `estimatedMyPrice: null`, `isSoldOut: true`, `priceSource: 'https-json'`).
     - If in stock and `brand` & `salePrice > 0`: call `https://api.musinsa.com/api2/coupon/coupons/getUsableCouponsByGoodsNo?goodsNo=...&brand=...&comId=...&salePrice=...` with `Cookie`, `User-Agent`, `Referer`, `Accept: application/json`, absorbing any `Set-Cookie` headers via `onSetCookie`.
     - If the coupon API returns `401` / logged-out error, throw `SessionExpiredError` (so the session provider can refresh once).
     - If the coupon API returns a non-auth `400` (e.g., rare brand where `comId !== brand`) or transient error, log a warning and fall back to `likedItem.couponPrice ?? likedItem.finalPrice ?? salePrice` (never fail the item).
     - Compute `bestCoupon` (`max(c.salePrice)`), `couponDiscount = bestCoupon?.salePrice || 0`, `apiCouponPrice = Math.max(0, salePrice - couponDiscount - (likedItem.extraDiscountAmount || 0))`, and pick `couponPrice = Math.min(apiCouponPrice, likedItem.couponPrice ?? apiCouponPrice)` (if `likedItem.couponPrice` was lower via a display coupon, preserve the lower observed price and adjust `couponDiscount` accordingly).
     - Compute `estimatedMyPrice = estimateMemberPrice(couponPrice, false)` using the existing function in `src/discovery.js:27-44`.
     - Return `{ goodsNo, goodsName, brandName, imageUrl, url, normalPrice, salePrice, couponPrice, saleRate, myPrice: null, estimatedMyPrice, couponName: bestCoupon?.couponName || (couponDiscount > 0 ? '쿠폰 적용가' : '판매가'), couponDiscount, isSoldOut: false, discontinued: false, priceSource: 'https-json' }`.
   - In `src/collector.js`:
     - Accept `likedPriceMap = null` in `collectPricesForActiveItems()`.
     - Replace Stage 1 default behavior when `likedPriceMap` is provided (and `!preferOpenCli || skipOpenCli`):
       - Run `collectJsonApiPrices({ goodsNos: vipGoodsNos, likedPriceMap, sessionProvider, jsonFetchFn, delayMs: authDelayMs, concurrency: 2, into: authPriceMap })` instead of hitting `www.musinsa.com/products/:id`.
       - Keep legacy `fetchAuthenticatedPriceInfo` only when `--force-https-auth` is explicitly requested (or in unit tests that pass `authFetchFn` without `likedPriceMap`).
     - Update VIP price-drop detection (`src/collector.js:512-560`):
       - When `item.source !== 'discovery'`:
         1. If `priceInfo.myPrice && baselinePriceLog?.my_price`: compare `my_price` (existing behavior).
         2. Else if `priceInfo.couponPrice && baselinePriceLog?.coupon_price`: compare `coupon_price` (`priceType: 'couponPrice'`).
         3. Else if `priceInfo.salePrice && baselinePriceLog?.sale_price`: compare `sale_price` (`priceType: 'salePrice'`).
       - Also update `lowest_estimated_price` (via `dbInstance.updateLowestEstimatedPrice`) for VIP items when `priceInfo.myPrice == null && priceInfo.estimatedMyPrice != null`, preserving `lowest_my_price` and its `lowest_price_date` (`src/db.js:304-314`).
       - Set `results.mode = 'full'` when `skipOpenCli && likesSynced && remainingVipGoodsNos.length === 0` (already the exact condition at `src/collector.js:336`!).

4. **CLI, Audit, Probe, and Cookie Renewal (`src/cli.js`, `src/audit.js`, `src/notifier.js`, `scripts/actions-probe.js`)**
   - `src/cli.js`:
     - In `handleDailyRun()`:
       - Default `preferOpenCli` to `Boolean(flags['prefer-opencli'])` (off by default — never auto-opens Chrome unless explicitly requested).
       - Pre-flight session check when `--skip-opencli` is set: verify `sessionProvider({ refresh: false })` before syncing; if null/expired, send one deduplicated Telegram warning (`notifySessionWarning`) and exit `1` without writing DB or committing.
       - Pass `syncRes.likedPriceMap` from `syncLikedItemsFromMusinsa()` into `collectPricesForActiveItems()`.
       - In `onProgress`, display `priceInfo.myPrice || priceInfo.couponPrice || priceInfo.salePrice`.
     - Add `cloud-renew-cookie` CLI subcommand (`node src/cli.js cloud-renew-cookie [--no-dispatch]`):
       - Reads the current valid local cookie via `makeSessionProvider({ allowBridge: true })` (verifying with `verifySession()`), pipes it into `gh secret set MUSINSA_COOKIE` (never prints the value to stdout/stderr), and unless `--no-dispatch` is passed, triggers `gh workflow run daily.yml -f mode=daily -f force=true` and `gh workflow run musinsa-wide.yml -f mode=resume-pricing`.
   - `src/notifier.js`:
     - Support `priceType === 'couponPrice'` cleanly in `notifyPriceDropsAndRestocks()` (label: `쿠폰가` + coupon name, showing `prevPrice → currentPrice`).
   - `src/audit.js`:
     - In Dimension 3 (`OpenCLI Auth` / `Auth Coverage`): recognize JSON-API authenticated collection (`coupon_price` / `estimated_my_price` logged with `mode === 'full'`) as `PASS` when 100% of active items have authenticated JSON prices, rather than flagging `my_price = NULL` as `0% FAIL`.
   - `scripts/actions-probe.js`:
     - Replace the Cloudflare-blocked `www.musinsa.com/products/:id` and HTML `fetchAuthenticatedPriceInfo` checks with `login-status`, `like.musinsa.com` (tab + first page price fields), and `api.musinsa.com/api2/coupon/coupons/getUsableCouponsByGoodsNo` so `daily.yml` `mode=probe` tests the real cloud pipeline.

5. **Workflows & Repo Variables (`.github/workflows/daily.yml`, GitHub Secrets/Vars)**
   - `.github/workflows/daily.yml`:
     - Update the failure message at line 122 to point to `node src/cli.js cloud-renew-cookie` instead of manual steps.
     - Keep `CLOT_ACTIONS_DAILY == 'true'` gate; set repo variable `CLOT_ACTIONS_DAILY=true` once ready.
   - Refresh `MUSINSA_COOKIE` GitHub Secret using the currently valid local session (`app_atk` + `app_rtk`) and verify both `daily.yml` (`mode=daily`) and `musinsa-wide.yml` (`mode=resume-pricing` or `scan`) plus `pages.yml` turn green.

### 2. Data Flow

```
[GitHub Actions — daily.yml — 09:30 KST] (concurrency: clot-daily)
  1. scripts/actions-session.js restore (MUSINSA_COOKIE -> ~/.clot/session.json)
  2. node src/cli.js daily --skip-opencli
       → verifySession() via my.musinsa.com/api/member/v1/login-status (absorbs rotated tokens)
         └─ if dead: Telegram alert + exit 1 (no DB write, no git push)
       → syncLikedItemsFromMusinsa() via like.musinsa.com/api2/like/like-page/v1/tab/goods (~5 calls)
         └─ returns 141 liked items + base prices + brand slugs (skips UNLIKED if small shortfall <= 3)
       → collectPricesForActiveItems({ likedPriceMap })
         ├─ sold-out items: record directly from liked snapshot (0 extra calls)
         └─ in-stock items (~125): fetch usable coupons from api.musinsa.com/.../getUsableCouponsByGoodsNo (concurrency 2, 300ms)
            → compute observed couponPrice + estimateMemberPrice(couponPrice)
            → compare baseline coupon_price (like-for-like) for Telegram drop alerts
            → record price_logs (my_price=NULL, coupon_price, estimated_my_price) + daily_runs (mode='full')
       → export latest_prices.json, commit & push data/prices.db to main
  3. scripts/actions-session.js check -> if rotated, gh secret set MUSINSA_COOKIE via CLOT_SECRETS_PAT
  4. pages.yml triggers on push/workflow_run -> builds & deploys GitHub Pages (MUSINSA_ESTIMATED basis)

[GitHub Actions — musinsa-wide.yml — 11:30 KST] (concurrency: clot-daily)
  → unchanged v4 PLP scan + coupon list checks + check-musinsa-wide.js -> triggers pages.yml

[On-demand Recovery (only when MUSINSA_COOKIE expires)]
  User logs into musinsa.com in browser -> runs `node src/cli.js cloud-renew-cookie`
  → updates MUSINSA_COOKIE secret -> dispatches daily.yml + musinsa-wide.yml (mode=resume-pricing)
  → Pages deploys in minutes without re-running the 70-min wide scan
```

### 3. Error Handling
- **Expired/revoked `MUSINSA_COOKIE`**: Caught immediately at pre-flight `verifySession()` (or `SessionExpiredError` on `like.musinsa.com` / coupon API). Aborts with `exitCode = 1`, sends deduplicated Telegram alert naming `node src/cli.js cloud-renew-cookie`, writes no `daily_runs` row, and makes no git commit.
- **`like.musinsa.com` 1–3 item shortfall**: Keeps all received items for pricing, skips automatic `UNLIKED` deactivation for that run, logs a guardrail warning. Shortfall > 3 still throws `LikesIncompleteError`.
- **Single-item coupon API failure (400 `comId` mismatch or 5xx)**: Logs a warning for that `goodsNo` and falls back to `like.musinsa.com`'s own `couponPrice`/`finalPrice` instead of failing the item.
- **Zero-item collection**: Existing guard (`src/collector.js:670`, `src/cli.js:1058`) prevents `daily_runs` poisoning and empty git commits.

### 4. Verification Plan
1. `npm test` — all existing tests plus new unit tests covering:
   - `src/likes-https.js` price/brand field extraction and small-shortfall (`1..3`) handling
   - `src/myprice.js` `fetchJsonApiPriceInfo` (coupon discount applied, sold-out short-circuit, 400 fallback to `like` price, 401 `SessionExpiredError`)
   - `src/collector.js` JSON-API Stage 1 pricing, `coupon_price` drop comparison, `lowest_estimated_price` update without clobbering `lowest_my_price`, and `mode='full'`
   - `src/audit.js` PASS verdict for cloud JSON-API runs
   - `src/cli.js` `cloud-renew-cookie` flow (mocked `gh` exec)
2. Local dry verification of `node scripts/actions-probe.js` (confirming 100% PASS on `login-status`, `like.musinsa.com`, and `getUsableCouponsByGoodsNo`).
3. After user confirmation of `#6`: update `MUSINSA_COOKIE` secret, set `CLOT_ACTIONS_DAILY=true`, dispatch `daily.yml` (`mode=probe`, then `mode=daily`) and `musinsa-wide.yml` (`mode=resume-pricing` or `scan`), and verify `pages.yml` deploys cleanly.

---

## Technical Choices
| # | Choice | Answer | Why |
|---|---|---|---|
| 9 | `getUsableCouponsByGoodsNo`의 `comId` 파라미터 값 | `like.musinsa.com`의 `brand` 슬러그를 `brand`·`comId` 양쪽에 전달하고, 예외적 400 응답 시 `like.musinsa.com` 자체 `couponPrice`/`finalPrice`로 폴백 | 라이브 테스트에서 3개 브랜드 모두 `comId=brand`로 HTTP 200·전체 쿠폰 목록(5~8건) 정상 반환 확인. 예외 브랜드가 있어도 해당 품목만 폴백해 전체 수집을 깨지 않음 |
| 10 | 클라우드 JSON-API 수집 완료 시 `daily_runs.mode` 값 | `mode = 'full'` 기록 (단 `price_logs.my_price`는 `NULL` 유지) 및 `src/audit.js` 3번 차원(`Auth Coverage`)이 JSON-API 쿠폰가 수집을 PASS로 인정 | `src/collector.js:336`의 기존 조건(`likesSynced && remainingVipGoodsNos.length === 0`)과 일치시키면서, `src/dashboard-base.js:51-53`의 `MUSINSA_ESTIMATED` 출처 표기는 정직하게 유지 |
| 11 | `scripts/actions-probe.js` 검사 대상 | `www.musinsa.com/products/:id` HTML 및 `fetchAuthenticatedPriceInfo` 대신 `login-status` + `like.musinsa.com`(가격 필드 포함) + `getUsableCouponsByGoodsNo` 검사로 교체 | `daily.yml` `mode=probe`가 실제로 클라우드에서 쓰는 엔드포인트의 생존 여부를 정확히 진단하도록 일치시킴 |
| 12 | `source = 'manual'` 품목(향후 `clot watch` 추가 시) 처리 | 현재 DB에 0건이며, 향후 존재할 경우 `likedPriceMap`에 없으면 403 HTML 호출 대신 경고 로그 후 건너뜀(또는 `musinsa-wide.db` 조회 확장 가능) | 불필요한 Cloudflare 403 서킷 브레이커 유발 방지 (`data/prices.db` 기준 활성 VIP 142건 전원 `source='like'`) |
| 13 | 쿠폰 API 호출 동시성 및 딜레이 | `concurrency = 2`, 요청당 `300ms` 딜레이 (품절 품목은 쿠폰 API 호출 생략) | 재고 있는 ~125건 기준 총 ~20초 내 완료되어 `daily.yml` 30분 타임아웃(`.github/workflows/daily.yml:31`) 내 여유가 크고 429 레이트 리밋 위험을 낮춤 |
