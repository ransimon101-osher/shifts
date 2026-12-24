// Edge Function נפרדת: תכנון במנוע המתמטי (OR-Tools ב-GitHub Actions במאגר פרטי).
// לא נוגעת בפונקציה api. סודות: GITHUB_SOLVER_TOKEN (טוקן מוגבל, Actions בלבד, במאגר הפותר בלבד), GITHUB_SOLVER_REPO, MAIN_ADMIN.
// אבטחה: רק אחראי מחובר מפעיל. הבקשה נבנית כאן מהמסד, עם מזהים, תפקידים ותאריכים בלבד.
// ההרצה ב-GitHub מזדהה בזהות ההרצה החתומה של GitHub (OIDC). השרת מאמת חתימה, מאגר, ענף וקובץ הרצה,
// וקושר את הבקשה להרצה אחת: רק היא קוראת את הבקשה פעם אחת וכותבת את התוצאה פעם אחת. אין מפתחות בקלט או ביומן.
import { createClient } from "npm:@supabase/supabase-js@2";
import { createRemoteJWKSet, jwtVerify } from "npm:jose@5";

const db = createClient(Deno.env.get("SUPABASE_URL")!, Deno.env.get("SUPABASE_SERVICE_ROLE_KEY")!, { auth: { persistSession: false } });
const GH_TOKEN = Deno.env.get("GITHUB_SOLVER_TOKEN") ?? "";
const GH_REPO = Deno.env.get("GITHUB_SOLVER_REPO") ?? "";
const MAIN_ADMIN = (Deno.env.get("MAIN_ADMIN") ?? "").trim();
const BOT = Deno.env.get("TELEGRAM_BOT_TOKEN") ?? "";
const APP_URL = Deno.env.get("APP_URL") ?? "";

const cors = { "Access-Control-Allow-Origin": "*", "Access-Control-Allow-Headers": "content-type", "Access-Control-Allow-Methods": "POST, OPTIONS" };
const json = (b: unknown, s = 200) => new Response(JSON.stringify(b), { status: s, headers: { ...cors, "content-type": "application/json" } });
class AppError extends Error { relogin = false; }
const fail = (m: string, relogin = false): never => { const e = new AppError(m); e.relogin = relogin; throw e; };
const isUuid = (s: unknown) => typeof s === "string" && /^[0-9a-f-]{36}$/i.test(s);
const isDate = (s: unknown) => typeof s === "string" && /^\d{4}-\d{2}-\d{2}$/.test(s);
const int = (v: unknown, lo: number, hi: number, name: string) => {
  const n = Number(v); if (!Number.isInteger(n) || n < lo || n > hi) fail(`ערך לא תקין: ${name}`); return n;
};
const today = () => new Date().toLocaleDateString("en-CA", { timeZone: "Asia/Jerusalem" });
const sha = async (s: string) => Array.from(new Uint8Array(await crypto.subtle.digest("SHA-256", new TextEncoder().encode(s)))).map((b) => b.toString(16).padStart(2, "0")).join("");
const adminOf = (p: any) => !!p && (p.admin || p.name === MAIN_ADMIN);

async function who(token: unknown) {
  if (!isUuid(token)) fail("צריך להתחבר", true);
  const { data } = await db.from("sessions").select("person_id, preview, people(*)").eq("token", token).maybeSingle();
  const p: any = data?.people; if (!p) fail("פג תוקף החיבור, יש להתחבר מחדש", true);
  return { ...p, _preview: !!data?.preview };
}
// תצוגה מקדימה: מותר רק לחשב חלופות ולקרוא. כל כתיבה אחרת נחסמת כאן בשרת
const noPreview = (p: any) => { if (p._preview) fail("תצוגה מקדימה: שינויים בנתונים החיים חסומים"); };
const JWKS = createRemoteJWKSet(new URL("https://token.actions.githubusercontent.com/.well-known/jwks"));
async function runOf(oidc: unknown) {
  if (typeof oidc !== "string" || oidc.length > 8000) fail("אין הרשאה");
  try {
    const { payload: t }: any = await jwtVerify(oidc, JWKS, { issuer: "https://token.actions.githubusercontent.com", audience: "shifts-planner" });
    if (t.repository !== GH_REPO || t.ref !== "refs/heads/main" || t.event_name !== "workflow_dispatch"
      || !String(t.workflow_ref ?? "").startsWith(`${GH_REPO}/.github/workflows/solve.yml@`)) fail("אין הרשאה");
    return String(t.run_id);
  } catch (e) { if (e instanceof AppError) throw e; fail("אין הרשאה"); }
}
async function admin(token: unknown) { const p = await who(token); if (!adminOf(p)) fail("רק אחראי שיבוץ יכול לעשות את זה"); return p; }

// סד״כ מופחת: עד 4 ימים במצטבר לכל התקופה, ואף פעם לא מתחת ל-9. הקלה נקודתית לתכנית, לא שינוי של המינימום הקבוע
const RELIEF_DAYS = 4, RELIEF_FLOOR = 9;
// תקנים חסרים ביום: כל אדם ממלא תקן אחד, כמו בבדיקת התקינות של האתר
function missingRoles(s: any, slots: string[][], staff: string[], roles: Map<string, string[]>) {
  const cover = new Map<string, string[]>((s.cover ?? []).filter((c: any) => c.role !== "לוחם").map((c: any) => [c.role, c.covers ?? []]));
  const can = (pid: string, need: string[]) => {
    const rs = ["לוחם", ...(roles.get(pid) ?? [])];
    return need.some((n) => rs.includes(n) || rs.some((x) => (cover.get(x) ?? []).includes(n)));
  };
  const owner = new Map<string, number>();
  const take = (i: number, seen: Set<string>): boolean => staff.some((p) => {
    if (seen.has(p) || !can(p, slots[i])) return false;
    seen.add(p);
    if (owner.has(p) && !take(owner.get(p)!, seen)) return false;
    owner.set(p, i); return true;
  });
  return slots.filter((_, i) => !take(i, new Set())).map((n) => n.join(" / "));
}

// בקשה למנוע: נבנית מהמסד. מהדפדפן מגיעים רק מספרים להגדרות הטיוטה, וימי עבר (מזהים בלבד)
async function buildInput(b: any, asOf = today()) {
  const [{ data: st }, { data: people }, { data: cons }, { data: locks }, { data: wishes }] = await Promise.all([
    db.from("settings").select("data").eq("id", 1).maybeSingle(),
    db.from("people").select("id, roles, availability"),
    db.from("constraints").select("person_id, from_date, to_date, status").in("status", ["approved", "pending"]),
    db.from("locks").select("day, person_id, mode"),
    db.from("wishes").select("id, person_id, from_date, to_date, rotation, strength").eq("status", "approved"),
  ]);
  const s: any = st?.data ?? {}, d = b.draft ?? {};
  const start = isDate(d.start) ? d.start : s.start;
  if (!isDate(start)) fail("חסר תאריך התחלה");
  const settings = {
    start, days: int(d.days ?? s.days, 1, 120, "ימים"), min: int(d.min ?? s.min, 1, 60, "מינימום"),
    onDays: int(s.onDays, 1, 9, "מסגרת"), minRest: int(s.minRest || s.onDays, 1, 30, "מנוחה"),
    absoluteMax: int(d.absoluteMax ?? s.absoluteMax ?? 9, 1, 9, "תקרה"),
    roles: (s.roles ?? []).map((r: any) => ({ name: String(r.name), count: Number(r.count) | 0, max: Number(r.max) | 0 })),
    cover: (s.cover ?? []).map((r: any) => ({ role: String(r.role), covers: (r.covers ?? []).map(String) })),
    hummers: (s.hummers ?? []).filter((h: any) => h.name).map((h: any) => ({ name: String(h.name), needs: (h.needs ?? []).map((a: any) => a.map(String)) })),
  };
  const ids = new Set((people ?? []).map((p: any) => p.id));
  const o = b.options ?? {};
  const options = {
    minimumFullDays: int(o.minimumFullDays ?? 4, 2, 10, "ימי מנוחה מלאים"), reliefDays: int(o.reliefDays ?? RELIEF_DAYS, 0, RELIEF_DAYS, "ימי סד״כ מופחת"), floor: RELIEF_FLOOR,
    peerTolerance: int(o.peerTolerance ?? 2, 0, 4, "סף עמיתים"), maxPeerGap: int(o.maxPeerGap ?? 4, 1, 10, "פער"),
    maxChangeDates: int(o.maxChangeDates ?? 18, 1, settings.days, "מועדי חילוף"),
    seconds: 600, repair: true,
  };
  const frozen: Record<string, string[]> = {};
  for (const [t, row] of Object.entries(b.frozen ?? {})) {
    if (!isDate(t) || t >= asOf || !Array.isArray(row) || !row.every((x) => ids.has(x))) fail("ימי עבר לא תקינים");
    frozen[t] = row as string[];
  }
  const hint = Array.isArray(b.hint) && b.hint.length === settings.days && b.hint.every((r: any) => Array.isArray(r) && r.every((x: any) => ids.has(x))) ? b.hint : undefined;
  const input: any = {
    settings, asOf, frozen, options, hint,
    people: (people ?? []).map((p: any) => ({ id: p.id, roles: p.roles ?? [], weekendOnly: p.availability?.mode === "weekend1" })),
    constraints: (cons ?? []).map((c: any) => ({ pid: c.person_id, from: c.from_date, to: c.to_date, status: c.status })),
    locks: Object.fromEntries((locks ?? []).map((l: any) => [`${l.day}|${l.person_id}`, l.mode])),
    wishes: (wishes ?? []).filter((w: any) => ids.has(w.person_id)).map((w: any) => w.rotation
      ? { id: w.id, pid: w.person_id, strength: w.strength, rotation: w.rotation }
      : { id: w.id, pid: w.person_id, strength: w.strength, from: w.from_date, to: w.to_date }),
  };
  // טביעת הנתונים לזיהוי שינוי: בלי תלות בסדר השורות במסד, ובלי ימי עבר (האתר משווה אותם בעצמו)
  const { hint: _h, ...rest } = input, by = (a: any, z: any) => { const x = JSON.stringify(a), y = JSON.stringify(z); return x < y ? -1 : x > y ? 1 : 0; };
  const forHash = { ...rest, frozen: {}, people: [...input.people].sort(by), constraints: [...input.constraints].sort(by),
    wishes: [...input.wishes].sort(by), locks: Object.entries(input.locks).sort(by) };
  return { input, hash: await sha(JSON.stringify(forHash)) };
}

async function dispatch(job: string) {
  if (!GH_TOKEN || !/^[\w.-]+\/[\w.-]+$/.test(GH_REPO)) fail("המנוע עוד לא מחובר (חסר GITHUB_SOLVER_TOKEN או GITHUB_SOLVER_REPO)");
  const r = await fetch(`https://api.github.com/repos/${GH_REPO}/actions/workflows/solve.yml/dispatches`, {
    method: "POST",
    headers: { authorization: `Bearer ${GH_TOKEN}`, accept: "application/vnd.github+json", "x-github-api-version": "2022-11-28", "user-agent": "shifts-planner" },
    body: JSON.stringify({ ref: "main", inputs: { job } }),
  });
  if (r.status !== 204) fail(`לא הצלחתי להפעיל את המנוע (GitHub ${r.status})`);
}

async function notify(pid: string | null, text: string) {
  if (!BOT || !pid) return;
  const { data: p } = await db.from("people").select("telegram_chat_id").eq("id", pid).maybeSingle();
  if (!p?.telegram_chat_id) return;
  await fetch(`https://api.telegram.org/bot${BOT}/sendMessage`, { method: "POST", headers: { "content-type": "application/json" },
    body: JSON.stringify({ chat_id: p.telegram_chat_id, text: text + (APP_URL ? `\n${APP_URL}#forecast` : "") }) }).catch(() => {});
}

async function jobFor(b: any, status: string) {
  if (!isUuid(b.job)) fail("בקשה לא תקינה");
  const run = await runOf(b.oidc);
  const { data: j } = await db.from("plan_jobs").select("*").eq("id", b.job).maybeSingle();
  if (!j || j.status !== status) fail("אין הרשאה");
  if (status === "running" && j.run_id !== run) fail("אין הרשאה");
  if (Date.now() - new Date(j.created_at).getTime() > 30 * 60e3) fail("פג תוקף הבקשה");
  return { j, run };
}

async function handle(b: any) {
  switch (b.action) {
    case "start": {
      const me = await admin(b.token);
      const { data: busy } = await db.from("plan_jobs").select("id, created_at").in("status", ["queued", "running"]).gte("created_at", new Date(Date.now() - 25 * 60e3).toISOString());
      const BUSY = "כבר יש חישוב פעיל. התוצאה תגיע תוך כ-15 דקות.";
      if (busy?.length) fail(BUSY);
      const { input, hash } = await buildInput(b);
      // חישוב שנתקע נסגר, ואז האינדקס plan_jobs_one_active מבטיח שרק בקשה אחת נפתחת גם כששתיים מגיעות יחד
      await db.from("plan_jobs").update({ status: "failed", error: "החישוב לא הסתיים בזמן", input: null, finished_at: new Date().toISOString() })
        .in("status", ["queued", "running"]).lt("created_at", new Date(Date.now() - 25 * 60e3).toISOString());
      const { data: j, error } = await db.from("plan_jobs").insert({ created_by: me.id, input, input_hash: hash }).select("id").single();
      if (error?.code === "23505") fail(BUSY);
      if (error) throw error;
      try { await dispatch(j.id); } catch (e) {
        await db.from("plan_jobs").update({ status: "failed", error: (e as Error).message, input: null, finished_at: new Date().toISOString() }).eq("id", j.id);
        throw e;
      }
      return { job: j.id };
    }
    case "job_input": {
      const { j, run } = await jobFor(b, "queued");
      // נקשר להרצה הזו בלבד, ורק אם עוד אף הרצה לא לקחה את הבקשה
      const { data: took } = await db.from("plan_jobs").update({ status: "running", run_id: run }).eq("id", j.id).eq("status", "queued").select("id");
      if (!took?.length) fail("אין הרשאה");
      return { input: j.input };
    }
    case "job_result": {
      const { j } = await jobFor(b, "running");
      const ok = b.result && typeof b.result === "object" && JSON.stringify(b.result).length < 3e6;
      const si = j.input?.settings ?? {};
      const request = { draft: { min: si.min }, options: j.input?.options ?? {} };
      await db.from("plan_jobs").update({
        status: ok ? "done" : "failed", result: ok ? { ...b.result, request } : null, error: ok ? null : String(b.error ?? "תוצאה לא תקינה").slice(0, 300),
        input: null, finished_at: new Date().toISOString(),
      }).eq("id", j.id);
      await notify(j.created_by, ok ? "חישוב החלופות הסתיים. אפשר לראות אותן במסך החיזוי." : "חישוב החלופות נכשל. אפשר לנסות שוב מהחיזוי.");
      return { ok: true };
    }
    case "job_status": {
      await admin(b.token);
      const { data: j } = await db.from("plan_jobs").select("id, status, created_at, finished_at, result, error, input_hash").order("created_at", { ascending: false }).limit(1).maybeSingle();
      if (!j) return { job: null };
      let changed = false;
      if (j.status === "done" && b.draft) {
        // בודקים מול ההגדרות שהחישוב רץ איתן ומול יום החישוב, כדי שרענון הדף או מעבר יום לא ייראו כשינוי בנתונים
        const q = j.result?.request, day = new Date(j.created_at).toLocaleDateString("en-CA", { timeZone: "Asia/Jerusalem" });
        const { hash } = await buildInput({ draft: { ...b.draft, ...(q?.draft ?? {}) }, options: q?.options ?? b.options }, day).catch(() => ({ hash: "" }));
        changed = hash !== j.input_hash;
      }
      const { input_hash: _x, ...rest } = j;
      return { job: { ...rest, changed } };
    }
    case "plan_save": {
      const me = await admin(b.token); noPreview(me);
      const rows = b.rows, s = b.settings ?? {};
      if (!Array.isArray(rows) || !rows.length || rows.length > 120) fail("תכנית לא תקינה");
      const { data: j } = isUuid(b.job) ? await db.from("plan_jobs").select("result").eq("id", b.job).maybeSingle() : { data: null };
      if (j) {
        if (j.result?.needsDecision && b.relaxed !== true) fail("החלופה מקלה בבקשות מחייבות. צריך לאשר את ההקלה במפורש.");
      }
      const { data: people } = await db.from("people").select("id, roles");
      const { data: cfg } = await db.from("settings").select("data").eq("id", 1).maybeSingle();
      const perm = cfg?.data ?? {};
      const ids = new Set((people ?? []).map((p: any) => p.id)), min = int(s.min, 1, 60, "מינימום");
      if (min < Number(perm.min ?? 1)) fail("אי אפשר לשמור תכנית מתחת למינימום הקבוע. ירידה נקודתית נשמרת רק כסד״כ מופחת שאושר.");
      // סד״כ מופחת: רק ימים שהמנוע הציע, באישור מפורש, בלי לפגוע באף תקן של בעל תפקיד או של האמר
      const asked = b.relief && typeof b.relief === "object" ? b.relief : {}, relief: Record<string, number> = {}, now = today();
      const offered = new Map<string, number>((j?.result?.reduced?.shortages ?? []).map((g: any) => [g.date, g.strength]));
      const roles = new Map<string, string[]>((people ?? []).map((p: any) => [p.id, p.roles ?? []]));
      const roster = (perm.roles ?? []).flatMap((r: any) => Array(Math.max(0, r.count | 0)).fill([r.name]));
      const cars = (perm.hummers ?? []).filter((h: any) => h.name).flatMap((h: any) => h.needs ?? []);
      let low = 0;
      for (const r of rows) {
        if (!isDate(r.d) || !Array.isArray(r.staff) || !r.staff.every((x: any) => ids.has(x)) || new Set(r.staff).size !== r.staff.length) fail("תכנית לא תקינה");
        if (r.staff.length >= min) continue;
        low++;
        if (r.d < now) continue; // עבר: היסטוריה, לא תכנון. נספר במכסה של ארבעת הימים
        if (asked[r.d] !== r.staff.length || offered.get(r.d) !== r.staff.length) fail("אי אפשר לשמור תכנית עם חוסר באיוש שלא הוצע ואושר כסד״כ מופחת.");
        if (r.staff.length < RELIEF_FLOOR) fail(`הסד״כ לא יכול לרדת מתחת ל-${RELIEF_FLOOR}.`);
        const lack = [...missingRoles(perm, roster, r.staff, roles), ...missingRoles(perm, cars, r.staff, roles)];
        if (lack.length) fail(`ביום ${r.d} חסר בעל תפקיד (${lack.join(", ")}). אי אפשר לאשר סד״כ מופחת על חשבון תקן.`);
        relief[r.d] = r.staff.length;
      }
      if (Object.keys(relief).length) {
        if (b.reliefApproved !== true) fail("סד״כ מופחת דורש אישור מפורש של האחראי.");
        if (low > RELIEF_DAYS) fail(`אפשר לכל היותר ${RELIEF_DAYS} ימים בסד״כ מופחת בכל התקופה.`);
      }
      // שמירה חוזרת של אותה תכנית לא יוצרת תכנית נוספת
      const flat = (r: any) => JSON.stringify((r ?? []).map((x: any) => [x.d, x.staff]));
      const active = async () => (await db.from("plans").select("id, rows, settings").eq("active", true).maybeSingle()).data;
      const same = (a: any) => !!a && a.settings?.min === min && flat(a.rows) === flat(rows);
      const prev = await active();
      if (same(prev)) return { ok: true };
      // הקלות שאושרו בתכנית הקודמת נשמרות רק לימים שכבר עברו
      for (const [d, n] of Object.entries(prev?.settings?.relief ?? {})) if (d < now && rows.some((r: any) => r.d === d)) relief[d] = n as number;
      if (prev) await db.from("plans").update({ active: false }).eq("id", prev.id);
      const { error } = await db.from("plans").insert({ approved_by: me.id, job_id: isUuid(b.job) ? b.job : null, settings: { min, onDays: int(s.onDays, 1, 9, "מסגרת"), start: rows[0].d, days: rows.length, ...(Object.keys(relief).length ? { relief } : {}) }, rows, summary: b.summary ?? null });
      if (error?.code === "23505") { if (same(await active())) return { ok: true }; fail("תכנית אחרת נשמרה באותו זמן. רעננו ובדקו את הלוח."); }
      if (error) throw error;
      return { ok: true };
    }
    case "plan_get": {
      await who(b.token);
      const { data } = await db.from("plans").select("created_at, settings, rows, summary").eq("active", true).maybeSingle();
      return { plan: data ?? null };
    }
    case "wish_list": {
      const me = await who(b.token);
      let q = db.from("wishes").select("id, person_id, from_date, to_date, rotation, strength, note, status, created_at").order("created_at");
      if (!adminOf(me)) q = q.eq("person_id", me.id);
      const { data } = await q;
      return { wishes: (data ?? []).map((w: any) => ({ id: w.id, pid: w.person_id, from: w.from_date, to: w.to_date, rotation: w.rotation, strength: w.strength, note: w.note, status: w.status })) };
    }
    case "wish_add": {
      const me = await who(b.token), adm = adminOf(me); noPreview(me);
      const pid = adm && isUuid(b.pid) ? b.pid : me.id;
      const strength = b.strength === "must" ? "must" : "pref";
      const row: any = { person_id: pid, strength, note: String(b.note ?? "").slice(0, 200), created_by: me.id,
        status: strength === "must" && !adm ? "pending" : "approved" };
      if (b.rotation !== undefined && b.rotation !== null) row.rotation = int(b.rotation, 1, 20, "סבב");
      else { if (!isDate(b.from) || !isDate(b.to) || b.to < b.from) fail("תאריכים לא תקינים"); row.from_date = b.from; row.to_date = b.to; }
      // בקשה זהה שכבר קיימת (ולא נדחתה) לא נוספת שוב, ולא נשלחת עליה הודעה. מאחור יש אינדקס ייחודי wishes_no_dup
      const { data: mine } = await db.from("wishes").select("id, from_date, to_date, rotation, strength").eq("person_id", pid).neq("status", "rejected");
      if ((mine ?? []).some((w: any) => ["from_date", "to_date", "rotation", "strength"].every((k) => (w[k] ?? null) === (row[k] ?? null)))) return { ok: true, dup: true };
      const { count } = await db.from("wishes").select("id", { count: "exact", head: true }).eq("person_id", pid);
      if ((count ?? 0) >= 20) fail("אפשר עד 20 בקשות לאדם");
      const { error } = await db.from("wishes").insert(row);
      if (error?.code === "23505") return { ok: true, dup: true };
      if (error) fail("שמירה נכשלה");
      if (row.status === "pending" && BOT) {
        const { data: admins } = await db.from("people").select("telegram_chat_id, admin, name").not("telegram_chat_id", "is", null);
        const { data: p } = await db.from("people").select("name").eq("id", pid).maybeSingle();
        const when = row.rotation ? `הסבב ה-${row.rotation}` : `${row.from_date}${row.to_date !== row.from_date ? " – " + row.to_date : ""}`;
        for (const a of (admins ?? []).filter((a: any) => a.admin || a.name === MAIN_ADMIN))
          await fetch(`https://api.telegram.org/bot${BOT}/sendMessage`, { method: "POST", headers: { "content-type": "application/json" },
            body: JSON.stringify({ chat_id: a.telegram_chat_id, text: `בקשה מחייבת לשיבוץ: ${p?.name} מבקש לעבוד ב${when}. אפשר לאשר או לדחות במסך האילוצים.` + (APP_URL ? `\n${APP_URL}#requests` : "") }) }).catch(() => {});
      }
      return { ok: true };
    }
    case "wish_cancel": {
      const me = await who(b.token); noPreview(me);
      if (!isUuid(b.id)) fail("בקשה לא תקינה");
      if (adminOf(me)) await db.from("wishes").delete().eq("id", b.id);
      else await db.from("wishes").delete().eq("id", b.id).eq("person_id", me.id).or("status.eq.pending,strength.eq.pref");
      return { ok: true };
    }
    case "wish_decide": {
      const me = await admin(b.token); noPreview(me);
      if (!isUuid(b.id) || !["approved", "rejected"].includes(b.status)) fail("בקשה לא תקינה");
      const { error } = await db.from("wishes").update({ status: b.status, decided_by: me.id }).eq("id", b.id);
      if (error) fail(error.code === "23505" ? "כבר קיימת בקשה זהה פעילה" : "שמירה נכשלה");
      return { ok: true };
    }
    case "check": {
      // בדיקת חיבור בלבד: כן/לא, בלי פרטים
      let github = 0;
      if (GH_TOKEN && /^[\w.-]+\/[\w.-]+$/.test(GH_REPO)) {
        const r = await fetch(`https://api.github.com/repos/${GH_REPO}/actions/workflows/solve.yml`, { headers: { authorization: `Bearer ${GH_TOKEN}`, accept: "application/vnd.github+json", "user-agent": "shifts-planner" } });
        github = r.status;
      }
      return { token: !!GH_TOKEN, repo: !!GH_REPO, github };
    }
    case "plan_clear": {
      noPreview(await admin(b.token));
      await db.from("plans").update({ active: false }).eq("active", true);
      return { ok: true };
    }
  }
  fail("פעולה לא מוכרת");
}

Deno.serve(async (req) => {
  if (req.method === "OPTIONS") return new Response(null, { headers: cors });
  if (req.method === "GET" && new URL(req.url).searchParams.has("check")) return json(await handle({ action: "check" }));
  if (req.method !== "POST") return json({ error: "POST only" }, 405);
  try { return json(await handle(await req.json())); }
  catch (e) {
    if (e instanceof AppError) return json({ error: e.message, relogin: e.relogin }, 400);
    console.error((e as Error)?.message);
    return json({ error: "שגיאת שרת" }, 500);
  }
});
