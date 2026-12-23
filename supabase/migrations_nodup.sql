-- מניעת כפילויות. חל על רשומות מ-23/12/2026 ואילך, כי הכפילויות הישנות מחכות להחלטה של האחראי.
create unique index if not exists constraints_no_dup on constraints
  (person_id, from_date, to_date, kind, coalesce(leave_at, ''), coalesce(return_at, ''))
  where status <> 'rejected' and created_at >= '2026-12-23 00:00:00+00'::timestamptz;
create unique index if not exists wishes_no_dup on wishes
  (person_id, coalesce(from_date, '2000-01-01'::date), coalesce(to_date, '2000-01-01'::date), coalesce(rotation, 0), strength)
  where status <> 'rejected';
create unique index if not exists plan_jobs_one_active on plan_jobs ((true)) where status in ('queued', 'running');
