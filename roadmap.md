# Current work

- [x] Clear oversized scheduled-job history (5.3 GB removed; measured database size fell to 224 MB).
- [x] Add daily history retention at 03:38 UTC.
- [x] Reduce existing matchmaking cleanup to every five minutes, preserving its deployed logic.
- [x] Verify the guest loading screen and sign-in form in both local preview and on starmyte.com.
- [x] Verify old HTTP response cleanup and disk compaction (31 Dec: database 18 MB, HTTP log 288 kB, disk 4%).
- [x] Verify database recovery after restart (31 Dec: up, memory 49%, 6/60 connections, no alerts in 48 hours).
- [x] Verify sign-in and owner ship loading (31 Dec: signed-in hangar displays equipped STNGRY).
- [ ] Verify a live PVP match; waits on two signed-in players playing a match.

The deployed cleanup function's source was unavailable, so replacing it with a direct SQL job remains deferred until its exact expiry rule is available.

## Ship collection privacy

- [x] Restrict ship reads to owners, administrators and current opponents’ equipped ships.
- [x] Prevent forged matches and reopening ended matches from granting access.
- [x] Run permission regression tests and re-check the selected security finding (20 PostgreSQL permission tests pass; finding resolved; independent review clean).
- [ ] Verify a live two-player match; requires two signed-in player sessions.
