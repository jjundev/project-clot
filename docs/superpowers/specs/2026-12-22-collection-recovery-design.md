# Price Collection & Dashboard Recovery Design (2026-12-22)

멈춘 무신사·4910 가격 수집과 웹 대시보드 배포를 복구하여, GitHub Actions(무신사 와이드+대시보드)와 Mac 로컬 데몬(무신사 찜+4910)이 매일 정상 수집·배포하고 0건 수집이 조용히 묻히지 않도록 합니다.

## 요청 이해 내용
| # | 요청 | 결과 |
|---|---|---|
| 1 [confirmed] | 무신사 와이드 스캔 및 Pages 배포 복구 (`v2` → `v4`) | `src/discovery.js`와 `src/musinsaWide/client.js`가 `/api2/dp/v4/plp/goods`(및 향후 `vN`) JSON 응답을 정상 파싱해 30만 상품 스캔과 `pages.yml` 배포가 GitHub Actions에서 다시 완료됨 |
| 2 [confirmed] | 무신사 찜 일일 수집 복구 (Cloudflare 403 + 세션 만료) | Mac `launchd` 데몬이 깨어 있을 때 Chrome `opencli` 브릿지로 143개 찜 품목의 실제 회원가를 수집하고 `data/prices.db`를 `main`에 push해 대시보드가 자동 갱신됨 |
| 3 [confirmed] | 4910 수집 복구 (Actions IP 403) | Mac 가정용 IP에서 `4910-db pull` → `track-4910` → `4910-db push`를 실행해 `data-4910` Release를 갱신하고 대시보드 4910 섹션이 최신화됨 |
| 4 [confirmed] | 35일 무음 0건 수집 재발 방지 | 활성 품목이 있는데 수집 성공이 `0`건이면 `daily_runs` 기록과 git 자동 커밋을 중단하고 비정상 종료 + 텔레그램 실패 경고를 발송함 |

## 명시되지 않아 먼저 정한 사항
| # | 상황 | 선택한 방안 | 다른 대안 |
|---|---|---|---|
| 5 [confirmed] | Cloudflare 차단 파이프라인(`daily`·`4910`)의 실행 주체 | **하이브리드 분할**: `musinsa-wide`+`pages.yml`은 GitHub Actions 유지, `daily`(Chrome `opencli`)+`4910`(가정용 IP HTTPS)은 Mac `launchd` 데몬으로 이전 | Mac에 GitHub Actions Self-Hosted Runner 설치 / `daily`를 Actions(비차단 API 추정가)+Mac(변동분만 `opencli`) 2단 분리 / Mac은 JSON 스냅샷만 업로드하고 Actions가 DB 단일 기록자 유지 |
| 6 [confirmed] | Mac 로컬에서 `4910` 수집 자동화 및 배포 트리거 방식 | `daily`와 분리된 별도 Mac `launchd` 잡(매일 10:30 + 30분 catch-up, 당일 완료 시 잠금)으로 `4910-db pull → track-4910 → 4910-db push` 후 `gh workflow run pages.yml` 실행 | `daily` 성공 직후 하나의 래퍼 데몬에서 순차 실행(대시보드 배포 1회로 통합) / `4910`은 자동화 없이 수동 CLI 실행만 유지 |
| 7 [confirmed] | 차단된 보조 파이프라인 2종(`musinsa-points.yml`, `4910-full.yml`) 처리 | 코드는 유지하되 자동 스케줄·연쇄 실행만 비활성화(`CLOT_MUSINSA_POINTS_ENABLED=0`, `4910-full.yml` `workflow_run` 중단). 구매 직전 상세 확인은 CLI/`ask-musinsa`로 온디맨드 조회 | Mac `launchd`에서 당일 급락·신규 찜 소수(<20개)만 검증하는 마이크로 퍼널 구축 / 4910 지갑 쿠폰 대상만 로컬 검증 + UI 범위 표시 / 두 기능 코드·UI 완전 삭제 |
| 8 [confirmed] | Mac이 닫혀 있거나(슬립) Chrome 무신사 로그아웃 상태일 때 `daily` 동작 | 슬립 중에는 어차피 `direct parser`도 403이므로 빈 `deferred` 수집·커밋을 돌리지 않고 건너뜀(30분 catch-up 대기). 깨어 있는데 Chrome 로그아웃/`opencli` 실패면 `daily_runs` 미기록 + 텔레그램 경고 1회 발송 | 깨어 있는데 Chrome 로그아웃이면 비로그인 `opencli` 판매가라도 저장(`my_price` 생략) / 22:00 마감까지 미수집 시 미수집 요약 알림 추가 발송 |
| 9 [confirmed] | `origin/main`의 `11/18~12/22` 0건 `daily_runs` 35행 및 Actions 스케줄 정리 | `CLOT_ACTIONS_DAILY=false` 설정 + `4910.yml`의 `schedule` 비활성화(`workflow_dispatch` 유지). 기존 35일치 0건 행은 장애 이력으로 보존하고 오늘부터 정상 수집 행 기록 | 11/18~12/22 0건 35행을 DB에서 `skipped` 전환 또는 삭제해 이력 정리 / `4910.yml`도 repo 변수(`CLOT_ACTIONS_4910`) 토글로 제어 |
| 10 [confirmed] | Mac `daily`가 `data/prices.db`를 push하기 전 원격에 새 커밋이 있을 때 | 커밋·푸시 전 `git pull --rebase --autostash`로 동기화하고, push 실패 시 에러 로그 + 텔레그램 경고 발송 | 기존처럼 best-effort push 후 경고만 로그에 남김 |
| 11 [confirmed] | Mac `daily`에서 `www.musinsa.com/products/:id` Stage 1(HTTPS Auth) 호출 | Mac 로컬 실행 시 403이 확정적인 상품 HTML HTTPS Auth(Stage 1)를 건너뛰고 바로 `opencli`(Stage 2)로 진입(`--prefer-opencli` 또는 Mac 기본값)해 불필요한 403 3회와 지연 제거 | 기존 Stage 1 3회 실패 → 서킷 브레이커 → Stage 2 자동 폴백 유지 |

- `#5` 선택에 따라 맥북이 하루 종일 꺼져 있거나 닫혀 있는 날은 `daily`·`4910` 수집이 다음 기상일로 밀리며(`musinsa-wide`는 Actions에서 계속 실행), 반대로 Self-Hosted Runner를 택해도 맥북 슬립 제약은 동일합니다.
- `#7` 선택에 따라 웹 대시보드에서 무신사 와이드 적립금 추정가 갱신과 4910 32-워커 전수검증 배지는 중단됩니다(기존 수집된 와이드 판매가·쿠폰가와 4910 브랜드/찜 가격은 유지).

**따르는 기존 규칙:**
- Actions `daily.yml` 스케줄은 `CLOT_ACTIONS_DAILY == 'true'`일 때만 돌며 Mac 데몬과 동시 실행 금지 (`.github/workflows/daily.yml:27-29`, `README.md:275`)
- `pages.yml`은 `main`의 `data/prices.db` push 시 자동 배포되며, `CLOT_REQUIRE_MUSINSA_WIDE=1`일 때 `verifyDailyCoverage` 통과 필수 (`.github/workflows/pages.yml:4-7,73`, `src/visualizer.js:477`)
- `musinsa-points.yml`은 `CLOT_MUSINSA_POINTS_ENABLED == '1'` 게이트로 안전하게 끌 수 있음 (`.github/workflows/musinsa-points.yml:25`, `src/musinsaWide/point-cli.js:21`)
- `4910.db`는 git이 아닌 GitHub Release(`data-4910`) 자산으로 동기화 (`src/cli.js:606-622`, `.github/workflows/pages.yml:59-64`)

**포함하지 않음:**
- Cloudflare WAF / 봇 차단 우회(스텔스 브라우저, 프록시/주거용 IP 릴레이) — 정책 및 유지보수 리스크로 제외
- `2026-11-18 ~ 2026-12-21` 누락 기간의 과거 가격 복원 — 지나간 시점 가격은 사후 복원 불가
- Chrome 무신사 로그인 및 `MUSINSA_COOKIE` GitHub Secret 수동 갱신 — 사용자 본인 인증 절차로 구현 후 별도 실행 안내

### Lateral
| # | 기법 | 후보 | 채택 / 부분 채택 / 기각 및 이유 |
|---|---|---|---|
| 5 | Assumption Inversion | A. Two-Tier `daily`(Actions 비차단 API 기준선 + Mac 변동분 `opencli`) / B. Stateless Mac Fetcher(JSON 스냅샷 업로드) + Actions 단일 DB 기록자 / C. `launchd` 제거 후 Chrome 사용 시점 동기화 | **전부 기각(대안으로 보존)**: A는 `musinsa-wide`가 5개 대분류만 커버해 신발·잡화 등 찜 품목 누락 및 2중 큐 복잡도 과다; B는 `CLOT_ACTIONS_DAILY=false`와 `data-4910` Release가 이미 단일 기록자 충돌을 해결하므로 신규 ingest 워크플로우 불필요; C는 자동 일일 catch-up 상실 |
| 7 | Concept Fan | A. 온디맨드 Pull 검증(배치 중단, 구매 시점 CLI/`ask-musinsa` 조회+캐시) / B. 당일 급락·신규 찜 소수(<20개) 마이크로 퍼널 / C. 4910 지갑 쿠폰 대상만 역방향 검증 + UI 범위 표시 | **A 부분 채택, B·C 기각(대안으로 보존)**: A의 "배치 중단 + 기존 코드·온디맨드 조회 경로 보존" 채택(신규 캐시 훅은 이번 복구 범위에서 생략); B는 신규 필터 오케스트레이션 부담 및 정가 유지+쿠폰 신규 발급 건 누락; C는 `collectPositiveTargets`가 광역 쿠폰을 완전 커버하지 못하며 UI 변경 필요 |

---

## Implementation Spec

### 1. Components & Files to Touch

1. **Musinsa PLP API version matcher (`v2` → `v\d+`)**
   - `src/discovery.js`:
     - Export `isMusinsaPlpApiUrl(url)` matching `/\/api2\/dp\/v\d+\/plp\/goods\b/.test(String(url || ''))`.
     - Replace `targetUrl.includes('/api2/dp/v2/plp/goods')` at `src/discovery.js:102` with `isMusinsaPlpApiUrl(targetUrl)`.
   - `src/musinsaWide/client.js`:
     - Import `isMusinsaPlpApiUrl` from `../discovery.js`.
     - Replace `String(args[0]).includes('/api2/dp/v2/plp/goods')` at `src/musinsaWide/client.js:41` with `isMusinsaPlpApiUrl(args[0])`.
   - `tests/discovery.test.js`, `tests/musinsa-wide-client.test.js`:
     - Add test cases for `/api2/dp/v4/plp/goods?...` alongside existing `v2` fixtures so both versions parse as JSON and fail fast on malformed JSON.

2. **Zero-success guard & Mac `daily` hardening (`src/collector.js`, `src/cli.js`)**
   - `src/collector.js`:
     - Add `preferOpenCli = false` option to `collectPricesForActiveItems()`. When `preferOpenCli && !skipOpenCli`, skip Stage 1 (`collectAuthenticatedPrices` against `www.musinsa.com/products/:id`) and go directly to Stage 2 (`opencli musinsa my-prices`).
     - Guard `dbInstance.recordDailyRun(...)` at `src/collector.js:603`: if `activeItems.length > 0 && results.success === 0`, do **not** insert a `daily_runs` row (and set `results.aborted = true`, `results.abortReason = 'zero_items_collected'`).
   - `src/cli.js`:
     - In `handleDailyRun()` (`src/cli.js:765`):
       - When `deferred` (`!power.bridgeUsable`) and `preferOpenCli` / Mac local daemon mode is active (direct parser blocked by Cloudflare 403), skip collection cleanly (`⏭ [Daily Deferred] Mac asleep/bridge unavailable; waiting for next catch-up tick`) without recording `daily_runs` or committing.
       - Pass `preferOpenCli: !deferred && !flags['force-https-auth']` when running locally with usable bridge (adjustable per `#11`).
       - If `results.aborted` (`results.total > 0 && results.success === 0`): skip `exportDataForGit()`, `tryGitAutoCommit()`, and `generateDashboardHtml()`; send one Telegram failure alert (deduplicated per day via session meta or lock) and set `process.exitCode = 1`.
       - In `tryGitAutoCommit()`: run `git pull --rebase --autostash origin main` before committing/pushing `data/prices.db` + `data/latest_prices.json`; if push fails, log the error clearly and notify Telegram (never silently swallow).

3. **Mac `launchd` scheduler for `4910` (per `#6`)**
   - `src/cli.js`:
     - Add `run4910DailyJob()` (invoked by `node src/cli.js daily-4910`):
       1. Check `data/4910.db` (after `4910-db pull` or local lock file) for today's KST `scan_runs` row with `complete = 1`; if already complete and not `--force`, log one skip line and exit 0.
       2. Run `4910-db pull` → `track-4910` → `4910-db push`.
       3. On success, trigger `gh workflow run pages.yml` (best-effort; warn on failure).
       4. On failure, exit non-zero and send one Telegram failure notice (deduplicated per day).
     - Extend `daemon-install` / `daemon-uninstall` (or add `daemon-4910-install` / unified install) to install `~/Library/LaunchAgents/com.clot.4910-tracker.plist` with `caffeinate -i -s`, schedule 10:30 + 30-min catch-up until 22:00, logging to `logs/4910.log` and `logs/4910.err`.

4. **GitHub Actions workflow & variable updates (per `#5`, `#7`, `#9`)**
   - Repository variables (via `gh variable set`):
     - `CLOT_ACTIONS_DAILY=false` (stops `daily.yml` schedule; manual `workflow_dispatch` still works).
     - `CLOT_MUSINSA_POINTS_ENABLED=0` (cleanly skips `musinsa-points.yml` via existing gate).
   - `.github/workflows/4910.yml`:
     - Remove or guard `schedule:` (keep `workflow_dispatch` for manual probes/runs).
   - `.github/workflows/4910-full.yml`:
     - Remove `workflow_run:` trigger (keep `workflow_dispatch` only so 32-worker Actions fan-out does not auto-fail).
   - `.github/workflows/daily.yml`:
     - Ensure zero-success exit code `1` from `node src/cli.js daily` fails the job before `git push` if ever manually dispatched.

### 2. Data Flow

```
[GitHub Actions — 11:30 KST]
  musinsa-wide.yml
    → musinsa-db pull → track-musinsa (v4 PLP API + coupon PLP API) → musinsa-db push
    → check-musinsa-wide.js (PASS)
    → triggers pages.yml → deploys GitHub Pages

[Local Mac launchd — 09:30 KST + 30m catch-up when awake]
  com.musinsa.price-tracker (`node src/cli.js daily`)
    → probeBrowserBridge() (skip quietly if asleep)
    → syncLikedItemsFromMusinsa() (HTTPS `like.musinsa.com` or OpenCLI)
    → collectPricesForActiveItems({ preferOpenCli: true }) via `opencli musinsa my-prices`
    → verify results.success > 0 (else abort + Telegram alert, no DB/git write)
    → git pull --rebase --autostash → commit & push data/prices.db
    → triggers pages.yml (`on: push: paths: [data/prices.db]`)

[Local Mac launchd — 10:30 KST + 30m catch-up]
  com.clot.4910-tracker (`node src/cli.js daily-4910`)
    → skip if today's KST complete=1 already recorded
    → 4910-db pull → track-4910 (home IP) → 4910-db push (Release `data-4910`)
    → `gh workflow run pages.yml` → deploys GitHub Pages
```

### 3. Error Handling
- **0-item collection**: Never writes `daily_runs` with `total_tracked = 0`, never commits/pushes `data/prices.db`, sets `process.exitCode = 1`, sends deduplicated Telegram alert.
- **Mac asleep / DarkWake**: Logs one skip line, exits `0`, waits for next 30-minute catch-up tick.
- **OpenCLI / Chrome logged out**: `opencli` returns unauthenticated or fails → triggers existing `notifySessionWarning`, aborts if 0 items collected (or follows `#8` if user chooses public-price fallback).
- **Git push conflict**: `git pull --rebase --autostash` before push; if still rejected, alerts Telegram and exits non-zero.
- **4910 Release pull/push failure**: Chains strictly (`pull && track && push`) so a failed pull never overwrites Release history with a fresh DB (`src/cli.js:527-533`).

### 4. Verification Plan
1. `git pull origin main` to sync local workspace before editing.
2. `npm test` — all existing tests plus new tests for `v4` PLP parsing, 0-item `daily_runs` abort guard, `preferOpenCli`, and `daily-4910` lock/flow.
3. Live dry-run check of `musinsa-wide` pagination (`node src/cli.js track-musinsa --category 001 --depth 2 --dry-run`) verifying page 2 (`v4`) succeeds.
4. Manual dispatch of `musinsa-wide.yml` (`mode=scan`) on GitHub Actions after push + verify `pages.yml` deploys cleanly.
5. After user logs into Musinsa in Chrome and updates `MUSINSA_COOKIE`, run `node src/cli.js daily --force --assume-awake` and `node src/cli.js daily-4910` locally and verify `/audit` returns `PASS`.

---

## Technical Choices
| # | Choice | Answer | Why |
|---|---|---|---|
| 12 [confirmed] | PLP API URL matching helper | Extract `isMusinsaPlpApiUrl(url)` (`/\/api2\/dp\/v\d+\/plp\/goods\b/`) in `src/discovery.js` and import it in `src/musinsaWide/client.js` | Removes duplicate hardcoded `v2` checks (`src/discovery.js:102`, `src/musinsaWide/client.js:41`) and survives future `v5+` bumps |
| 13 [confirmed] | Where to enforce the 0-item guard | Both `collectPricesForActiveItems` (skip `recordDailyRun` at `src/collector.js:603`) and `handleDailyRun` (skip git commit/export, alert, `exitCode = 1` at `src/cli.js:875`) | Prevents `daily_runs` from poisoning `visualizer.js:488` / `dashboard-coverage.js:12` freshness checks and prevents green-checkmark 0-item commits in Actions |
| 14 [confirmed] | 4910 daily idempotency check | Check `scan_runs` (`date = KST today AND complete = 1`) in `data/4910.db` (plus lightweight local date marker before pulling 2GB DB on catch-up ticks) | Avoids re-downloading the ~2GB `4910.db` every 30 minutes once today's scan already succeeded |
| 15 [confirmed] | `musinsa-wide` deployment before `MUSINSA_COOKIE` renewal | Rely on existing `continue-on-error: true` on session restore (`.github/workflows/musinsa-wide.yml:43`) so `v4` scan + push can be verified immediately even before cookie refresh | Existing workflow design already isolates coupon session failure from product scan; renewing `MUSINSA_COOKIE` afterwards restores green status and coupon discovery |
| 16 [confirmed] | Test coverage scope | Extend `tests/discovery.test.js`, `tests/musinsa-wide-client.test.js`, `tests/collector.test.js`, and add `tests/cli-daily-4910.test.js` | Matches existing `node --test 'tests/*.test.js'` suite without introducing new test tooling |
