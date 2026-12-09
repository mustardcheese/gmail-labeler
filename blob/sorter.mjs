// Gmail sorter for Blob: watches the inbox every minute and sorts each new
// email once, as it arrives. No model runs here; it remembers what it has seen
// and hands only new, unsorted mail to the "Gmail sorter (on arrival)"
// automation (Haiku), which classifies it with prompts/categories.md.
//
// Memory (the sync's checkpoint):
//   historyId  where Gmail's change feed was last read, so nothing is read twice
//   sent       emails handed to the classifier, with how often (a sweep retries
//              any that are still unsorted after 20 minutes, at most 3 times)
//   done       emails sorted, and by whom (classifier or sender memory)
//   senders    what each sender's mail was sorted as. Once a sender's last 3
//              emails all landed in the same label (and you never moved one
//              out), its next ones are sorted here with no model call at all.
//              Jobs is never sorted this way, since one sender (Greenhouse,
//              Workday) sends interviews and rejections alike.
//
// Build: blob/build.sh (inlines categories.md and the webhook URL).
import { createSync } from "blob";

const CATEGORIES_MD = __CATEGORIES_MD__;
const WEBHOOK = __WEBHOOK_URL__;
const SEEN_LABEL = "Sorter/Seen"; // hidden: marks mail the classifier left in the inbox
const NO_SHORTCUT = new Set(["Jobs"]);
const SHORTCUT_AFTER = 3;
const SWEEP_EVERY_MS = 15 * 60 * 1000;
const RETRY_AFTER_MS = 20 * 60 * 1000;
const MAX_ATTEMPTS = 3;
const BATCH = 10; // a webhook delivery holds about 12 KB, so keep each hand-off small
const KEEP_MS = 10 * 24 * 3600 * 1000;
const MAX_SENDERS = 4000;

const body = (r) => (r && typeof r === "object" && "data" in r && !("messages" in r) && !("payload" in r) && !("labels" in r) && !("history" in r) && !("historyId" in r) ? r.data : r);
const header = (msg, name) => (msg.payload?.headers || []).find((h) => h.name.toLowerCase() === name)?.value || "";
const clean = (t, n) => (t || "").replace(/[\u034f\u200b-\u200f\u2060\ufeff\u00ad]/g, "").replace(/\s+/g, " ").trim().slice(0, n);
const senderKey = (from) => ((from.match(/<([^>]+)>/) || [, from])[1] || "").trim().toLowerCase();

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
  const list = (await gmail(blob, "get", "/labels")).labels || [];
  const ids = Object.fromEntries(list.map((l) => [l.name, l.id]));
  for (const name of [...want, SEEN_LABEL]) {
    if (ids[name]) continue;
    const hidden = name === SEEN_LABEL || name === "Sorter";
    if (name.includes("/") && !ids[name.split("/")[0]]) {
      const parent = name.split("/")[0];
      const p = await gmail(blob, "post", "/labels", { data: { name: parent, labelListVisibility: hidden ? "labelHide" : "labelShow", messageListVisibility: hidden ? "hide" : "show" } });
      ids[parent] = p.id;
    }
    const made = await gmail(blob, "post", "/labels", { data: { name, labelListVisibility: hidden ? "labelHide" : "labelShow", messageListVisibility: hidden ? "hide" : "show" } });
    ids[name] = made.id;
    blob.log(`created label ${name}`);
  }
  return ids;
}

export default createSync({
  description: "Every minute: new Gmail inbox mail -> sorted once (sender memory, else the Haiku classifier automation)",
  frequency: "every 1 minute",
  checkpointVersion: 1,
  models: { SortRun: {} },
  exec: async (blob) => {
    const now = Date.now();
    const cats = parseCategories(CATEGORIES_MD);
    const ids = await ensureLabels(blob, cats);
    const byId = {}; // label id -> {cat, sub}
    for (const c of cats) {
      byId[ids[c.name]] = { cat: c.name, sub: null };
      for (const s of c.subs) byId[ids[`${c.name}/${s.name}`]] = { cat: c.name, sub: s.name };
    }
    const parentIds = new Set(cats.map((c) => ids[c.name]));
    const seenId = ids[SEEN_LABEL];

    const cp = (await blob.getCheckpoint()) || {};
    const sent = cp.sent || {};
    const done = cp.done || {};
    const senders = cp.senders || {};
    let historyId = cp.historyId;
    let lastSweep = cp.lastSweep || 0;
    const candidates = new Set(cp.queue || []); // left over from the last run

    const learn = (id, labelIds) => {
      const rec = sent[id] || done[id];
      if (!rec || rec.by === "memory") return;
      const key = rec.s;
      if (!key) return;
      let cat = null, sub = null;
      for (const l of labelIds) {
        const m = byId[l];
        if (!m) continue;
        cat = m.cat;
        if (m.sub) sub = m.sub;
      }
      if (labelIds.includes(seenId)) cat = "other";
      if (!cat) return;
      const prev = senders[key];
      senders[key] = prev && prev.c === cat && prev.sub === sub
        ? { ...prev, n: prev.n + 1, t: now }
        : { c: cat, sub, n: 1, bad: prev?.bad || false, t: now };
      done[id] = { s: key, by: "classifier", t: now };
      delete sent[id];
    };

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
            for (const a of rec.labelsAdded || []) learn(a.message.id, a.labelIds || []);
            for (const r of rec.labelsRemoved || []) {
              // You moved a sorted email out of its label: stop trusting that sender.
              const d = done[r.message.id];
              if (d && (r.labelIds || []).some((l) => parentIds.has(l)) && senders[d.s]) senders[d.s].bad = true;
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

    // 2. Sweep: anything still unsorted in the inbox (first run, missed feed, or a classifier run that failed).
    if (now - lastSweep > SWEEP_EVERY_MS) {
      const q = "in:inbox newer_than:7d " + [...cats.map((c) => c.name), SEEN_LABEL].map((n) => `-label:${n.toLowerCase().replace(/[\/ ]/g, "-")}`).join(" ");
      const list = await gmail(blob, "get", "/messages", { params: { q, maxResults: 200 } });
      for (const m of list.messages || []) candidates.add(m.id);
      lastSweep = now;
    }

    // 3. Sort each candidate once.
    const batch = [];
    const queue = [];
    let byMemory = 0;
    for (const id of candidates) {
      if (done[id]) continue;
      const s = sent[id];
      if (s && (now - s.t < RETRY_AFTER_MS || s.n >= MAX_ATTEMPTS)) continue;
      if (batch.length >= BATCH) { queue.push(id); continue; }
      let msg;
      try {
        msg = await gmail(blob, "get", `/messages/${id}`, { params: { format: "metadata", metadataHeaders: ["From", "Subject", "Date"] } });
      } catch { continue; } // deleted since
      const l = msg.labelIds || [];
      if (!l.includes("INBOX") || l.includes(seenId) || l.some((x) => parentIds.has(x))) { delete sent[id]; continue; }
      const from = header(msg, "from");
      const key = senderKey(from);
      const mem = senders[key];
      const cat = mem && cats.find((c) => c.name === mem.c);
      if (cat && !mem.bad && mem.n >= SHORTCUT_AFTER && !NO_SHORTCUT.has(mem.c) && (!cat.subs.length || mem.sub)) {
        const add = [ids[cat.name], ...(mem.sub ? [ids[`${cat.name}/${mem.sub}`]] : [])];
        await gmail(blob, "post", `/messages/${id}/modify`, { data: { addLabelIds: add, removeLabelIds: cat.archive ? ["INBOX"] : [] } });
        done[id] = { s: key, by: "memory", t: now };
        delete sent[id];
        byMemory++;
        blob.log(`memory: ${key} -> ${cat.name}${mem.sub ? "/" + mem.sub : ""}`);
        continue;
      }
      batch.push({ messageId: id, from: clean(from, 100), subject: clean(header(msg, "subject"), 150), snippet: clean(msg.snippet, 160) });
      sent[id] = { s: key, t: now, n: (s?.n || 0) + 1 };
    }

    // 4. Hand the rest to the classifier automation, all in one go.
    if (batch.length) {
      const labels = cats.map((c) => ({
        category: c.name, id: ids[c.name], archive: c.archive,
        subcategories: c.subs.map((s) => ({ name: s.name, id: ids[`${c.name}/${s.name}`] })),
      }));
      const r = await fetch(WEBHOOK, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ source: "gmail-sorter", seenLabelId: seenId, labels, categories: CATEGORIES_MD.slice(CATEGORIES_MD.indexOf("\n## ") + 1), emails: batch }),
      });
      if (!r.ok) {
        for (const e of batch) { const s = sent[e.messageId]; if (s) s.n -= 1, s.t = 0; }
        throw new Error(`classifier webhook: HTTP ${r.status} ${(await r.text()).slice(0, 200)}`);
      }
    }

    // 5. Forget what's old; keep the sender memory bounded.
    for (const m of [sent, done]) for (const [k, v] of Object.entries(m)) if (now - v.t > KEEP_MS) delete m[k];
    const keys = Object.keys(senders);
    if (keys.length > MAX_SENDERS) keys.sort((a, b) => senders[a].t - senders[b].t).slice(0, keys.length - MAX_SENDERS).forEach((k) => delete senders[k]);

    blob.log(`new ${candidates.size}, to classifier ${batch.length}, queued ${queue.length}, by sender memory ${byMemory}, senders known ${Object.keys(senders).length}`);
    await blob.saveCheckpoint({ historyId, sent, done, senders, lastSweep, queue: queue.slice(0, 500) });
  },
});
