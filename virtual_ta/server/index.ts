// Virtual TA — one Express 5 process, one identity. Serves the unified
// chat client, routes every /api/chat message through the hybrid intent
// router to a skill, and buffers the live class transcript on /api/listen.
// Binds localhost only; the only outbound calls are the LLM API and (for
// PR review) GitHub.

import express from "express";
import compression from "compression";
import path from "node:path";
import { llmInfo } from "./llm.ts";
import { formatOf, listReadings, readingFile, saveUpload } from "./materials.ts";
import { loadAgenda } from "./agenda.ts";
import { startRepoSync } from "./repo.ts";
import { OUTPUT_DIR } from "./paths.ts";
import { appendClassTranscriptLine, initStorage, logTurn } from "./logger.ts";
import {
  appendClassTranscript,
  appendTranscript,
  classTranscriptText,
  ensureSession,
  pushHistory,
  type Session,
  type SkillName,
} from "./session.ts";
import { CLARIFY_REPLY, CLASSROOM_ENABLED, SINGLE_SKILL, route } from "./router.ts";
import { coach } from "./skills/coach.ts";
import { classroom } from "./skills/classroom.ts";
import { author } from "./skills/author.ts";
import { review } from "./skills/review.ts";
import { announce } from "./skills/announce.ts";
import type { SkillResult } from "./skills/types.ts";

const ROOT = path.join(import.meta.dirname, "..");
const PORT = Number(process.env.PORT || 3000);

const skills: Record<SkillName, (s: Session, m: string) => Promise<SkillResult>> = {
  coach,
  classroom,
  author,
  review,
  announce,
};

const app = express();
app.use(express.json({ limit: "2mb" }));
app.use(compression());
app.use(express.static(path.join(ROOT, "client")));
app.use("/output", express.static(OUTPUT_DIR));

app.get("/api/health", (_req, res) => {
  res.json({ ok: true, ...llmInfo() });
});

app.get("/api/materials", async (_req, res) => {
  const readings = await listReadings();
  res.json({
    readings: readings.map((r) => ({ id: r.id, title: r.title, link: r.link, format: formatOf(r) })),
  });
});

// The bytes of one reading. This port binds to 127.0.0.1, so no browser
// reaches it — the virtual space proxies this route and does the rendering,
// because the space is the only process a student can talk to. `:id` is
// looked up in the manifest rather than joined onto a path, so nothing here
// widens the file-system surface that listReadings() already exposes.
const MIME: Record<string, string> = {
  md: "text/markdown; charset=utf-8",
  markdown: "text/markdown; charset=utf-8",
  html: "text/html; charset=utf-8",
  htm: "text/html; charset=utf-8",
  txt: "text/plain; charset=utf-8",
  pdf: "application/pdf",
};

app.get("/api/materials/:id/file", async (req, res) => {
  const found = await readingFile(String(req.params.id));
  if (!found) {
    res.status(404).json({ error: "no such reading" });
    return;
  }
  res.setHeader("content-type", MIME[found.format] ?? "application/octet-stream");
  res.send(found.bytes);
});

// Upload a reading. Metadata rides in the query string and the body is the
// raw file, so no multipart parser and no base64 round-trip. Authorisation is
// the virtual space's job — this port binds to 127.0.0.1 and the space checks
// that the uploader is the instructor before forwarding.
// Same 30 MB as the space in front of it. See MAX_UPLOAD_BYTES.
app.post("/api/materials", express.raw({ type: "*/*", limit: "30mb" }), async (req, res) => {
  const q = req.query as Record<string, string | undefined>;
  const result = await saveUpload({
    id: String(q.id ?? ""),
    title: String(q.title ?? ""),
    filename: String(q.filename ?? ""),
    link: q.link ? String(q.link) : undefined,
    agenda: q.agenda === "1",
    pinned: q.pinned === "1",
    bytes: Buffer.isBuffer(req.body) ? req.body : Buffer.alloc(0),
  });
  res.status(result.ok ? 200 : 400).json(result);
});

// The schedule, parsed. Same proxy path as the readings: the space serves it
// to the browser, and the TA reads it straight from the corpus for its own
// prompt (see coach.ts) rather than being told it over the wire.
app.get("/api/agenda", async (_req, res) => {
  const agenda = await loadAgenda();
  if (!agenda) {
    res.json({ rows: [], problems: [] });
    return;
  }
  res.json(agenda);
});

app.post("/api/listen", async (req, res) => {
  const { sessionId, text, active, scope } = req.body ?? {};
  // scope:"class" — the lecturer's mic, forwarded by the virtual space:
  // goes to the class-wide transcript, not any per-student session.
  if (scope === "class") {
    if (typeof text === "string" && text.trim()) {
      appendClassTranscript(text);
      await appendClassTranscriptLine(text.trim());
    }
    res.json({ ok: true, scope: "class", transcriptChars: classTranscriptText().length });
    return;
  }
  if (typeof sessionId !== "string" || !sessionId) {
    res.status(400).json({ error: "sessionId required" });
    return;
  }
  const session = await ensureSession(sessionId);
  if (typeof active === "boolean") session.listening = active;
  if (typeof text === "string" && text.trim()) appendTranscript(session, text);
  res.json({ ok: true, listening: session.listening, transcriptChars: session.transcript.join(" ").length });
});

app.post("/api/chat", async (req, res) => {
  const { sessionId, message, readingId, skill: forcedSkill, who, bulletin } = req.body ?? {};
  if (typeof sessionId !== "string" || typeof message !== "string" || !message.trim()) {
    res.status(400).json({ error: "sessionId and message required" });
    return;
  }
  // The virtual space knows who is speaking; the TA's own web UI does not.
  const email = typeof who?.email === "string" ? who.email : null;
  const name = typeof who?.name === "string" ? who.name : null;
  const session = await ensureSession(sessionId);
  if (typeof readingId === "string" && readingId) session.readingId = readingId;
  // Assigned unconditionally, so a caller that does not send one (the TA's
  // own web client) clears the last caller's rather than inheriting it.
  session.bulletin = typeof bulletin === "string" && bulletin.trim() ? bulletin.trim() : null;

  pushHistory(session, "user", message);
  await logTurn({ sessionId, email, name, role: "user", skill: session.mode, readingId: session.readingId, content: message });

  // A caller may still name a skill over the wire, but not while the TA is
  // pinned to one: honouring it would reopen by HTTP exactly the modes the
  // app just retired. A disabled skill must be unreachable over the wire too.
  const forcedOk =
    !SINGLE_SKILL &&
    typeof forcedSkill === "string" &&
    forcedSkill in skills &&
    (CLASSROOM_ENABLED || forcedSkill !== "classroom");
  const routed = forcedOk ? (forcedSkill as SkillName) : await route(session, message);
  let result: SkillResult;
  let skill: string;
  if (routed === "clarify") {
    skill = "clarify";
    result = { reply: CLARIFY_REPLY };
  } else {
    session.mode = routed;
    skill = routed;
    result = await skills[routed](session, message);
  }

  pushHistory(session, "assistant", result.reply);
  await logTurn({ sessionId, email, name, role: "assistant", skill, readingId: session.readingId, content: result.reply });

  res.json({ reply: result.reply, skill, artifacts: result.artifacts ?? [], data: result.data ?? null });
});

// Express 5 propagates async errors here natively
app.use((err: Error, _req: express.Request, res: express.Response, _next: express.NextFunction) => {
  console.error(`[virtual-ta] ${err.message}`);
  res.status(500).json({ error: err.message });
});

await initStorage();
app.listen(PORT, "127.0.0.1", () => {
  const { provider, model } = llmInfo();
  console.log(`Virtual TA up — http://localhost:${PORT} (LLM: ${provider}/${model})`);
  // Deliberately after listen() and deliberately unawaited: the class server
  // must boot whether or not GitHub answers. See repo.ts.
  startRepoSync();
});
