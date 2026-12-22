// Gmail sorter for Blob: watches the inbox every minute and sorts each new
// email once, as it arrives. No model runs here; it remembers what it has seen
// and hands only new, unsorted mail to the "Gmail sorter (on arrival)"
// automation, which classifies it with prompts/categories.md.
//
// It learns from you:
//   - Move a sorted email to the right label (or back to the inbox) in Gmail.
//     That's a correction: the sorter tidies the email's labels, remembers that
//     sender's mail goes there from now on, and shows the classifier your
//     recent corrections as examples so it doesn't repeat the mistake on
//     similar mail from other senders.
//   - Emails the classifier is unsure of get their best-guess label plus
//     "Review". Clearing "Review" confirms the guess; moving the email
//     corrects it.
//
// Memory (the sync's checkpoint, rebuilt from Gmail if it's ever lost):
//   historyId  where Gmail's change feed was last read
//   sent       emails handed to the classifier (a sweep retries stragglers)
//   done       emails sorted: by whom, and as what
//   senders    what each sender's mail is sorted as. After 3 consistent emails,
//              or one correction of yours, that sender's next emails are
//              sorted here with no model call. Jobs is never sorted this way
//              (one sender sends interviews and rejections alike); its
//              corrections go to the classifier as hints instead.
//   fixes      your recent corrections, sent to the classifier as examples.
//              Corrected emails also carry the hidden Sorter/Corrected label,
//              so these survive a reset.
//
// Build: blob/build.sh (inlines categories.md and the webhook URL).
import { createSync } from "blob";

const CATEGORIES_MD = __CATEGORIES_MD__;
const WEBHOOK = __WEBHOOK_URL__;
// Who classifies (blob/build.sh sets these):
//   "blob"        the "Gmail sorter (on arrival)" automation. Its model decides who pays:
//                 an anthropic: model runs on Blob credits, a claude: model on your Claude plan.
//   "openrouter"  this function calls OpenRouter itself, with your key (secret OPENROUTER_API_KEY),
//                 one small request per email; no session at all.
// With an OpenRouter key set up, "blob" also falls back to OpenRouter for any email the
// automation hasn't sorted within 20 minutes (credits ran out, a run failed).
const BACKEND = __BACKEND__;
const OPENROUTER_MODEL = __OPENROUTER_MODEL__; // null: no OpenRouter key set up
// Alert automations, each named as the text Elliot gets and texting him when fired (no model
// needed, so they work with Blob credits out): {fallback: url, stuck: url}.
const ALERT_WEBHOOKS = __ALERT_WEBHOOKS__;
const ALERT_EVERY_MS = 24 * 3600 * 1000; // at most one text a day per kind of problem
const SEEN_LABEL = "Sorter/Seen"; // hidden: mail that belongs in the inbox
const CORRECTED_LABEL = "Sorter/Corrected"; // hidden: emails you corrected
const REVIEW_LABEL = "Review"; // visible: the classifier wasn't sure
const OTHER = "Inbox";
const NO_SHORTCUT = new Set(["Jobs"]);
const SHORTCUT_AFTER = 3;
const SWEEP_EVERY_MS = 15 * 60 * 1000;
const RETRY_AFTER_MS = 20 * 60 * 1000;
const MAX_ATTEMPTS = 3;
const BATCH = 8; // a webhook delivery holds about 12 KB, so keep each hand-off small
const FIXES_SENT = 15;
const FIXES_KEPT = 60;
const KEEP_MS = 14 * 24 * 3600 * 1000;
const MAX_SENDERS = 4000;

const body = (r) => (r && typeof r === "object" && "data" in r && !("messages" in r) && !("payload" in r) && !("labels" in r) && !("history" in r) && !("historyId" in r) ? r.data : r);
const header = (msg, name) => (msg.payload?.headers || []).find((h) => h.name.toLowerCase() === name)?.value || "";
const clean = (t, n) => (t || "").replace(/[\u034f\u200b-\u200f\u2060\ufeff\u00ad]/g, "").replace(/\s+/g, " ").trim().slice(0, n);
const senderKey = (from) => ((from.match(/<([^>]+)>/) || [, from])[1] || "").trim().toLowerCase();
const FORWARDER = "eday34@gatech.edu";
// Georgia Tech mail reaches Gmail as "FW: ..." from his GT address (a Power Automate flow in his
// GT Outlook forwards each email). Sort it as from its original sender, with the original subject.
const origin = (msg) => {
  const from = header(msg, "from"), subject = header(msg, "subject"), snippet = msg.snippet || "";
  if (senderKey(from) !== FORWARDER || !/^\s*(fw|fwd):/i.test(subject)) return { from, subject, snippet };
  const sn = clean(snippet, 1000);
  const m = sn.match(/From:\s*(.+?)\s+Sent:/);
  const subj = subject.replace(/^\s*(fw|fwd):\s*/i, "");
  const rest = sn.replace(/^.*?Subject:\s*/, "").replace(subj, "").replace(/You don't often get email from \S+\s*(Learn why this is important)?/, "").trim();
  return { from: m ? m[1] : from, subject: subj, snippet: rest || sn };
};
const searchName = (n) => n.toLowerCase().replace(/[\/ ]/g, "-");
const fixLine = (f) => `${f.from} | ${f.subject} -> ${f.now}${f.was ? ` (was ${f.was})` : ""}`;
const show = (c, sub) => (c === OTHER ? "Inbox (personal)" : sub ? `${c}/${sub}` : c);

function parseCategories(md) {
  const cats = [];
  let cat = null, sub = null;
  for (const raw of md.split("\n")) {
    const line = raw.trimEnd();
    if (line.startsWith("## ")) { cat = { name: line.slice(3).trim(), archive: false, desc: [], subs: [] }; sub = null; cats.push(cat); }
    else if (line.startsWith("### ")) { if (!cat) continue; sub = { name: line.slice(4).trim(), desc: [] }; cat.subs.push(sub); }
    else if (line.startsWith("#")) continue;
    else if (cat) {
      const m = line.trim().match(/^archive:\s*(yes|no|true|false)$/i);
      if (m && !sub) { cat.archive = /yes|true/i.test(m[1]); continue; }
      (sub || cat).desc.push(line);
    }
  }
  for (const c of cats) { c.desc = c.desc.join("\n").trim(); for (const s of c.subs) s.desc = s.desc.join("\n").trim(); }
  return cats;
}

async function gmail(blob, method, endpoint, extra = {}) {
  return body(await blob[method]({ endpoint: `/gmail/v1/users/me${endpoint}`, retries: 2, ...extra }));
}

async function ensureLabels(blob, cats) {
  const want = [];
  for (const c of cats) { want.push(c.name); for (const s of c.subs) want.push(`${c.name}/${s.name}`); }
  const hiddenNames = new Set(["Sorter", SEEN_LABEL, CORRECTED_LABEL]);
  const list = (await gmail(blob, "get", "/labels")).labels || [];
  const ids = Object.fromEntries(list.map((l) => [l.name, l.id]));
  const make = async (name) => {
    const hidden = hiddenNames.has(name);
    const made = await gmail(blob, "post", "/labels", { data: { name, labelListVisibility: hidden ? "labelHide" : "labelShow", messageListVisibility: hidden ? "hide" : "show" } });
    ids[name] = made.id;
    blob.log(`created label ${name}`);
  };
  for (const name of [...want, SEEN_LABEL, CORRECTED_LABEL, REVIEW_LABEL]) {
    if (ids[name]) continue;
    const parent = name.includes("/") ? name.split("/")[0] : null;
    if (parent && !ids[parent]) await make(parent);
    await make(name);
  }
  return ids;
}

function systemPrompt(fixes) {
  const md = CATEGORIES_MD.slice(CATEGORIES_MD.indexOf("\n## ") + 1);
  return [
    "You sort emails for Elliot's personal Gmail inbox. Pick exactly one category from the categories below (## is a category, ### a subcategory of the one above it; the text under each heading defines it).",
    "When the category has subcategories, pick exactly one (Jobs: Unsure when unclear; Notifications: Updates unless it's social). Otherwise subcategory is null.",
    `Use category "${OTHER}" for mail that fits none: personal email from a real person (a professor or classmate writing personally), which stays in the inbox.`,
    "confidence is \"low\" when two categories fit about equally, when it might be personal mail from a real person, or when it's job-related and could matter (an interview, an assessment, an offer) but you can't tell which; otherwise \"high\".",
    "Elliot's own corrections outrank the category text: sort an email like a corrected one (same sender, same service, or the same kind of mail) the way he did. senderBefore says how this sender's mail was sorted before; \"(Elliot's correction)\" is his decision.",
    "", md,
    ...(fixes.length ? ["", "Elliot's corrections (from | subject -> right label (was wrong label)), newest last:", ...fixes] : []),
  ].join("\n");
}

async function classifyOpenRouter(blob, cats, fixes, e) {
  const names = [...cats.map((c) => c.name), OTHER];
  const subs = [...new Set(cats.flatMap((c) => c.subs.map((s) => s.name)))];
  const r = await fetch("https://openrouter.ai/api/v1/chat/completions", {
    method: "POST",
    headers: { Authorization: `Bearer ${await blob.secret("OPENROUTER_API_KEY")}`, "Content-Type": "application/json" },
    body: JSON.stringify({
      model: OPENROUTER_MODEL,
      messages: [
        { role: "system", content: systemPrompt(fixes) },
        { role: "user", content: `From: ${e.from}\nSubject: ${e.subject}\nSnippet: ${e.snippet}${e.senderBefore ? `\nsenderBefore: ${e.senderBefore}` : ""}` },
      ],
      response_format: { type: "json_schema", json_schema: { name: "sort", strict: true, schema: {
        type: "object", additionalProperties: false, required: ["category", "subcategory", "confidence"],
        properties: { category: { type: "string", enum: names }, subcategory: { anyOf: [{ type: "string", enum: subs }, { type: "null" }] }, confidence: { type: "string", enum: ["high", "low"] } },
      } } },
      temperature: 0,
    }),
  });
  if (!r.ok) throw new Error(`OpenRouter: HTTP ${r.status} ${(await r.text()).slice(0, 200)}`);
  const text = (await r.json()).choices?.[0]?.message?.content || "";
  const out = JSON.parse(text.slice(text.indexOf("{"), text.lastIndexOf("}") + 1));
  const cat = cats.find((c) => c.name === out.category);
  if (!cat) return { c: OTHER, sub: null, low: out.confidence === "low" };
  const sub = cat.subs.find((s) => s.name === out.subcategory)?.name || (cat.subs.length ? (cat.subs.find((s) => /unsure|updates/i.test(s.name)) || cat.subs[0]).name : null);
  return { c: cat.name, sub, low: out.confidence === "low" };
}

export default createSync({
  description: "Every minute: new Gmail inbox mail -> sorted once (sender memory, else the classifier automation); learns from your corrections",
  frequency: "every 1 minute",
  checkpointVersion: 1,
  models: { SortRun: {} },
  exec: async (blob) => {
    const now = Date.now();
    const cats = parseCategories(CATEGORIES_MD);
    const catByName = Object.fromEntries(cats.map((c) => [c.name, c]));
    const ids = await ensureLabels(blob, cats);
    const byId = {}; // label id -> {cat, sub}
    for (const c of cats) {
      byId[ids[c.name]] = { cat: c.name, sub: null };
      for (const s of c.subs) byId[ids[`${c.name}/${s.name}`]] = { cat: c.name, sub: s.name };
    }
    const ourIds = new Set(Object.keys(byId));
    const seenId = ids[SEEN_LABEL], correctedId = ids[CORRECTED_LABEL], reviewId = ids[REVIEW_LABEL];
    const labelsFor = (c, sub) => (c === OTHER ? [seenId] : [ids[c], ...(sub ? [ids[`${c}/${sub}`]] : [])]);
    const readLabels = (labelIds) => {
      let cat = null, sub = null;
      for (const l of labelIds) { const m = byId[l]; if (m) { cat = m.cat; if (m.sub) sub = m.sub; } }
      if (!cat && labelIds.includes(seenId)) cat = OTHER;
      return { cat, sub };
    };

    const cp = (await blob.getCheckpoint()) || {};
    const sent = cp.sent || {};
    const done = cp.done || {};
    const senders = cp.senders || {};
    const fixes = cp.fixes || [];
    let historyId = cp.historyId;
    let lastSweep = cp.lastSweep || 0;
    const candidates = new Set(cp.queue || []);
    const corrections = new Map(); // id -> {cat, sub}

    const count = (key, c, sub) => {
      if (!key || !c) return;
      const prev = senders[key];
      if (prev?.fixed && (prev.c !== c || prev.sub !== sub)) return; // your correction wins
      senders[key] = prev && prev.c === c && prev.sub === sub ? { ...prev, n: prev.n + 1, t: now } : { c, sub, n: 1, t: now };
    };

    // 0. Fresh memory (first run, or a reset): rebuild your corrections from Gmail.
    if (!historyId) {
      const list = await gmail(blob, "get", "/messages", { params: { q: `label:${searchName(CORRECTED_LABEL)}`, maxResults: FIXES_KEPT } });
      for (const m of (list.messages || []).reverse()) {
        const msg = await gmail(blob, "get", `/messages/${m.id}`, { params: { format: "metadata", metadataHeaders: ["From", "Subject"] } });
        const { cat, sub } = readLabels(msg.labelIds || []);
        if (!cat) continue;
        const o = origin(msg), from = o.from;
        senders[senderKey(from)] = { c: cat, sub, n: SHORTCUT_AFTER, fixed: true, t: now };
        fixes.push({ from: clean(from, 60), subject: clean(o.subject, 80), now: show(cat, sub) });
      }
      if (fixes.length) blob.log(`rebuilt ${fixes.length} corrections from Gmail`);
    }

    // 1. Gmail's change feed since last time.
    if (historyId) {
      let pageToken;
      try {
        do {
          const h = await gmail(blob, "get", "/history", { params: { startHistoryId: historyId, historyTypes: ["messageAdded", "labelAdded", "labelRemoved"], maxResults: 500, ...(pageToken ? { pageToken } : {}) } });
          for (const rec of h.history || []) {
            for (const a of rec.messagesAdded || []) {
              const l = a.message.labelIds || [];
              if (l.includes("INBOX") && !l.includes("SENT") && !l.includes("DRAFT") && !l.includes("SPAM")) candidates.add(a.message.id);
            }
            for (const a of rec.labelsAdded || []) {
              const id = a.message.id, added = a.labelIds || [];
              const { cat, sub } = readLabels(added);
              if (sent[id]) {
                // The classifier's answer.
                if (!cat) continue;
                const review = added.includes(reviewId);
                done[id] = { s: sent[id].s, c: cat, sub, t: now, by: "model", rv: review };
                if (!review) count(sent[id].s, cat, sub);
                delete sent[id];
                continue;
              }
              const d = done[id];
              if (!d) continue;
              if (added.includes("INBOX") && d.c !== OTHER) corrections.set(id, { cat: OTHER, sub: null });
              else if (cat && cat !== OTHER && (cat !== d.c || (sub && sub !== d.sub))) corrections.set(id, { cat, sub });
            }
            for (const r of rec.labelsRemoved || []) {
              const d = done[r.message.id];
              if (d && d.rv && (r.labelIds || []).includes(reviewId)) { d.rv = false; count(d.s, d.c, d.sub); } // you confirmed the guess
            }
          }
          pageToken = h.nextPageToken;
          if (h.historyId) historyId = h.historyId;
        } while (pageToken);
      } catch (e) {
        blob.log(`history feed reset (${String(e).slice(0, 120)})`);
        historyId = null;
        lastSweep = 0;
      }
    }
    if (!historyId) historyId = (await gmail(blob, "get", "/profile")).historyId;

    // 2. Learn from your corrections, and tidy those emails' labels.
    for (const [id, to] of corrections) {
      const d = done[id];
      let msg;
      try { msg = await gmail(blob, "get", `/messages/${id}`, { params: { format: "metadata", metadataHeaders: ["From", "Subject"] } }); } catch { continue; }
      let { cat, sub } = to;
      if (cat !== OTHER && catByName[cat].subs.length && !sub) {
        // You moved it to a parent label alone: keep the sub-label it already had there, if any.
        sub = readLabels(msg.labelIds || []).cat === cat ? readLabels(msg.labelIds || []).sub : null;
      }
      const o = origin(msg), from = o.from;
      const key = senderKey(from);
      const keep = new Set(labelsFor(cat, sub));
      const remove = [...(msg.labelIds || [])].filter((l) => (ourIds.has(l) || l === seenId || l === reviewId) && !keep.has(l));
      const archive = cat !== OTHER && catByName[cat].archive;
      if (archive) remove.push("INBOX");
      await gmail(blob, "post", `/messages/${id}/modify`, { data: { addLabelIds: [...keep, correctedId], removeLabelIds: remove } });
      fixes.push({ from: clean(from, 60), subject: clean(o.subject, 80), was: show(d.c, d.sub), now: show(cat, sub), t: now });
      senders[key] = { c: cat, sub, n: SHORTCUT_AFTER, fixed: true, t: now };
      done[id] = { ...d, c: cat, sub, by: "you", rv: false, t: now };
      blob.log(`correction: ${key} ${show(d.c, d.sub)} -> ${show(cat, sub)}`);
    }
    fixes.splice(0, Math.max(0, fixes.length - FIXES_KEPT));

    // 3. Sweep: anything still unsorted in the inbox (missed feed, or a classifier run that failed).
    if (now - lastSweep > SWEEP_EVERY_MS) {
      const q = "in:inbox newer_than:7d " + [...cats.map((c) => c.name), SEEN_LABEL].map((n) => `-label:${searchName(n)}`).join(" ");
      const list = await gmail(blob, "get", "/messages", { params: { q, maxResults: 200 } });
      for (const m of list.messages || []) candidates.add(m.id);
      lastSweep = now;
    }

    // 4. Sort each candidate once: by sender memory where it's sure, else by the classifier.
    const batch = [];
    const queue = [];
    let byMemory = 0, byOpenRouter = 0, fellBack = 0, stuck = 0;
    for (const id of candidates) {
      if (done[id]) continue;
      const s = sent[id];
      if (s && (now - s.t < RETRY_AFTER_MS || s.n >= MAX_ATTEMPTS)) continue;
      if (batch.length >= BATCH || byOpenRouter >= 25) { queue.push(id); continue; }
      let msg;
      try {
        msg = await gmail(blob, "get", `/messages/${id}`, { params: { format: "metadata", metadataHeaders: ["From", "Subject"] } });
      } catch { continue; } // deleted since
      const l = msg.labelIds || [];
      if (!l.includes("INBOX") || l.includes(seenId) || l.some((x) => ourIds.has(x))) { delete sent[id]; continue; }
      const o = origin(msg), from = o.from;
      const key = senderKey(from);
      const mem = senders[key];
      const cat = mem && (mem.c === OTHER ? { name: OTHER, subs: [], archive: false } : catByName[mem.c]);
      const sure = cat && (!mem.bad || mem.fixed) && mem.n >= SHORTCUT_AFTER && !NO_SHORTCUT.has(mem.c) && (!cat.subs.length || mem.sub) && (mem.c !== OTHER || mem.fixed);
      if (sure) {
        await gmail(blob, "post", `/messages/${id}/modify`, { data: { addLabelIds: labelsFor(mem.c, mem.sub), removeLabelIds: cat.archive ? ["INBOX"] : [] } });
        done[id] = { s: key, c: mem.c, sub: mem.sub, by: "memory", t: now };
        delete sent[id];
        byMemory++;
        blob.log(`memory: ${key} -> ${show(mem.c, mem.sub)}`);
        continue;
      }
      const e = { messageId: id, from: clean(from, 90), subject: clean(o.subject, 140), snippet: clean(o.snippet, 150) };
      if (mem) e.senderBefore = `${show(mem.c, mem.sub)}${mem.fixed ? " (Elliot's correction)" : ` x${mem.n}`}`;
      if (OPENROUTER_MODEL && (BACKEND === "openrouter" || s)) {
        // OpenRouter sorts it: always in openrouter mode, or as the fallback for an email
        // the Blob classifier didn't sort on its first try.
        try {
          const g = await classifyOpenRouter(blob, cats, fixes.slice(-FIXES_SENT).map(fixLine), e);
          const cat = catByName[g.c];
          await gmail(blob, "post", `/messages/${id}/modify`, { data: { addLabelIds: [...labelsFor(g.c, g.sub), ...(g.low ? [reviewId] : [])], removeLabelIds: cat?.archive ? ["INBOX"] : [] } });
          done[id] = { s: key, c: g.c, sub: g.sub, by: "openrouter", rv: g.low, t: now };
          if (BACKEND === "blob") fellBack++;
          if (!g.low) count(key, g.c, g.sub);
          delete sent[id];
          byOpenRouter++;
          continue;
        } catch (err) {
          blob.log(`openrouter failed: ${String(err).slice(0, 200)}`);
          stuck++;
          if (BACKEND === "openrouter") { sent[id] = { s: key, t: now, n: (s?.n || 0) + 1 }; continue; }
        }
      }
      batch.push(e);
      sent[id] = { s: key, t: now, n: (s?.n || 0) + 1 };
    }

    // 5. Hand the rest to the classifier automation, all in one go.
    if (batch.length) {
      const labels = cats.map((c) => ({
        category: c.name, id: ids[c.name], archive: c.archive,
        subcategories: c.subs.map((s) => ({ name: s.name, id: ids[`${c.name}/${s.name}`] })),
      }));
      const recent = fixes.slice(-FIXES_SENT).map(fixLine);
      const r = await fetch(WEBHOOK, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          source: "gmail-sorter", seenLabelId: seenId, reviewLabelId: reviewId, labels,
          categories: CATEGORIES_MD.slice(CATEGORIES_MD.indexOf("\n## ") + 1),
          corrections: recent, emails: batch,
        }),
      });
      if (!r.ok) {
        for (const e of batch) { const s = sent[e.messageId]; if (s) s.n -= 1, s.t = 0; }
        throw new Error(`classifier webhook: HTTP ${r.status} ${(await r.text()).slice(0, 200)}`);
      }
    }

    // 6. Text Elliot when sorting is falling back or failing (at most once a day for each).
    const alerts = { ...(cp.alerts || {}) };
    const alert = async (kind, message) => {
      if (!ALERT_WEBHOOKS?.[kind] || now - (alerts[kind] || 0) < ALERT_EVERY_MS) return;
      const r = await fetch(ALERT_WEBHOOKS[kind], { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ message }) });
      if (r.ok) alerts[kind] = now;
      blob.log(`alert ${kind}: ${r.status}`);
    };
    if (fellBack) await alert("fallback", `Gmail sorter: Blob's classifier didn't sort ${fellBack} email(s) within 20 min (Blob credits may be out), so OpenRouter on your key is sorting them now. Ask Blob to switch the sorter to OpenRouter or your Claude plan.`);
    if (stuck) await alert("stuck", `Gmail sorter: ${stuck} email(s) couldn't be sorted, by Blob's classifier or by OpenRouter (check the OpenRouter key's credit). They wait in your inbox and get retried.`);
    if (!OPENROUTER_MODEL && BACKEND === "blob" && Object.values(sent).some((v) => v.n >= MAX_ATTEMPTS && now - v.t > RETRY_AFTER_MS))
      await alert("stuck", "Gmail sorter: Blob's classifier stopped sorting new emails (Blob credits may be out). They wait in your inbox.");

    // 7. Forget what's old; keep the sender memory bounded (your corrections are kept longest).
    for (const m of [sent, done]) for (const [k, v] of Object.entries(m)) if (now - v.t > KEEP_MS) delete m[k];
    const keys = Object.keys(senders);
    if (keys.length > MAX_SENDERS) keys.sort((a, b) => (senders[a].fixed - senders[b].fixed) || senders[a].t - senders[b].t).slice(0, keys.length - MAX_SENDERS).forEach((k) => delete senders[k]);

    blob.log(`new ${candidates.size}, to classifier ${batch.length}, queued ${queue.length}, by sender memory ${byMemory}, by openrouter ${byOpenRouter}, corrections ${corrections.size}, senders known ${Object.keys(senders).length}`);
    await blob.saveCheckpoint({ historyId, sent, done, senders, fixes, alerts, lastSweep, queue: queue.slice(0, 500) });
  },
});
