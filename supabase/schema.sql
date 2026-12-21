-- מערכת סידור משמרות: מסד הנתונים
-- להריץ פעם אחת ב-Supabase: SQL Editor > New query > להדביק הכול > Run
-- לפני ההרצה: לשנות בשורה האחרונה את השם והקוד של האחראי הראשי.

create extension if not exists pgcrypto;

create table if not exists people (
  id uuid primary key default gen_random_uuid(),
  name text not null unique,
  code text not null unique,
  roles text[] not null default '{}',
  admin boolean not null default false,
  telegram_chat_id bigint,
  tg_link text,
  fails int not null default 0,
  locked_until timestamptz,
  created_at timestamptz not null default now()
);

create table if not exists sessions (
  token uuid primary key,
  person_id uuid not null references people(id) on delete cascade,
  created_at timestamptz not null default now()
);

create table if not exists constraints (
  id uuid primary key default gen_random_uuid(),
  person_id uuid not null references people(id) on delete cascade,
  from_date date not null,
  to_date date not null,
  kind text not null default 'hard' check (kind in ('hard','dynamic')),
  note text not null default '',
  status text not null default 'pending' check (status in ('pending','approved','rejected')),
  decided_by uuid references people(id) on delete set null,
  created_at timestamptz not null default now(),
  check (to_date >= from_date)
);

create table if not exists locks (
  day date not null,
  person_id uuid not null references people(id) on delete cascade,
  mode text not null check (mode in ('in','out')),
  primary key (day, person_id)
);

create table if not exists settings (
  id int primary key default 1 check (id = 1),
  data jsonb not null
);

-- אף אחד לא ניגש לטבלאות ישירות מהדפדפן. רק השרת (Edge Function) עם מפתח השירות.
alter table people enable row level security;
alter table sessions enable row level security;
alter table constraints enable row level security;
alter table locks enable row level security;
alter table settings enable row level security;
revoke all on people, sessions, constraints, locks, settings from anon, authenticated;
grant usage on schema public to service_role;
grant all on people, sessions, constraints, locks, settings to service_role;

insert into settings (id, data) values (1, '{
  "start": "2027-01-03", "days": 42, "min": 6, "onDays": 7, "swapDays": [0, 4],
  "roles": [{"name": "חובש", "count": 1}]
}') on conflict (id) do nothing;

-- האחראי הראשי. השם חייב להיות זהה לסוד MAIN_ADMIN. הקוד: 6 ספרות שתבחר.
insert into people (name, code, admin) values ('רן', '000000', true) on conflict (name) do nothing;
