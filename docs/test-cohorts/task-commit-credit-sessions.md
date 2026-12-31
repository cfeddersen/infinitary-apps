# Task commit credit across session opens

This row belongs to the budget table in `docs/test-cohorts.md`.

| File | Depends on | Budget |
| --- | --- | --- |
| `src/core/helper/taskCommitCreditSessions.test.ts` | Real Git reads in a task session after its placement changes or it receives a stale approval, at the run's own priority. | 5 s default |
