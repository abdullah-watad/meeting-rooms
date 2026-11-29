// Sends Outlook-compatible calendar invites (and updates / cancellations) for a room booking.
// Triggered by the database whenever a booking is created or changed. Safe to call repeatedly:
// it only sends when the booking's details differ from what was last sent.
// Secrets (set in Supabase, never in code): BREVO_SMTP_USER, BREVO_SMTP_KEY, INVITE_SENDER_EMAIL.

const SB_URL = Deno.env.get("SUPABASE_URL")!;
const SB_KEY = Deno.env.get("SUPABASE_SERVICE_ROLE_KEY")!;
const SMTP_HOST = Deno.env.get("SMTP_HOST") ?? "smtp-relay.brevo.com";
const SMTP_PORT = Number(Deno.env.get("SMTP_PORT") ?? "465");
const TZ_OFFSET_MS = 3 * 3600e3; // Qatar, UTC+3, no daylight saving

type Booking = {
  id: string; room_id: string; starts_at: string; ends_at: string; title: string;
  attendees: string[]; owner_email: string; status: string; admin_note: string | null;
  changed_by: string | null; invite_seq: number; invite_hash: string | null;
};

async function rest(path: string, init: RequestInit = {}) {
  const r = await fetch(`${SB_URL}/rest/v1/${path}`, {
    ...init,
    headers: { apikey: SB_KEY, Authorization: `Bearer ${SB_KEY}`, "Content-Type": "application/json", ...(init.headers ?? {}) },
  });
  if (!r.ok) throw new Error(`db ${r.status}: ${await r.text()}`);
  return r.status === 204 ? null : r.json();
}

const okEmail = (e: string) => /^[^@\s<>"]+@[^@\s<>"]+\.[^@\s<>"]+$/.test(e);
const icsEsc = (s: string) => s.replace(/\\/g, "\\\\").replace(/;/g, "\\;").replace(/,/g, "\\,").replace(/\r?\n/g, "\\n");
const icsTime = (iso: string) => new Date(iso).toISOString().replace(/[-:]/g, "").replace(/\.\d{3}/, "");
function fold(line: string) {
  const bytes = new TextEncoder().encode(line);
  if (bytes.length <= 74) return line;
  const out: string[] = []; let cur = "";
  for (const ch of line) {
    if (new TextEncoder().encode(cur + ch).length > (out.length ? 73 : 74)) { out.push(cur); cur = ""; }
    cur += ch;
  }
  out.push(cur);
  return out.join("\r\n ");
}
function qatarLabel(iso: string) {
  const d = new Date(new Date(iso).getTime() + TZ_OFFSET_MS);
  const day = d.toLocaleDateString("en-GB", { weekday: "short", day: "numeric", month: "short", timeZone: "UTC" });
  let h = d.getUTCHours(); const m = String(d.getUTCMinutes()).padStart(2, "0"); const ap = h < 12 ? "AM" : "PM"; h = h % 12 || 12;
  return { day, time: `${h}:${m} ${ap}` };
}

export function buildIcs(b: Booking, room: string, sender: string, people: { email: string; role: string }[], seq: number) {
  const cancel = b.status !== "active";
  const lines = [
    "BEGIN:VCALENDAR", "PRODID:-//WATAD Group//Room Booking//EN", "VERSION:2.0", "CALSCALE:GREGORIAN",
    `METHOD:${cancel ? "CANCEL" : "REQUEST"}`,
    "BEGIN:VEVENT",
    `UID:${b.id}@watad-room-booking`,
    `SEQUENCE:${seq}`,
    `DTSTAMP:${icsTime(new Date().toISOString())}`,
    `DTSTART:${icsTime(b.starts_at)}`,
    `DTEND:${icsTime(b.ends_at)}`,
    `SUMMARY:${icsEsc(b.title)}`,
    `LOCATION:${icsEsc(room)}`,
    `DESCRIPTION:${icsEsc(`Room: ${room}\nBooked by: ${b.owner_email}${b.admin_note ? `\nNote from admin: ${b.admin_note}` : ""}`)}`,
    `ORGANIZER;CN=WATAD Room Booking:mailto:${sender}`,
    ...people.map((p) => `ATTENDEE;CN=${icsEsc(p.email)};ROLE=${p.role};PARTSTAT=NEEDS-ACTION;RSVP=${p.role === "REQ-PARTICIPANT" ? "TRUE" : "FALSE"}:mailto:${p.email}`),
    `STATUS:${cancel ? "CANCELLED" : "CONFIRMED"}`,
    "TRANSP:OPAQUE",
    "END:VEVENT", "END:VCALENDAR",
  ];
  return lines.map(fold).join("\r\n") + "\r\n";
}

const b64 = (s: string) => {
  const bytes = new TextEncoder().encode(s); let bin = "";
  for (const x of bytes) bin += String.fromCharCode(x);
  return btoa(bin);
};
const wrap76 = (s: string) => s.replace(/.{1,76}/g, "$&\r\n");
const encWord = (s: string) => `=?UTF-8?B?${b64(s)}?=`;

export function buildMime(from: string, to: string[], subject: string, text: string, html: string, ics: string, method: string) {
  const bnd = "b" + crypto.randomUUID().replace(/-/g, "");
  return [
    `From: ${encWord("WATAD Room Booking")} <${from}>`,
    `To: ${to.join(", ")}`,
    `Subject: ${encWord(subject)}`,
    `Date: ${new Date().toUTCString()}`,
    `Message-ID: <${crypto.randomUUID()}@watad-room-booking>`,
    "MIME-Version: 1.0",
    `Content-Type: multipart/alternative; boundary="${bnd}"`,
    "",
    `--${bnd}`, "Content-Type: text/plain; charset=UTF-8", "Content-Transfer-Encoding: base64", "", wrap76(b64(text)),
    `--${bnd}`, "Content-Type: text/html; charset=UTF-8", "Content-Transfer-Encoding: base64", "", wrap76(b64(html)),
    `--${bnd}`, `Content-Type: text/calendar; charset=UTF-8; method=${method}`, "Content-Transfer-Encoding: base64", "", wrap76(b64(ics)),
    `--${bnd}--`, "",
  ].join("\r\n");
}

export async function smtpSend(user: string, pass: string, from: string, rcpt: string[], data: string, host = SMTP_HOST, port = SMTP_PORT) {
  const conn = await Deno.connectTls({ hostname: host, port });
  const enc = new TextEncoder(), dec = new TextDecoder();
  let buf = "";
  async function reply(): Promise<string> {
    const chunk = new Uint8Array(4096);
    while (true) {
      const lines = buf.split("\r\n");
      for (let i = 0; i < lines.length - 1; i++) {
        if (/^\d{3} /.test(lines[i])) { const out = lines.slice(0, i + 1).join("\n"); buf = lines.slice(i + 1).join("\r\n"); return out; }
      }
      const n = await conn.read(chunk);
      if (n === null) throw new Error("SMTP connection closed");
      buf += dec.decode(chunk.subarray(0, n));
    }
  }
  async function cmd(line: string | null, expect: number) {
    if (line !== null) await conn.write(enc.encode(line + "\r\n"));
    const r = await reply();
    if (!r.split("\n").pop()!.startsWith(String(expect))) throw new Error(`SMTP: ${r}`);
    return r;
  }
  try {
    await cmd(null, 220);
    await cmd("EHLO watad-room-booking", 250);
    await cmd("AUTH LOGIN", 334);
    await cmd(btoa(user), 334);
    await cmd(btoa(pass), 235);
    await cmd(`MAIL FROM:<${from}>`, 250);
    for (const r of rcpt) await cmd(`RCPT TO:<${r}>`, 250);
    await cmd("DATA", 354);
    const body = data.replace(/\r?\n/g, "\r\n").split("\r\n").map((l) => (l.startsWith(".") ? "." + l : l)).join("\r\n");
    await cmd(body + "\r\n.", 250);
    await cmd("QUIT", 221).catch(() => {});
  } finally {
    try { conn.close(); } catch { /* closed */ }
  }
}

async function hashOf(b: Booking) {
  const key = JSON.stringify([b.status, b.room_id, b.starts_at, b.ends_at, b.title, [...b.attendees].sort()]);
  const d = new Uint8Array(await crypto.subtle.digest("SHA-256", new TextEncoder().encode(key)));
  return Array.from(d, (x) => x.toString(16).padStart(2, "0")).join("");
}

export async function handle(id: string) {
  const user = Deno.env.get("BREVO_SMTP_USER"), pass = Deno.env.get("BREVO_SMTP_KEY"), sender = Deno.env.get("INVITE_SENDER_EMAIL");
  if (!user || !pass || !sender) return { skipped: "email sending is not set up yet" };
  const rows = await rest(`bookings?id=eq.${encodeURIComponent(id)}&select=*`) as Booking[];
  const b = rows[0];
  if (!b) return { skipped: "no such booking" };
  const h = await hashOf(b);
  if (h === b.invite_hash) return { skipped: "already sent" };
  if (b.status !== "active" && !b.invite_hash) return { skipped: "never sent" };
  const [room] = await rest(`rooms?id=eq.${encodeURIComponent(b.room_id)}&select=name`) as { name: string }[];
  const [st] = await rest(`app_settings?id=eq.1&select=calendar_watchers`) as { calendar_watchers: string[] }[];
  const roomName = room?.name ?? b.room_id;
  const req = [...new Set([b.owner_email, ...b.attendees].map((e) => e.toLowerCase().trim()).filter(okEmail))];
  const opt = [...new Set((st?.calendar_watchers ?? []).map((e) => e.toLowerCase().trim()).filter(okEmail))].filter((e) => !req.includes(e));
  const people = [...req.map((email) => ({ email, role: "REQ-PARTICIPANT" })), ...opt.map((email) => ({ email, role: "OPT-PARTICIPANT" }))];
  const seq = (b.invite_seq ?? 0) + (b.invite_hash ? 1 : 0);
  const cancel = b.status !== "active";
  const s = qatarLabel(b.starts_at), e = qatarLabel(b.ends_at);
  const when = `${s.day}, ${s.time}–${e.time} (Qatar time)`;
  const verb = cancel ? "Cancelled" : b.invite_hash ? "Updated" : "Invitation";
  const subject = `${verb}: ${b.title} · ${roomName} · ${s.day} ${s.time}`;
  const note = b.admin_note && b.changed_by ? `Note from the admin team: ${b.admin_note}` : "";
  const text = `${verb}: ${b.title}\n${roomName}\n${when}\nBooked by ${b.owner_email}${note ? `\n${note}` : ""}\n\nBook a room: https://abdullah-watad.github.io/meeting-rooms/`;
  const esc = (x: string) => x.replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[c]!));
  const html = `<div style="font-family:Arial,sans-serif;color:#0E2E50"><p style="font-size:12px;letter-spacing:.1em;color:#167138;margin:0">WATAD ROOM BOOKING</p><h2 style="margin:6px 0">${esc(verb)}: ${esc(b.title)}</h2><p style="margin:0"><b>${esc(roomName)}</b><br>${esc(when)}<br>Booked by ${esc(b.owner_email)}</p>${note ? `<p>${esc(note)}</p>` : ""}<p style="font-size:13px;color:#44536A">Book a room: <a href="https://abdullah-watad.github.io/meeting-rooms/" style="color:#0978BD">WATAD room booking</a></p></div>`;
  const ics = buildIcs(b, roomName, sender, people, seq);
  const mime = buildMime(sender, people.map((p) => p.email), subject, text, html, ics, cancel ? "CANCEL" : "REQUEST");
  await smtpSend(user, pass, sender, people.map((p) => p.email), mime);
  await rest(`bookings?id=eq.${encodeURIComponent(b.id)}`, { method: "PATCH", headers: { Prefer: "return=minimal" }, body: JSON.stringify({ invite_hash: h, invite_seq: seq }) });
  return { sent: people.length, method: cancel ? "CANCEL" : "REQUEST", seq };
}

if (import.meta.main) {
  Deno.serve(async (req) => {
    try {
      const { id } = await req.json();
      if (typeof id !== "string" || !/^[0-9a-f-]{36}$/i.test(id)) return new Response(JSON.stringify({ error: "bad id" }), { status: 400 });
      const out = await handle(id);
      return new Response(JSON.stringify(out), { headers: { "Content-Type": "application/json" } });
    } catch (e) {
      console.error(e);
      return new Response(JSON.stringify({ error: String((e as Error)?.message ?? e) }), { status: 500, headers: { "Content-Type": "application/json" } });
    }
  });
}
