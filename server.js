import { createServer } from "node:http";
import { WebSocketServer } from "ws";
import { randomUUID, randomInt } from "node:crypto";

const PORT = process.env.PORT || 10000;
const MIN_PLAYERS = 4;
const MAX_PLAYERS = 15;
const MAX_ROLE_COUNT = 15;
const ROLE_NAMES = { villager: "村人", werewolf: "人狼", seer: "占い師" };
const DIVINE_MODES = ["faction", "role", "bw"];

const httpServer = createServer((req, res) => {
  res.writeHead(200, { "Content-Type": "text/plain; charset=utf-8" });
  res.end("werewolf server\n");
});

const wss = new WebSocketServer({ server: httpServer });
const rooms = new Map();

const send = (ws, obj) => { if (ws && ws.readyState === ws.OPEN) ws.send(JSON.stringify(obj)); };
const sendTo = (p, obj) => send(p.ws, obj);
const alivePlayers = (room) => [...room.players.values()].filter(p => p.alive);
const aliveWolves = (room) => alivePlayers(room).filter(p => p.role === "werewolf");

function makeCode() {
  while (true) {
    const code = String(randomInt(100000, 999999));
    if (!rooms.has(code)) return code;
  }
}

function cleanName(name) {
  return String(name ?? "").trim().slice(0, 20);
}

function system(room, text) {
  for (const p of room.players.values()) sendTo(p, { type: "system", text });
}

function factionOf(role) {
  if (role === "werewolf") return "人狼陣営";
  if (role === "villager" || role === "seer") return "村人陣営";
  return "第三陣営";
}

function divineResultText(room, role) {
  const mode = room.settings.seerResultMode;
  if (mode === "role") return ROLE_NAMES[role] ?? role;
  if (mode === "faction") return factionOf(role);
  return role === "werewolf" ? "黒" : "白";
}

function reassignHostIfNeeded(room, leavingId) {
  if (room.hostId !== leavingId) return;
  const candidates = [...room.players.values()].filter(p => p.id !== leavingId && p.ws);
  if (candidates.length > 0) {
    room.hostId = candidates[randomInt(0, candidates.length)].id;
    system(room, `${room.players.get(room.hostId).name} がホストになりました`);
  } else {
    room.hostId = null;
  }
}

function playerView(room, p) {
  return {
    type: "state",
    code: room.code,
    phase: room.phase,
    day: room.day,
    hostId: room.hostId,
    you: p.id,
    role: p.role,
    settings: JSON.parse(JSON.stringify(room.settings)),
    teammates: p.role === "werewolf"
      ? [...room.players.values()].filter(q => q.role === "werewolf").map(q => q.id)
      : null,
    divineHistory: p.role === "seer" ? (room.divineResults.get(p.id) ?? []) : null,
    votes: (room.phase === "day" && !room.settings.anonVote)
      ? Object.fromEntries(room.votes)
      : null,
    players: [...room.players.values()].map(q => ({
      id: q.id,
      name: q.name,
      alive: q.alive,
      role: (q.revealed || q.id === p.id) ? q.role : null,
      disconnected: !q.ws,
    })),
    votesCast: alivePlayers(room).filter(q => room.votes.has(q.id)).length,
    votesNeeded: alivePlayers(room).length,
    yourVote: room.votes.get(p.id) ?? null,
    yourAttack: room.attacks.get(p.id) ?? null,
    yourDivine: room.divines.get(p.id) ?? null,
    wolvesActed: aliveWolves(room).filter(q => room.attacks.has(q.id)).length,
    wolvesNeeded: aliveWolves(room).length,
    winner: room.winner,
  };
}

function broadcastState(room) {
  for (const p of room.players.values()) sendTo(p, playerView(room, p));
}

function joinRoom(room, ws, name) {
  const p = { ws, id: ws.id, name, alive: true, role: null, revealed: false };
  room.players.set(ws.id, p);
  ws.roomCode = room.code;
  send(ws, { type: "joined", code: room.code, you: ws.id });
  system(room, `${name} が参加しました`);
  broadcastState(room);
}

function startGame(room) {
  const players = [...room.players.values()];
  const n = players.length;

  const wSet = room.settings.roles.werewolf;
  const sSet = room.settings.roles.seer;

  const wolfAppears = wSet.count > 0 && randomInt(0, 100) < wSet.chance;
  const seerAppears = sSet.count > 0 && randomInt(0, 100) < sSet.chance;

  let wolfCount = wolfAppears ? Math.min(wSet.count, n - 1) : 0;
  let seerCount = seerAppears ? Math.min(sSet.count, Math.max(0, n - wolfCount)) : 0;

  if (wSet.count > 0 && !wolfAppears) system(room, "確率ロール失敗: 人狼は今回出現しません");
  if (sSet.count > 0 && !seerAppears) system(room, "確率ロール失敗: 占い師は今回出現しません");
  if (wolfAppears && wSet.count > n - 1) system(room, `人狼数が人数超過のため ${wolfCount} に調整しました`);
  if (seerAppears && sSet.count > n - wolfCount) system(room, `占い師数が枠超過のため ${seerCount} に調整しました`);

  const roles = [];
  for (let i = 0; i < wolfCount; i++) roles.push("werewolf");
  for (let i = 0; i < seerCount; i++) roles.push("seer");
  while (roles.length < n) roles.push("villager");
  for (let i = roles.length - 1; i > 0; i--) {
    const j = randomInt(0, i + 1);
    [roles[i], roles[j]] = [roles[j], roles[i]];
  }
  players.forEach((p, i) => { p.role = roles[i]; p.alive = true; p.revealed = false; });

  room.votes = new Map();
  room.attacks = new Map();
  room.divines = new Map();
  room.divineResults = new Map();
  room.day = 1;
  room.phase = "night";

  system(room, `ゲーム開始！ 構成: 人狼${wolfCount} / 占い師${seerCount} / 村人${n - wolfCount - seerCount}`);
  if (endIfWin(room)) return;

  let msg = `第${room.day}夜。`;
  if (room.settings.firstNightAttack) {
    msg += "人狼は襲撃先を";
    if (seerCount > 0) msg += "、占い師は占い先を";
    msg += "選んでください。";
  } else {
    msg += "初日噛みなしの設定です。";
    if (seerCount > 0) msg += "占い師は占い先を選んでください。";
    else msg += "今夜は誰も行動しません。";
  }
  system(room, msg);
  broadcastState(room);
  resolveNightIfReady(room);
}

function checkWin(room) {
  const alive = alivePlayers(room);
  const wolves = alive.filter(p => p.role === "werewolf").length;
  const others = alive.length - wolves;
  if (wolves === 0) return "village";
  if (wolves >= others) return "werewolf";
  return null;
}

function endIfWin(room) {
  const w = checkWin(room);
  if (!w) return false;
  room.phase = "end";
  room.winner = w;
  for (const p of room.players.values()) p.revealed = true;
  system(room, w === "village" ? "🎉 村陣営の勝利！" : "🐺 人狼陣営の勝利！");
  broadcastState(room);
  return true;
}

function resolveNightIfReady(room) {
  if (room.phase !== "night") return;

  const firstNightNoAttack = room.day === 1 && !room.settings.firstNightAttack;
  const wolves = aliveWolves(room);
  const wolvesReady = firstNightNoAttack || wolves.every(w => room.attacks.has(w.id));
  if (!wolvesReady) return;

  const seers = alivePlayers(room).filter(p => p.role === "seer");
  if (seers.some(s => !room.divines.has(s.id))) return;

  let targetId = null;
  if (!firstNightNoAttack && wolves.length) {
    const counts = new Map();
    for (const w of wolves) {
      const t = room.attacks.get(w.id);
      counts.set(t, (counts.get(t) ?? 0) + 1);
    }
    let best = null, bestCount = 0, tie = false;
    for (const [t, c] of counts) {
      if (c > bestCount) { best = t; bestCount = c; tie = false; }
      else if (c === bestCount) tie = true;
    }
    if (!tie) targetId = best;
  }

  for (const s of seers) {
    if (!room.divines.has(s.id)) continue;
    const t = room.players.get(room.divines.get(s.id));
    const isWolf = t.role === "werewolf";
    const result = divineResultText(room, t.role);
    if (!room.divineResults.has(s.id)) room.divineResults.set(s.id, []);
    room.divineResults.get(s.id).push({ targetId: t.id, name: t.name, isWolf, result });
    sendTo(s, { type: "divine", name: t.name, isWolf, result });
  }

  room.phase = "day";
  room.votes = new Map();
  if (targetId) {
    const t = room.players.get(targetId);
    t.alive = false;
    t.revealed = room.settings.revealVictim;
    system(room, t.revealed
      ? `朝になりました。${t.name} が襲撃されました。役職は ${ROLE_NAMES[t.role]} でした。`
      : `朝になりました。${t.name} が襲撃されました。`);
  } else {
    system(room, "朝になりました。昨夜は平和な夜でした。");
  }
  if (endIfWin(room)) return;
  system(room, `第${room.day}日。話し合って投票してください（全員投票で自動開票）。`);
  broadcastState(room);
}

function resolveVoteIfReady(room) {
  if (room.phase !== "day") return;
  const alive = alivePlayers(room);
  if (!alive.every(q => room.votes.has(q.id))) return;

  const counts = new Map();
  for (const q of alive) {
    const t = room.votes.get(q.id);
    if (t !== "abstain") counts.set(t, (counts.get(t) ?? 0) + 1);
  }
  let best = null, bestCount = 0, tie = false;
  for (const [t, c] of counts) {
    if (c > bestCount) { best = t; bestCount = c; tie = false; }
    else if (c === bestCount) tie = true;
  }

  if (best && !tie) {
    const t = room.players.get(best);
    t.alive = false;
    t.revealed = room.settings.revealExecuted;
    system(room, t.revealed
      ? `${t.name} が処刑されました。役職は ${ROLE_NAMES[t.role]} でした。`
      : `${t.name} が処刑されました。`);
  } else {
    system(room, "同票のため、誰も処刑されませんでした。");
  }
  if (endIfWin(room)) return;

  room.day += 1;
  room.phase = "night";
  room.votes = new Map();
  room.attacks = new Map();
  room.divines = new Map();

  const seerCount = alivePlayers(room).filter(p => p.role === "seer").length;
  let msg = `第${room.day}夜。`;
  msg += "人狼は襲撃先を";
  if (seerCount > 0) msg += "、占い師は占い先を";
  msg += "選んでください。";

  system(room, msg);
  broadcastState(room);
  resolveNightIfReady(room);
}

function vote(room, p, targetId) {
  if (room.phase !== "day" || !p.alive) return;
  if (targetId === "abstain") {
    room.votes.set(p.id, "abstain");
  } else {
    const t = room.players.get(targetId);
    if (!t || !t.alive || t.id === p.id) return;
    room.votes.set(p.id, targetId);
  }
  broadcastState(room);
  resolveVoteIfReady(room);
}

function nightAction(room, p, kind, targetId) {
  if (room.phase !== "night" || !p.alive) return;
  if (kind === "attack" && p.role !== "werewolf") return;
  if (kind === "attack" && room.day === 1 && !room.settings.firstNightAttack) {
    return sendTo(p, { type: "error", message: "初日噛みなしの設定です" });
  }
  if (kind === "divine" && p.role !== "seer") return;
  const target = room.players.get(targetId);
  if (!target || !target.alive || target.id === p.id) return;
  if (kind === "divine") {
    const hist = room.divineResults.get(p.id) ?? [];
    if (hist.some(h => h.targetId === targetId)) {
      return sendTo(p, { type: "error", message: "その人は既に占い済みです" });
    }
    room.divines.set(p.id, targetId);
  } else {
    room.attacks.set(p.id, targetId);
  }
  broadcastState(room);
  resolveNightIfReady(room);
}

function processLeave(ws, kind) {
  const room = rooms.get(ws.roomCode);
  if (!room) return;
  const p = room.players.get(ws.id);
  if (!p) return;

  if (room.phase === "lobby" || room.phase === "end") {
    room.players.delete(ws.id);
    reassignHostIfNeeded(room, ws.id);
    if (room.players.size === 0) {
      rooms.delete(room.code);
    } else {
      system(room, `${p.name} が部屋を退出しました`);
      broadcastState(room);
    }
  } else {
    p.ws = null;
    reassignHostIfNeeded(room, ws.id);
    if (p.alive) {
      p.alive = false;
      p.revealed = false;
      room.votes.delete(p.id);
      room.attacks.delete(p.id);
      room.divines.delete(p.id);
      system(room, kind === "leave"
        ? `${p.name} が退出しました。死亡扱いとします。`
        : `${p.name} が切断しました。死亡扱いとします。`);
      if (!endIfWin(room)) {
        if (room.phase === "day") resolveVoteIfReady(room);
        else resolveNightIfReady(room);
      }
    }
    const connected = [...room.players.values()].some(q => q.ws);
    if (!connected) {
      rooms.delete(room.code);
      ws.roomCode = undefined;
      return;
    }
    broadcastState(room);
  }
  ws.roomCode = undefined;
}

wss.on("connection", (ws) => {
  ws.id = randomUUID();

  ws.on("message", (raw) => {
    let msg;
    try { msg = JSON.parse(raw); } catch { return send(ws, { type: "error", message: "JSONが不正" }); }

    const room = rooms.get(ws.roomCode);
    const me = room ? room.players.get(ws.id) : null;

    if (msg.type === "create") {
      if (room) return send(ws, { type: "error", message: "既に部屋に入っています" });
      const name = cleanName(msg.name);
      if (!name) return send(ws, { type: "error", message: "名前を入力してください" });
      const code = makeCode();
      const r = {
        code, hostId: ws.id, phase: "lobby", day: 0, winner: null,
        settings: {
          firstNightAttack: true,
          anonVote: true,
          revealExecuted: false,
          revealVictim: false,
          seerResultMode: "bw",
          roles: {
            werewolf: { count: 1, chance: 100 },
            seer: { count: 1, chance: 100 },
          },
        },
        players: new Map(), votes: new Map(), attacks: new Map(),
        divines: new Map(), divineResults: new Map(),
      };
      rooms.set(code, r);
      joinRoom(r, ws, name);
      return;
    }

    if (msg.type === "join") {
      if (room) return send(ws, { type: "error", message: "既に部屋に入っています" });
      const name = cleanName(msg.name);
      if (!name) return send(ws, { type: "error", message: "名前を入力してください" });
      const r = rooms.get(String(msg.code ?? "").trim().toUpperCase());
      if (!r) return send(ws, { type: "error", message: "部屋が見つかりません" });
      if (r.phase !== "lobby") return send(ws, { type: "error", message: "既にゲーム開始済みです" });
      if (r.players.size >= MAX_PLAYERS) return send(ws, { type: "error", message: "満員です" });
      joinRoom(r, ws, name);
      return;
    }

    if (msg.type === "leave") {
      if (!room) return;
      processLeave(ws, "leave");
      send(ws, { type: "left" });
      return;
    }

    if (!me) return;

    if (msg.type === "transferHost") {
      if (room.hostId !== ws.id) {
        return send(ws, { type: "error", message: "ホストのみが譲渡できます" });
      }
      const target = room.players.get(String(msg.targetId ?? ""));
      if (!target || target.id === ws.id) return;
      if (!target.ws) {
        return send(ws, { type: "error", message: "切断中のプレイヤーには譲渡できません" });
      }
      room.hostId = target.id;
      system(room, `${target.name} がホストになりました`);
      broadcastState(room);
      return;
    }

    if (msg.type === "settings") {
      if (room.phase !== "lobby" || room.hostId !== ws.id) return;
      const s = room.settings;
      if (typeof msg.firstNightAttack === "boolean") s.firstNightAttack = msg.firstNightAttack;
      if (typeof msg.anonVote === "boolean") s.anonVote = msg.anonVote;
      if (typeof msg.revealExecuted === "boolean") s.revealExecuted = msg.revealExecuted;
      if (typeof msg.revealVictim === "boolean") s.revealVictim = msg.revealVictim;
      if (DIVINE_MODES.includes(msg.seerResultMode)) s.seerResultMode = msg.seerResultMode;
      if (Number.isInteger(msg.wolfCount)) {
        s.roles.werewolf.count = Math.min(Math.max(0, msg.wolfCount), MAX_ROLE_COUNT);
      }
      if (Number.isInteger(msg.wolfChance)) {
        s.roles.werewolf.chance = Math.min(Math.max(0, msg.wolfChance), 100);
      }
      if (Number.isInteger(msg.seerCount)) {
        s.roles.seer.count = Math.min(Math.max(0, msg.seerCount), MAX_ROLE_COUNT);
      }
      if (Number.isInteger(msg.seerChance)) {
        s.roles.seer.chance = Math.min(Math.max(0, msg.seerChance), 100);
      }
      broadcastState(room);
      return;
    }

    if (msg.type === "start") {
      if (room.phase !== "lobby") return;
      if (room.hostId !== ws.id) return send(ws, { type: "error", message: "開始できるのはホストだけです" });
      if (room.players.size < MIN_PLAYERS) return send(ws, { type: "error", message: `開始には${MIN_PLAYERS}人以上必要です` });
      startGame(room);
      return;
    }

    if (msg.type === "reset") {
      if (room.phase !== "end") return;
      if (room.hostId !== ws.id) {
        return send(ws, { type: "error", message: "ロビーに戻せるのはホストだけです" });
      }
      for (const [id, p] of [...room.players]) {
        if (!p.ws) room.players.delete(id);
      }
      room.phase = "lobby";
      room.day = 0;
      room.winner = null;
      room.votes = new Map();
      room.attacks = new Map();
      room.divines = new Map();
      room.divineResults = new Map();
      for (const p of room.players.values()) {
        p.alive = true;
        p.role = null;
        p.revealed = false;
      }
      system(room, "ロビーに戻りました。設定を確認して再開始できます。");
      broadcastState(room);
      return;
    }

    if (msg.type === "chat") {
      if (!me.alive) return;
      const text = String(msg.text ?? "").slice(0, 300);
      if (!text.trim()) return;
      for (const q of room.players.values()) sendTo(q, { type: "chat", name: me.name, text });
      return;
    }

    if (msg.type === "vote") vote(room, me, String(msg.targetId ?? ""));
    if (msg.type === "attack") nightAction(room, me, "attack", String(msg.targetId ?? ""));
    if (msg.type === "divine") nightAction(room, me, "divine", String(msg.targetId ?? ""));
  });

  ws.on("close", () => processLeave(ws, "disconnect"));
});

httpServer.listen(PORT, () => console.log("listening on", PORT));
