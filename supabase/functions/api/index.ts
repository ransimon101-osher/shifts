// Edge Function: השרת של מערכת סידור המשמרות.
// מטפל בכל הבקשות מהאתר, ובהודעות וכפתורים מבוט הטלגרם.
// סודות (Edge Functions > Secrets): TELEGRAM_BOT_TOKEN, TELEGRAM_SECRET, MAIN_ADMIN, APP_URL
import { createClient } from "npm:@supabase/supabase-js@2";

const db = createClient(
  Deno.env.get("SUPABASE_URL")!,
  Deno.env.get("SUPABASE_SERVICE_ROLE_KEY")!,
  { auth: { persistSession: false } },
);
const BOT = Deno.env.get("TELEGRAM_BOT_TOKEN") ?? "";
const TG_SECRET = Deno.env.get("TELEGRAM_SECRET") ?? "";
const MAIN_ADMIN = (Deno.env.get("MAIN_ADMIN") ?? "").trim();
const APP_URL = Deno.env.get("APP_URL") ?? "";

const cors = {
  "Access-Control-Allow-Origin": "*",
  "Access-Control-Allow-Headers": "content-type",
  "Access-Control-Allow-Methods": "POST, GET, OPTIONS",
};
const json = (b: unknown, s = 200) =>
  new Response(JSON.stringify(b), { status: s, headers: { ...cors, "content-type": "application/json" } });

class AppError extends Error { relogin = false; }
const fail = (m: string, relogin = false): never => { const e = new AppError(m); e.relogin = relogin; throw e; };
const esc = (s: unknown) => String(s ?? "").replace(/[&<>]/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;" }[c]!));
const isDate = (s: unknown) => typeof s === "string" && /^\d{4}-\d{2}-\d{2}$/.test(s);
const isUuid = (s: unknown) => typeof s === "string" && /^[0-9a-f-]{36}$/i.test(s);
const rnd = (n: number) => crypto.getRandomValues(new Uint32Array(1))[0] % n;
const short = (d: string) => { const [, m, day] = d.split("-"); return `${+day}/${+m}`; };
const isAt = (s: unknown) => typeof s === "string" && /^\d{4}-\d{2}-\d{2} \d{2}:\d{2}$/.test(s);
const fmtAt = (s: string) => `${short(s.slice(0, 10))} ${s.slice(11)}`;

async function tg(method: string, body: unknown) {
  if (!BOT) return null;
  const r = await fetch(`https://api.telegram.org/bot${BOT}/${method}`, {
    method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body),
  });
  return r.json();
}

const adminOf = (p: any) => !!p && (p.admin || p.name === MAIN_ADMIN);
// מצב LIVE: כבוי = טרום סבב (אילוצים מאושרים אוטומטית, בלי טלגרם). דולק = האחראי מאשר כל בקשה
async function isLive() {
  const { data } = await db.from("settings").select("data").eq("id", 1).maybeSingle();
  return !!data?.data?.live;
}

async function who(token: unknown) {
  if (!isUuid(token)) fail("צריך להתחבר", true);
  const { data } = await db.from("sessions").select("person_id, preview, people(*)").eq("token", token).maybeSingle();
  const p: any = data?.people;
  if (!p) fail("פג תוקף החיבור, יש להתחבר מחדש", true);
  return { ...p, _preview: !!data?.preview };
}
const needAdmin = (p: any) => { if (!adminOf(p)) fail("רק אחראי שיבוץ יכול לעשות את זה"); };

async function uniqueCode() {
  for (let i = 0; i < 20; i++) {
    const code = String(100000 + rnd(900000));
    const { data } = await db.from("people").select("id").eq("code", code).maybeSingle();
    if (!data) return code;
  }
  fail("לא הצלחתי ליצור קוד, נסו שוב");
}

async function notifyAdmins(c: any, p: any, impact: string, edited = false) {
  const { data: people } = await db.from("people").select("*").not("telegram_chat_id", "is", null);
  const admins = (people ?? []).filter(adminOf);
  const text =
    `📋 <b>${edited ? "בקשת אילוץ עודכנה" : "בקשת אילוץ חדשה"}</b>\n\n<b>${esc(p.name)}</b>\n` +
    `${short(c.from_date)}${c.to_date !== c.from_date ? " – " + short(c.to_date) : ""} · ${c.kind === "hard" ? "קשיח" : "דינמי"}\n` +
    (c.leave_at ? `🚪 לא זמין מ-${fmtAt(c.leave_at)}\n` : "") +
    (c.return_at ? `🔙 זמין שוב מ-${fmtAt(c.return_at)}\n` : "") +
    (c.note ? `"${esc(c.note)}"\n` : "") +
    (impact ? `\n<i>השפעה משוערת: ${esc(impact)}</i>` : "");
  const keyboard: any[][] = [[
    { text: "✅ אישור", callback_data: "a:" + c.id },
    { text: "❌ דחייה", callback_data: "r:" + c.id },
  ]];
  if (APP_URL) keyboard.push([{ text: "פתיחה במערכת", url: APP_URL + "#requests" }]);
  for (const a of admins) {
    await tg("sendMessage", { chat_id: a.telegram_chat_id, text, parse_mode: "HTML", reply_markup: { inline_keyboard: keyboard } });
  }
}

// אילוץ זהה שכבר קיים (אותו אדם, ימים, שעות וסוג, ולא נדחה). מונע כפילות מלחיצות חוזרות ומשליחה חוזרת אחרי תקלת תקשורת.
// מאחוריו יש גם אינדקס ייחודי במסד (constraints_no_dup), שתופס בקשות שמגיעות בדיוק יחד.
const DUP = "23505";
async function sameConstraint(f: any, exceptId?: string) {
  const { data } = await db.from("constraints").select("*").eq("person_id", f.person_id).eq("from_date", f.from_date).eq("to_date", f.to_date).eq("kind", f.kind).neq("status", "rejected").order("created_at");
  return (data ?? []).find((c: any) => c.id !== exceptId && (c.leave_at ?? "") === (f.leave_at ?? "") && (c.return_at ?? "") === (f.return_at ?? "")) ?? null;
}

// ---------- פעולות מהאתר ----------
async function handle(b: any) {
  const a = b.action;

  if (a === "login") {
    const name = String(b.name ?? "").trim(), code = String(b.code ?? "").trim();
    const { data: p } = await db.from("people").select("*").eq("name", name).maybeSingle();
    if (!p) fail("שם או קוד שגויים");
    if (p.locked_until && new Date(p.locked_until) > new Date()) fail("יותר מדי ניסיונות. נסו שוב בעוד רבע שעה.");
    if (p.code !== code) {
      const fails = (p.fails ?? 0) + 1;
      await db.from("people").update(fails >= 5
        ? { fails: 0, locked_until: new Date(Date.now() + 15 * 60000).toISOString() }
        : { fails }).eq("id", p.id);
      fail("שם או קוד שגויים");
    }
    await db.from("people").update({ fails: 0, locked_until: null }).eq("id", p.id);
    const token = crypto.randomUUID();
    // חיבור מתצוגה מקדימה לבדיקת קבלה: קריאה בלבד, נאכף כאן בשרת
    await db.from("sessions").insert({ token, person_id: p.id, preview: b.preview === true });
    return { token, pid: p.id };
  }

  const me = await who(b.token);
  const admin = adminOf(me);
  if (me._preview && !["logout", "state"].includes(a)) fail("תצוגה מקדימה: שינויים בנתונים החיים חסומים");

  switch (a) {
    case "logout":
      await db.from("sessions").delete().eq("token", b.token);
      return { ok: true };

    case "state": {
      const [{ data: people }, { data: cons }, { data: locks }, { data: set }] = await Promise.all([
        db.from("people").select("*").order("created_at"),
        db.from("constraints").select("*").order("created_at"),
        db.from("locks").select("*"),
        db.from("settings").select("data").eq("id", 1).maybeSingle(),
      ]);
      return {
        me: me.id, main: MAIN_ADMIN,
        settings: set?.data,
        people: (people ?? []).map((p: any) => ({
          id: p.id, name: p.name, roles: p.roles ?? [], admin: p.admin, fair: !!p.fair, tour: p.id === me.id ? !!p.tour_done : undefined, skin: p.id === me.id ? (p.skin ?? null) : undefined,
          code: admin ? p.code : undefined, tg: admin || p.id === me.id ? !!p.telegram_chat_id : undefined,
        })),
        // אילוצים מאושרים של כולם נחוצים לחישוב. ממתינים, נדחים והסברים: רק לאחראי או לבעל הבקשה
        constraints: (cons ?? []).filter((c: any) => admin || c.person_id === me.id || c.status === "approved").map((c: any) => ({
          id: c.id, pid: c.person_id, from: c.from_date, to: c.to_date, kind: c.kind, status: c.status,
          note: admin || c.person_id === me.id ? c.note : "", created: String(c.created_at).slice(0, 10),
          leave: c.leave_at ?? null, ret: c.return_at ?? null,
        })),
        locks: Object.fromEntries((locks ?? []).map((l: any) => [l.day + "|" + l.person_id, l.mode])),
      };
    }

    case "submit": {
      const pid = admin && isUuid(b.pid) ? b.pid : me.id;
      if (!isDate(b.from) || !isDate(b.to) || b.to < b.from) fail("תאריכים לא תקינים");
      const kind = b.kind === "dynamic" ? "dynamic" : "hard";
      const live = await isLive();
      const row = {
        person_id: pid, from_date: b.from, to_date: b.to, kind, note: String(b.note ?? "").slice(0, 200),
        status: live ? "pending" : "approved",
        leave_at: isAt(b.leave) ? b.leave : null, return_at: isAt(b.ret) ? b.ret : null,
      };
      const old = await sameConstraint(row);
      if (old) return { id: old.id, status: old.status, dup: true };
      const { data: c, error } = await db.from("constraints").insert(row).select().single();
      if (error?.code === DUP) { const x = await sameConstraint(row); if (x) return { id: x.id, status: x.status, dup: true }; }
      if (error) fail("שמירה נכשלה");
      // הודעה נשלחת רק על רשומה שנוצרה עכשיו
      if (live) {
        const { data: p } = await db.from("people").select("*").eq("id", pid).single();
        await notifyAdmins(c, p, String(b.impact ?? "").slice(0, 300));
      }
      return { id: c.id, status: c.status };
    }

    case "cancel": {
      // עובד: רק בקשה ממתינה של עצמו. אחראי: כל אילוץ, בכל סטטוס
      if (admin) await db.from("constraints").delete().eq("id", b.id);
      else if (await isLive()) await db.from("constraints").delete().eq("id", b.id).eq("status", "pending").eq("person_id", me.id);
      else await db.from("constraints").delete().eq("id", b.id).eq("person_id", me.id);
      return { ok: true };
    }

    case "edit": {
      if (!isDate(b.from) || !isDate(b.to) || b.to < b.from) fail("תאריכים לא תקינים");
      const { data: old } = await db.from("constraints").select("*").eq("id", b.id).maybeSingle();
      if (!old) fail("האילוץ לא נמצא");
      const live = await isLive();
      if (!admin && (old.person_id !== me.id || (live && old.status !== "pending"))) fail("אפשר לשנות רק בקשה ממתינה שלך. לשינוי אילוץ שאושר פנה לאחראי.");
      const upd = { from_date: b.from, to_date: b.to, kind: b.kind === "dynamic" ? "dynamic" : "hard", note: String(b.note ?? "").slice(0, 200),
        leave_at: isAt(b.leave) ? b.leave : null, return_at: isAt(b.ret) ? b.ret : null };
      const isNow = (r: any) => !!r && Object.entries(upd).every(([k, v]) => (r[k] ?? null) === v);
      if (isNow(old)) return { ok: true }; // שליחה חוזרת של אותה עריכה: אין מה לשנות ואין הודעה נוספת
      if (old.status !== "rejected" && await sameConstraint({ ...upd, person_id: old.person_id }, old.id)) fail("כבר קיים אילוץ זהה לעובד הזה");
      // מעדכנים רק אם השורה לא השתנתה מאז שנקראה, כך שמשתי עריכות זהות שמגיעות יחד רק אחת מתבצעת ושולחת הודעה
      let q = db.from("constraints").update(upd).eq("id", b.id).eq("from_date", old.from_date).eq("to_date", old.to_date).eq("kind", old.kind).eq("note", old.note).eq("status", old.status);
      q = old.leave_at === null ? q.is("leave_at", null) : q.eq("leave_at", old.leave_at);
      q = old.return_at === null ? q.is("return_at", null) : q.eq("return_at", old.return_at);
      const { data: c, error } = await q.select().maybeSingle();
      if (error) fail(error.code === DUP ? "כבר קיים אילוץ זהה לעובד הזה" : "שמירה נכשלה");
      if (!c) {
        const { data: cur } = await db.from("constraints").select("*").eq("id", b.id).maybeSingle();
        if (isNow(cur)) return { ok: true };
        fail("האילוץ השתנה בינתיים. רעננו ונסו שוב.");
      }
      if (!admin && live) {
        const { data: p } = await db.from("people").select("*").eq("id", c.person_id).single();
        await notifyAdmins(c, p, String(b.impact ?? "").slice(0, 300), true);
      }
      return { ok: true };
    }

    case "set_skin": {
      const skin = ["green", "blue", "red", "yellow"].includes(b.skin) ? b.skin : null;
      await db.from("people").update({ skin }).eq("id", me.id);
      return { ok: true };
    }

    case "tour_done":
      await db.from("people").update({ tour_done: true }).eq("id", me.id);
      return { ok: true };

    case "tg_off": {
      const id = isUuid(b.id) ? b.id : me.id;
      if (id !== me.id) needAdmin(me);
      const { data: p } = await db.from("people").select("*").eq("id", id).maybeSingle();
      if (p?.telegram_chat_id) {
        await tg("sendMessage", { chat_id: p.telegram_chat_id, text: "ההתראות ממערכת סידור המשמרות בוטלו. אפשר לחבר מחדש מתוך המערכת." });
        await db.from("people").update({ telegram_chat_id: null, tg_link: null }).eq("id", id);
      }
      return { ok: true };
    }

    case "decide": {
      needAdmin(me);
      if (!["approved", "rejected", "pending"].includes(b.status)) fail("סטטוס לא תקין");
      const { error } = await db.from("constraints").update({ status: b.status, decided_by: me.id }).eq("id", b.id);
      if (error) fail(error.code === DUP ? "כבר קיים אילוץ זהה פעיל לעובד הזה" : "שמירה נכשלה");
      return { ok: true };
    }

    case "add_person": {
      needAdmin(me);
      const name = String(b.name ?? "").trim().slice(0, 40);
      if (!name) fail("חסר שם");
      const code = await uniqueCode();
      const { data, error } = await db.from("people").insert({ name, code }).select().single();
      if (error) fail("כבר יש עובד בשם הזה");
      return { id: data.id, code };
    }

    case "update_person": {
      needAdmin(me);
      const roles = Array.isArray(b.roles) ? b.roles.map((r: unknown) => String(r).slice(0, 30)).slice(0, 20) : [];
      const { data: tp } = await db.from("people").select("name, telegram_chat_id").eq("id", b.id).maybeSingle();
      const upd: any = { roles, admin: !!b.admin, fair: !!b.fair };
      // מי שמפסיק להיות אחראי מנותק מהתראות הטלגרם
      if (!b.admin && tp && tp.name !== MAIN_ADMIN && tp.telegram_chat_id) {
        await tg("sendMessage", { chat_id: tp.telegram_chat_id, text: "הרשאת האחראי שלך הוסרה, ולכן ההתראות בטלגרם בוטלו." });
        upd.telegram_chat_id = null;
      }
      await db.from("people").update(upd).eq("id", b.id);
      return { ok: true };
    }

    case "delete_person": {
      needAdmin(me);
      const { data: p } = await db.from("people").select("name").eq("id", b.id).maybeSingle();
      if (!p || p.name === MAIN_ADMIN || b.id === me.id) fail("אי אפשר להסיר את העובד הזה");
      await db.from("people").delete().eq("id", b.id);
      return { ok: true };
    }

    case "reset_code": {
      needAdmin(me);
      const code = await uniqueCode();
      await db.from("people").update({ code, fails: 0, locked_until: null }).eq("id", b.id);
      await db.from("sessions").delete().eq("person_id", b.id);
      return { code };
    }

    case "set_locks": {
      needAdmin(me);
      if (!isDate(b.date) || typeof b.locks !== "object") fail("נתונים לא תקינים");
      for (const [pid, mode] of Object.entries(b.locks ?? {})) {
        if (!isUuid(pid)) continue;
        if (mode === "in" || mode === "out") await db.from("locks").upsert({ day: b.date, person_id: pid, mode });
        else await db.from("locks").delete().eq("day", b.date).eq("person_id", pid);
      }
      return { ok: true };
    }

    case "set_settings": {
      needAdmin(me);
      const s = b.settings;
      if (!s || typeof s !== "object" || !isDate(s.start) || !(s.days > 0 && s.days <= 366) || !(s.min > 0) || !(s.onDays > 0) || !Array.isArray(s.roles)) fail("הגדרות לא תקינות");
      const clean = { ...s, days: Math.floor(s.days), min: Math.floor(s.min), onDays: Math.floor(s.onDays), live: !!s.live };
      delete clean.autoPicked;
      if (JSON.stringify(clean).length > 30000) fail("ההגדרות גדולות מדי");
      await db.from("settings").upsert({ id: 1, data: clean });
      return { ok: true };
    }

    case "lock_range": {
      needAdmin(me);
      if (!isUuid(b.pid) || !isDate(b.from) || !isDate(b.to) || b.to < b.from) fail("נתונים לא תקינים");
      const days: string[] = [];
      for (let d = new Date(b.from + "T00:00:00Z"); days.length < 120; d.setUTCDate(d.getUTCDate() + 1)) {
        const s2 = d.toISOString().slice(0, 10); if (s2 > b.to) break; days.push(s2);
      }
      if (b.mode === "in" || b.mode === "out") await db.from("locks").upsert(days.map((day) => ({ day, person_id: b.pid, mode: b.mode })));
      else await db.from("locks").delete().eq("person_id", b.pid).gte("day", b.from).lte("day", b.to);
      return { ok: true };
    }

    case "tg_link": {
      needAdmin(me);
      if (!BOT) fail("הבוט עדיין לא מוגדר בשרת (חסר TELEGRAM_BOT_TOKEN)");
      const link = crypto.randomUUID().replace(/-/g, "").slice(0, 24);
      const target = isUuid(b.id) ? b.id : me.id;
      const { data: tp } = await db.from("people").select("*").eq("id", target).maybeSingle();
      if (!adminOf(tp)) fail("אפשר לחבר טלגרם רק לאחראי שיבוץ");
      await db.from("people").update({ tg_link: link }).eq("id", target);
      const info = await tg("getMe", {});
      return { url: `https://t.me/${info?.result?.username}?start=${link}` };
    }
  }
  fail("פעולה לא מוכרת");
}

// ---------- טלגרם ----------
async function telegram(u: any) {
  if (u.message?.text) {
    const chat = u.message.chat.id, text: string = u.message.text;
    if (text.startsWith("/start ")) {
      const link = text.slice(7).trim();
      const { data: p } = await db.from("people").select("*").eq("tg_link", link).maybeSingle();
      if (p) {
        await db.from("people").update({ telegram_chat_id: chat, tg_link: null }).eq("id", p.id);
        await tg("sendMessage", { chat_id: chat, text: `שלום ${p.name}, החיבור הצליח ✅\nמעכשיו כל בקשת אילוץ חדשה תגיע לכאן עם כפתורי אישור ודחייה.` });
        return;
      }
    }
    await tg("sendMessage", { chat_id: chat, text: "הבוט הזה שולח לאחראי השיבוץ בקשות אילוץ לאישור." + (APP_URL ? "\nלמערכת: " + APP_URL : "") });
    return;
  }
  const q = u.callback_query;
  if (!q?.data) return;
  const [kind, id] = String(q.data).split(":");
  const { data: p } = await db.from("people").select("*").eq("telegram_chat_id", q.from.id).maybeSingle();
  if (!adminOf(p)) return tg("answerCallbackQuery", { callback_query_id: q.id, text: "אין לך הרשאה לאשר", show_alert: true });
  const status = kind === "a" ? "approved" : "rejected";
  // לחיצה חוזרת, או בקשה שכבר טופלה באותו אופן: בלי עדכון ובלי הודעה נוספת
  const { data: c, error } = await db.from("constraints").update({ status, decided_by: p.id }).eq("id", id).neq("status", status).select().maybeSingle();
  if (!c) {
    const { data: cur } = await db.from("constraints").select("id").eq("id", id).maybeSingle();
    return tg("answerCallbackQuery", { callback_query_id: q.id, text: error ? "כבר קיים אילוץ זהה פעיל לעובד הזה" : cur ? "הבקשה כבר טופלה" : "הבקשה כבר לא קיימת", show_alert: true });
  }
  await tg("answerCallbackQuery", { callback_query_id: q.id, text: status === "approved" ? "אושר, הלוח מתעדכן" : "נדחה" });
  await tg("editMessageText", {
    chat_id: q.message.chat.id, message_id: q.message.message_id, parse_mode: "HTML",
    text: esc(q.message.text) + `\n\n${status === "approved" ? "✅ אושר" : "❌ נדחה"} על ידי ${esc(p.name)}`,
  });
  if (status === "approved") {
    const { data: who } = await db.from("people").select("name").eq("id", c.person_id).maybeSingle();
    const msg = `עדכון בסידור המשמרות: ${who?.name ?? ""} לא זמין ${short(c.from_date)}${c.to_date !== c.from_date ? "–" + short(c.to_date) : ""}. הסידור עודכן, כנסו לבדוק איפה אתם משובצים${APP_URL ? ":\n" + APP_URL : "."}`;
    await tg("sendMessage", { chat_id: q.message.chat.id, parse_mode: "HTML",
      text: "הודעה מוכנה לקבוצת הוואטסאפ (לחיצה ארוכה, העתקה):\n\n<code>" + esc(msg) + "</code>" + (APP_URL ? "\n\nלפירוט מלא של השינויים: " + APP_URL + "#requests" : "") });
  }
}

Deno.serve(async (req) => {
  if (req.method === "OPTIONS") return new Response("ok", { headers: cors });
  const url = new URL(req.url);

  // שמירה על הפרויקט ער (נקרא מ-GitHub Actions)
  if (url.searchParams.has("ping")) {
    await db.from("settings").select("id").limit(1);
    return json({ ok: true });
  }

  // עדכונים מטלגרם
  const tgHeader = req.headers.get("x-telegram-bot-api-secret-token");
  if (tgHeader !== null) {
    if (!TG_SECRET || tgHeader !== TG_SECRET) return new Response("forbidden", { status: 403 });
    try { await telegram(await req.json()); } catch (e) { console.error(e); }
    return new Response("ok");
  }

  if (req.method !== "POST") return json({ error: "POST only" }, 405);
  try {
    return json(await handle(await req.json()));
  } catch (e) {
    if (e instanceof AppError) return json({ error: e.message, relogin: e.relogin }, 400);
    console.error(e);
    return json({ error: "שגיאת שרת" }, 500);
  }
});
