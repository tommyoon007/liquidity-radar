# 💧 유동성 레이더 (Liquidity Radar)

미국 화폐 유동성을 매일 한눈에 점검하는 PWA 대시보드.

- 라이브: https://tommyoon007.github.io/liquidity-radar/
- 피클 미니앱 + GitHub Pages PWA — 같은 UI/데이터(`data/liquidity.json`)

## 지표
- 순유동성 = 연준 총자산(WALCL) − TGA 주간 평균(WTREGEN) − 역레포(RRPONTSYD) · 1주/4주 변화 · 2년 범위 퍼센타일
- M2 통화량(M2SL) 및 전년 대비 YoY
- 연준 총자산(WALCL) — QE/QT/중립 추세
- 재무부 일반계좌 TGA (WTREGEN 주간 평균 + Treasury Fiscal Data 일별 마감)
- 역레포 ON RRP (RRPONTSYD) — $50B 완충재 경고
- 은행 지급준비금(WREBAL) — $3T 경계선
- 단기 자금 배관: SOFR − IORB 스프레드(bp), EFFR, SRF 이용액

모든 수치는 공식 무료 출처(FRED CSV · NY Fed Markets API · US Treasury Fiscal Data)에서 수집합니다.
조회 실패 시 임의 값으로 채우지 않고 직전 검증값을 유지하며 기준일 지연 배지를 표시합니다.

## 자동 갱신
- GitHub Actions `.github/workflows/update.yml`
  - 매일 08:30 KST (`30 23 * * *` UTC) + `workflow_dispatch`
  - `python3 collect.py` → `data/liquidity.json` 커밋 → `main`·`gh-pages` 푸시 → GitHub Pages 자동 배포
- GitHub Pages는 `gh-pages` 브랜치(root)에서 배포됩니다. `main`과 `gh-pages` 내용은 같습니다.
- 참고: 유동성 지표(Shadow v2 백테스트 2014~2026)는 기존 앱 점수식에 넣지 않고 참고 배지용으로만 씁니다.

## 파일
- `index.html` · `style.css` · `app.js` · `sw.js` · `manifest.json` · `icon-192.png` · `icon-512.png`
- `collect.py` · `data/liquidity.json`
- 피클 미니앱 소스: `mini-apps/liquidity-radar/` (index.html + app.py)
