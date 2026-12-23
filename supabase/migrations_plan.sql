-- תכנון במנוע המתמטי: בקשות הרצה ותכנית מאושרת. אין גישה ציבורית (RLS בלי מדיניות). רק השרת ניגש.
create table if not exists plan_jobs (
  id uuid primary key default gen_random_uuid(),
  created_by uuid references people(id) on delete set null,
  created_at timestamptz not null default now(),
  status text not null default 'queued' check (status in ('queued','running','done','failed')),
  key_hash text,                 -- גיבוב של האסימון החד-פעמי. נמחק בסיום
  input jsonb,                   -- מזהים, תפקידים ותאריכים בלבד. נמחק כשהתוצאה חוזרת
  input_hash text,               -- לזיהוי שינוי בנתונים מאז הבקשה
  result jsonb,
  error text,
  finished_at timestamptz
);
alter table plan_jobs enable row level security;

create table if not exists plans (
  id uuid primary key default gen_random_uuid(),
  created_at timestamptz not null default now(),
  approved_by uuid references people(id) on delete set null,
  job_id uuid references plan_jobs(id) on delete set null,
  active boolean not null default true,
  settings jsonb not null,       -- ההגדרות שהתכנית נבנתה לפיהן (מסגרת, מינימום)
  rows jsonb not null,           -- [{d, staff:[uuid]}] לכל יום בתקופה
  summary jsonb                  -- מדדים לתצוגה
);
alter table plans enable row level security;
create unique index if not exists plans_one_active on plans (active) where active;

-- זמינות גמישה: מצב ('full' | 'weekend1') והערה חופשית
alter table people add column if not exists availability jsonb not null default '{"mode":"full","note":""}';

-- בקשות חיוביות לשיבוץ: תאריכים או סבב לפי מספר. העדפה (pref) או מחייב (must, באישור אחראי)
create table if not exists wishes (
  id uuid primary key default gen_random_uuid(),
  person_id uuid not null references people(id) on delete cascade,
  from_date date, to_date date, rotation int check (rotation between 1 and 20),
  strength text not null default 'pref' check (strength in ('pref','must')),
  note text not null default '',
  status text not null default 'approved' check (status in ('pending','approved','rejected')),
  created_by uuid references people(id) on delete set null,
  decided_by uuid references people(id) on delete set null,
  created_at timestamptz not null default now(),
  check ((rotation is not null and from_date is null and to_date is null) or (rotation is null and from_date is not null and to_date >= from_date))
);
alter table wishes enable row level security;
