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
