Plan: docs/superpowers/plans/2026-07-22-aliyun-account-domain-selection.md
Base: f7570c4
Task 1: complete (commits f7570c4..698c83c, review clean)
Task 2: complete (commits 6c92fd8..3cd95eb, review clean)
Task 3: complete (commit 3cd95eb, review clean)
Task 4: complete (selective import, saleability barriers, concurrency coverage, and independent review clean)
Task 5: complete (source-routed DNS writes, canonical locks, barrier coverage, and independent review clean)
Deferred to Task 3: validate normal-length AccessKey IDs before masked serialization.
Deferred to Task 4: remove global sync and free-text manual-domain routes.
Deferred to Task 7: remove environment-backed Aliyun source creation from seed data.

Plan: docs/superpowers/plans/2026-07-22-domain-pool-removal.md
Base: c24ae57
Domain removal Task 1: complete (commits c24ae57..85e2690, review clean)
Account selection frontend baseline: complete (commits 85e2690..992d8cd, review approved; recheck coarse-pointer measurements during final browser pass)
Domain removal Task 2: complete (commits 992d8cd..7ff17d7, independent review clean)
Final verification: 22 test files / 237 tests passed; typecheck, production build, diff check, and production dependency audit passed (0 vulnerabilities).
Browser flow: qisarah.cn removed and restored through account selection; pool count 9 -> 8 -> 9 and account import count 1 -> 0 -> 1.
Responsive pass: 1440x900, 768x1024, 390x844, and 320x568 had no document overflow. Coarse-pointer emulation matched and account actions measured client/scroll 184x90 with 44px controls.

Plan: docs/superpowers/plans/2026-07-23-dns-selection-and-legacy-cleanup.md
Base: c1f90c2
Task 1: complete (commits c1f90c2..16965da, review clean; 15 focused tests and typecheck passed on controller verification)
Task 2: complete (commits 16965da..3d2d2aa, review clean after recovery-copy fix; 17 focused tests and typecheck passed on controller verification)
Task 3: complete (commits 3d2d2aa..4112b3c, review clean; 75 focused backend tests and typecheck passed on controller verification)
Task 4: complete (23 test files / 243 tests passed; typecheck, production build, diff check, and production dependency audit passed with 0 vulnerabilities. Browser: qisarah.cn opens selected in DNS; unavailable legacy DNS actions show reasons; unreferenced disabled manual assets expose removal while dependency-blocked assets remain disabled. Responsive checks at 1440x900, 768x1024, 390x844, and 320x568 had no document horizontal overflow. No real domain was removed.)
Final review fixes: complete (commit 259ffdd; error-state sources are rejected before provider use, and production requires SMTP host/from. Controller verification: 99 focused tests and 248 total tests passed; typecheck, build, diff check, and production audit passed.)
Whole-branch review scope adjudication: migration/dependency finding was pre-plan only. `c1f90c2..HEAD` contains no package or migration changes; older additions were authorized by the 2026-07-21 portal and 2026-07-22 account-selection plans.
