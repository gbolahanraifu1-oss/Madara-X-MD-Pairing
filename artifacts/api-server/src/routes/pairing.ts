import { Router } from "express";
import crypto from "node:crypto";
import { eq, desc } from "drizzle-orm";
import { db, pairingSessionsTable, consoleLogsTable } from "../lib/db.js";
import { getUserFromRequest } from "./auth.js";

const router = Router();

function generateSessionId(): string {
  return crypto.randomBytes(16).toString("hex");
}

async function addConsoleLog(
  userId: number,
  sessionId: string | null,
  level: string,
  message: string,
) {
  await db.insert(consoleLogsTable).values({ userId, sessionId, level, message });
}

const BOT_URL = (process.env.BOT_URL || "").trim().replace(/\/+$/, "");

function normalizeBotUrl(raw: string): string | null {
  let u = String(raw || "").trim().replace(/\/+$/, "");
  if (!u) return null;
  u = u.replace(/^\{+/, "").replace(/\}+\( /, "").replace(/^"+|"+ \)/g, "").trim();
  if (!/^https?:\/\//i.test(u)) {
    u = "http://" + u;
  }
  try {
    const parsed = new URL(u);
    if (!parsed.hostname) return null;
    return parsed.origin;
  } catch {
    return null;
  }
}

async function botRequest(path: string, init: any = {}): Promise<any> {
  const base = normalizeBotUrl(BOT_URL);
  if (!base) {
    throw new Error(
      "BOT_URL is not configured or invalid. Set e.g. https://madaraweb.hidenplay.net",
    );
  }

  const target = base + path;
  const response: any = await fetch(target, {
    ...init,
    headers: {
      accept: "application/json",
      ...(init.body ? { "content-type": "application/json" } : {}),
      ...(init.headers || {}),
    },
    signal: init.signal || AbortSignal.timeout(75_000),
  });

  const raw = await response.text();
  let body: any = {};
  try {
    body = raw ? JSON.parse(raw) : {};
  } catch {
    body = { error: raw || "Bot API returned an invalid response" };
  }

  if (!response.ok) {
    throw new Error(body.error || "Bot API returned HTTP " + response.status);
  }
  return body;
}

async function syncBotStatus(session: typeof pairingSessionsTable.$inferSelect) {
  const botStatus = await botRequest(
    "/status?phone=" + encodeURIComponent(session.phoneNumber),
  );
  const connected = Boolean(botStatus.connected);

  const now = new Date();
  const statusChanged = connected !== session.connected;

  await db
    .update(pairingSessionsTable)
    .set({
      connected,
      connectedAt: connected ? (session.connectedAt ?? now) : null,
      lastSeen: connected ? now : session.lastSeen,
      updatedAt: now,
    })
    .where(eq(pairingSessionsTable.sessionId, session.sessionId));

  if (statusChanged) {
    await addConsoleLog(
      session.userId,
      session.sessionId,
      connected ? "success" : "warn",
      connected
        ? "[ᴍᴀᴅᴀʀᴀ x-ᴍᴅ] Bot connected successfully to " + session.phoneNumber + "!"
        : "[ᴍᴀᴅᴀʀᴀ x-ᴍᴅ] Bot disconnected from " + session.phoneNumber,
    );
  }

  const [updatedSession] = await db
    .select()
    .from(pairingSessionsTable)
    .where(eq(pairingSessionsTable.sessionId, session.sessionId))
    .limit(1);

  return updatedSession ?? session;
}

// GET /pairing/server-status — VPS process only (pairApi /health)
router.get("/pairing/server-status", async (_req: any, res: any): Promise<void> => {
  const base = normalizeBotUrl(BOT_URL);
  if (!base) {
    res.status(200).json({
      online: false,
      reachable: false,
      error:
        "BOT_URL missing or invalid. Set e.g. https://madaraweb.hidenplay.net",
    });
    return;
  }

  const paths = ["/health", "/ping", "/"];
  let lastError = "Unable to reach VPS bot";

  for (let i = 0; i < paths.length; i++) {
    const path = paths[i];
    const target = base + path;
    try {
      const response: any = await fetch(target, {
        headers: { accept: "application/json" },
        signal: AbortSignal.timeout(8_000),
      });
      if (response.status > 0) {
        let body: any = {};
        try {
          const raw = await response.text();
          body = raw ? JSON.parse(raw) : {};
        } catch {}
        res.status(200).json({
          online: true,
          reachable: true,
          statusCode: response.status,
          endpoint: path,
          uptime: body.uptime ?? null,
        });
        return;
      }
    } catch (e) {
      lastError = e instanceof Error ? e.message : String(e);
    }
  }

  res.status(200).json({
    online: false,
    reachable: false,
    error: lastError,
    tried: base,
  });
});

// POST /pairing/request
router.post("/pairing/request", async (req: any, res: any): Promise<void> => {
  const user = await getUserFromRequest(req);
  if (!user) {
    res.status(401).json({ error: "Not authenticated" });
    return;
  }

  const { phoneNumber, method, pairingMode = "custom", theme } = req.body;
  const mode = String(pairingMode || "custom").toLowerCase();
  const phone = String(phoneNumber || "").replace(/[^0-9]/g, "");

  const VALID_THEMES = ["madara", "naruto", "akatsuki", "sharingan", "itachi"];
  const selectedTheme = theme ? String(theme).toLowerCase().trim() : "";
  if (selectedTheme && !VALID_THEMES.includes(selectedTheme)) {
    res.status(400).json({
      error: "Invalid theme. Choose one of: " + VALID_THEMES.join(", "),
    });
    return;
  }

  if (!phone || !method) {
    res.status(400).json({ error: "Phone number and method are required" });
    return;
  }

  if (phone.length < 7 || phone.length > 15) {
    res.status(400).json({
      error: "Use an international phone number with country code",
    });
    return;
  }

  if (method !== "code") {
    res.status(400).json({
      error: "This VPS bot currently supports pairing codes only",
    });
    return;
  }

  if (mode !== "custom") {
    res.status(400).json({ error: "This VPS bot supports custom pairing only" });
    return;
  }

  let botPair: any;
  try {
    botPair = await botRequest(
      "/pair?phone=" + encodeURIComponent(phone) + "&mode=" + encodeURIComponent(mode) +
        (selectedTheme ? "&theme=" + encodeURIComponent(selectedTheme) : ""),
    );
  } catch (error) {
    const message =
      error instanceof Error
        ? error.message
        : "The VPS bot could not create a pairing code";
    res.status(502).json({ error: message });
    return;
  }

  const pairingCode = String(botPair.code || "").toUpperCase();
  if (!pairingCode) {
    res.status(502).json({ error: "The VPS bot returned no pairing code" });
    return;
  }

  await db
    .update(pairingSessionsTable)
    .set({ connected: false })
    .where(eq(pairingSessionsTable.userId, user.id));

  const sessionId = generateSessionId();
  const expiresAt = new Date(Date.now() + 5 * 60 * 1000);

  await db.insert(pairingSessionsTable).values({
    userId: user.id,
    sessionId,
    phoneNumber: phone,
    method: "code",
    pairingCode,
    qrData: null,
    connected: false,
    expiresAt,
  });

  await addConsoleLog(
    user.id,
    sessionId,
    "info",
    "[ᴍᴀᴅᴀʀᴀ x-ᴍᴅ] " + mode + " pairing code requested from VPS for " + phone,
  );
  if (selectedTheme) {
    await addConsoleLog(
      user.id,
      sessionId,
      "info",
      "[ᴍᴀᴅᴀʀᴀ x-ᴍᴅ] Theme preselected: " + selectedTheme,
    );
  }
  await addConsoleLog(
    user.id,
    sessionId,
    "info",
    "[PAIRING] Code received: " + pairingCode,
  );

  req.log.info({ userId: user.id, sessionId, phone }, "VPS pairing session created");

  res.json({
    sessionId,
    pairingCode,
    qrData: null,
    expiresAt: expiresAt.toISOString(),
  });
});

// GET /pairing/status — WhatsApp session only
router.get("/pairing/status", async (req: any, res: any): Promise<void> => {
  const user = await getUserFromRequest(req);
  if (!user) {
    res.status(401).json({ error: "Not authenticated" });
    return;
  }

  let [session] = await db
    .select()
    .from(pairingSessionsTable)
    .where(eq(pairingSessionsTable.userId, user.id))
    .orderBy(desc(pairingSessionsTable.createdAt))
    .limit(1);

  if (!session) {
    res.json({
      connected: false,
      phoneNumber: null,
      sessionId: null,
      connectedAt: null,
      uptimeSeconds: null,
      lastSeen: null,
    });
    return;
  }

  try {
    session = await syncBotStatus(session);
  } catch (error) {
    const message =
      error instanceof Error ? error.message : "Unable to reach the VPS bot";
    res.status(502).json({ error: message });
    return;
  }

  if (!session.connected) {
    res.json({
      connected: false,
      phoneNumber: session.phoneNumber,
      sessionId: session.sessionId,
      connectedAt: null,
      uptimeSeconds: null,
      lastSeen: session.lastSeen?.toISOString() ?? null,
    });
    return;
  }

  await db
    .update(pairingSessionsTable)
    .set({ lastSeen: new Date() })
    .where(eq(pairingSessionsTable.sessionId, session.sessionId));

  const uptimeSeconds = session.connectedAt
    ? Math.floor((Date.now() - session.connectedAt.getTime()) / 1000)
    : null;

  res.json({
    connected: true,
    phoneNumber: session.phoneNumber,
    sessionId: session.sessionId,
    connectedAt: session.connectedAt?.toISOString() ?? null,
    uptimeSeconds,
    lastSeen: new Date().toISOString(),
  });
});

// POST /pairing/disconnect
router.post("/pairing/disconnect", async (req: any, res: any): Promise<void> => {
  const user = await getUserFromRequest(req);
  if (!user) {
    res.status(401).json({ error: "Not authenticated" });
    return;
  }

  const [session] = await db
    .select()
    .from(pairingSessionsTable)
    .where(eq(pairingSessionsTable.userId, user.id))
    .orderBy(desc(pairingSessionsTable.createdAt))
    .limit(1);

  if (session) {
    try {
      await botRequest("/session/clear", {
        method: "POST",
        body: JSON.stringify({ phone: session.phoneNumber }),
      });
    } catch (error) {
      const message =
        error instanceof Error ? error.message : "Unable to reach the VPS bot";
      res.status(502).json({ error: message });
      return;
    }

    await db
      .update(pairingSessionsTable)
      .set({ connected: false, connectedAt: null })
      .where(eq(pairingSessionsTable.sessionId, session.sessionId));

    await addConsoleLog(
      user.id,
      session.sessionId,
      "warn",
      "[ᴍᴀᴅᴀʀᴀ x-ᴍᴅ] Bot disconnected from " + session.phoneNumber,
    );
    await addConsoleLog(
      user.id,
      session.sessionId,
      "info",
      "[SYSTEM] Session terminated.",
    );
  }

  req.log.info({ userId: user.id }, "Bot disconnected");
  res.json({ message: "Bot disconnected successfully" });
});

// GET /pairing/stats
router.get("/pairing/stats", async (_req: any, res: any): Promise<void> => {
  const allSessions = await db.select().from(pairingSessionsTable);
  const activeSessions = allSessions.filter((s) => s.connected);
  const uniqueUsers = new Set(allSessions.map((s) => s.userId));

  const avgUptime =
    activeSessions.length > 0
      ? Math.floor(
          activeSessions.reduce((acc, s) => {
            if (!s.connectedAt) return acc;
            return acc + (Date.now() - s.connectedAt.getTime()) / 1000;
          }, 0) / activeSessions.length,
        )
      : 0;

  res.json({
    totalSessions: allSessions.length,
    activeSessions: activeSessions.length,
    totalUsers: uniqueUsers.size,
    averageUptimeSeconds: avgUptime,
  });
});

export default router;