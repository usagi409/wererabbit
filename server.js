import { createServer } from "node:http";
import { WebSocketServer } from "ws";
import { randomUUID, randomInt } from "node:crypto";

const PORT = process.env.PORT || 10000;
const MIN_PLAYERS = 4;
const MAX_PLAYERS = 15;
const MAX_ROLE_COUNT = 15;
const ROLE_NAMES = { villager: "村人", werewolf: "人狼", seer: "占い師", madman: "狂人", none: "無職" };
const DIVINE_MODES = ["faction", "role", "bw"];

const FACTION_ROLES = {
  wolf: ["werewolf"],
  third: [],
  villager: ["villager", "seer", "madman"],
};
const FACTION_TITLES = { wolf: "人狼陣営", third: "第三陣営", villager: "村人陣営" };

const httpServer = createServer((req, res) => {
  // CORSヘッダー（ローカルHTMLからの fetch/ping 用）
  res.setHeader('Access-Control-Allow-Origin', '*');
  res.setHeader('Access-Control-Allow-Methods', 'GET, HEAD, OPTIONS');
  res.setHeader('Access-Control-Allow-Headers', 'Content-Type');

  if (req.method === 'OPTIONS') {
    res.writeHead(200);
    res.end();
    return;
  }

  res.writeHead(200, { "Content-Type": "text/plain; charset=utf-8" });
  res.end("werewolf server\n");
});

const wss = new WebSocketServer({ server: httpServer });
const rooms = new Map();

// ハートビート：15秒に1回 ping、前回の pong が無ければ切断扱い
const HEARTBEAT_INTERVAL = 15000;
setInterval(() => {
  for (const client of wss.clients) {
    if (client.isAlive === false) {
      if (client.readyState === 1) client.terminate();
      continue;
    }
    client.isAlive = false;
    try { client.ping(); } catch { /* ignore */ }
  }
}, HEARTBEAT_INTERVAL);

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

function shuffle(arr) {
  for (let i = arr.length - 1; i > 0; i--) {
    const j = randomInt(0, i + 1);
    [arr[i], arr[j]] = [arr[j], arr[i]];
  }
  return arr;
}

function system(room, text) {
  for (const p of room.players.values()) sendTo(p, { type: "system", text });
}

function factionOf(role) {
  if (role === "werewolf") return "人狼陣営";
  if (role === "villager" || role === "seer" || role === "madman") return "村人陣営";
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
    subPhase: room.subPhase,
    timeLeft: room.timeLeft,
    day: room.day,
    hostId: room.hostId,
    you: p.id,
    role: p.role,
    settings: JSON.parse(JSON.stringify(room.settings)),
    teammates: p.role === "werewolf"
      ? [...room.players.values()].filter(q => q.role === "werewolf").map(q => q.id)
      : null,
    divineHistory: p.role === "seer" ? (room.divineResults.get(p.id) ?? []) : null,
    votes: (room.subPhase === "vote" && !room.settings.anonVote)
      ? Object.fromEntries(room.votes)
      : null,
    players: [...room.players.values()].map(q => ({
      id: q.id,
      name: q.name,
      alive: q.alive,
      // 自分自身か、受信者が幽霊（死亡）なら役職を公開。生存者は自分の役職のみ
      role: (q.id === p.id || !p.alive) ? q.role : null,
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

function summarizeRoles(list) {
  const c = {};
  for (const r of list) c[r] = (c[r] ?? 0) + 1;
  const parts = [];
  if (c.werewolf) parts.push(`${ROLE_NAMES.werewolf}${c.werewolf}`);
  if (c.madman) parts.push(`${ROLE_NAMES.madman}${c.madman}`);
  if (c.seer) parts.push(`${ROLE_NAMES.seer}${c.seer}`);
  if (c.villager) parts.push(`${ROLE_NAMES.villager}${c.villager}`);
  if (c.none) parts.push(`無職${c.none}`);
  return parts.join(" / ");
}

function startGame(room) {
  const players = [...room.players.values()];
  const n = players.length;

  const totalSlots = (room.settings.factionSlots.wolf || 0) +
                     (room.settings.factionSlots.third || 0) +
                     (room.settings.factionSlots.villager || 0);

  if (totalSlots !== n) {
    system(room, `エラー: 設定された枠の合計(${totalSlots})が人数(${n})と一致しません。`);
    return;
  }

  const assigned = [];

  for (const f of ["wolf", "third", "villager"]) {
    const slots = room.settings.factionSlots[f] || 0;
    if (slots <= 0) continue;

    const pool = [];
    const availableRoles = FACTION_ROLES[f];

    for (const id of availableRoles) {
      if (id === 'villager') continue;
      const rs = room.settings.roles[id];
      if (!rs || rs.count <= 0) continue;
      for (let i = 0; i < rs.count; i++) {
        if (randomInt(0, 100) < rs.chance) pool.push(id);
      }
    }

    if (f === "wolf") while (pool.length < slots) pool.push("werewolf");
    if (f === "villager") while (pool.length < slots) pool.push("villager");
    if (f === "third") while (pool.length < slots) pool.push("none");

    shuffle(pool);
    assigned.push(...pool.slice(0, slots));
  }

  shuffle(assigned);

  players.forEach((p, i) => {
    p.role = assigned[i];
    p.alive = true;
    p.revealed = false;
  });

  room.votes = new Map();
  room.attacks = new Map();
  room.divines = new Map();
  room.divineResults = new Map();
  room.day = 1;
  room.phase = "night";
  room.subPhase = null;
  room.timeLeft = 0;
  if (room.timerInterval) clearInterval(room.timerInterval);
  room.timerInterval = null;

  system(room, `ゲーム開始！ 構成: ${summarizeRoles(assigned)}`);

  if (endIfWin(room)) return;

  const seerCount = assigned.filter(r => r === "seer").length;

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
  if (room.settings.wolfNightChat && assigned.includes("werewolf")) {
    msg += "（人狼会議チャット開放中）";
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

  const winTitle = w === "village" ? "🎉 村陣営の勝利！" : "🐺 人狼陣営の勝利！";
  system(room, winTitle);

  // 試合結果レポートをチャット欄に流す
  const reportLines = [];
  reportLines.push(`【試合結果】${winTitle}`);
  reportLines.push("--------------------");
  const sortedPlayers = [...room.players.values()].sort((a, b) => a.name.localeCompare(b.name));
  for (const p of sortedPlayers) {
    const roleName = ROLE_NAMES[p.role] || p.role;
    const status = p.alive ? "生存" : "死亡";
    reportLines.push(`${p.name}: ${roleName} (${status})`);
  }
  for (const p of room.players.values()) {
    sendTo(p, { type: "report", text: reportLines.join("\n") });
  }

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
  room.subPhase = "discuss";
  room.timeLeft = room.settings.discussTime;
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

  system(room, `第${room.day}日。議論時間 (${room.settings.discussTime}秒) です。投票はまだできません。`);

  broadcastState(room);
  startTimer(room);
}

function startTimer(room) {
  if (room.timerInterval) clearInterval(room.timerInterval);

  room.timerInterval = setInterval(() => {
    if (room.phase !== "day") {
      clearInterval(room.timerInterval);
      room.timerInterval = null;
      return;
    }

    room.timeLeft--;
    broadcastState(room);

    if (room.timeLeft <= 0) {
      clearInterval(room.timerInterval);
      room.timerInterval = null;

      if (room.subPhase === "discuss") {
        room.subPhase = "vote";
        room.timeLeft = room.settings.voteTime;
        room.votes.clear();
        system(room, `議論時間終了。投票時間 (${room.settings.voteTime}秒) に移ります。投票してください。`);
        broadcastState(room);
        startTimer(room);
      } else if (room.subPhase === "vote") {
        processVoteResult(room);
      }
    }
  }, 1000);
}

function processVoteResult(room) {
  if (room.phase !== "day") return;

  const alive = alivePlayers(room);
  const counts = new Map();

  for (const q of alive) {
    const t = room.votes.get(q.id);
    if (t) counts.set(t, (counts.get(t) ?? 0) + 1);
  }

  let best = null, bestCount = 0, tie = false;
  for (const [target, count] of counts) {
    if (count > bestCount) { best = target; bestCount = count; tie = false; }
    else if (count === bestCount) tie = true;
  }

  if (best && !tie) {
    if (best === "skip") {
      system(room, `投票結果：スキップが最多票 (${bestCount}票) でした。今日は誰も処刑されません。`);
    } else {
      const t = room.players.get(best);
      t.alive = false;
      t.revealed = room.settings.revealExecuted;
      system(room, t.revealed
        ? `投票結果：${t.name} が処刑されました。役職は ${ROLE_NAMES[t.role]} でした。`
        : `投票結果：${t.name} が処刑されました。`);
    }
  } else {
    system(room, "投票結果：同票のため、誰も処刑されませんでした。");
  }

  if (endIfWin(room)) return;

  room.day += 1;
  room.phase = "night";
  room.subPhase = null;
  room.timeLeft = 0;
  room.votes = new Map();
  room.attacks = new Map();
  room.divines = new Map();

  const seerCount = alivePlayers(room).filter(p => p.role === "seer").length;
  let msg = `第${room.day}夜。`;
  msg += "人狼は襲撃先を";
  if (seerCount > 0) msg += "、占い師は占い先を";
  msg += "選んでください。";
  if (room.settings.wolfNightChat && aliveWolves(room).length > 0) {
    msg += "（人狼会議チャット開放中）";
  }

  system(room, msg);
  broadcastState(room);
  resolveNightIfReady(room);
}

function vote(room, p, targetId) {
  if (room.phase !== "day" || room.subPhase !== "vote" || !p.alive) return;

  if (targetId === "skip") {
    room.votes.set(p.id, "skip");
  } else {
    const t = room.players.get(targetId);
    if (!t || !t.alive || t.id === p.id) return;
    room.votes.set(p.id, targetId);
  }

  broadcastState(room);

  // 全員投票済みならタイマーを待たず即時開票
  const aliveCount = alivePlayers(room).length;
  if (room.votes.size === aliveCount) {
    if (room.timerInterval) {
      clearInterval(room.timerInterval);
      room.timerInterval = null;
    }
    setTimeout(() => processVoteResult(room), 500);
  }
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
        if (room.phase === "day") {
          // 昼はタイマー継続
        } else {
          resolveNightIfReady(room);
        }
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
  ws.isAlive = true;
  ws.on("pong", () => { ws.isAlive = true; });
  ws.on("error", () => { ws.isAlive = false; });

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
        subPhase: null, timeLeft: 0, timerInterval: null,
        settings: {
          firstNightAttack: true,
          anonVote: true,
          revealExecuted: false,
          revealVictim: false,
          wolfNightChat: false, // 【追加】夜の人狼会議チャット
          seerResultMode: "bw",
          discussTime: 60,
          voteTime: 120,
          factionSlots: { wolf: 1, villager: 3, third: 0 },
          roles: {
            werewolf: { count: 1, chance: 100 },
            seer: { count: 1, chance: 100 },
            madman: { count: 0, chance: 0 },
            villager: { count: 10, chance: 100 },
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
      if (room.hostId !== ws.id) return send(ws, { type: "error", message: "ホストのみが譲渡できます" });
      const target = room.players.get(String(msg.targetId ?? ""));
      if (!target || target.id === ws.id) return;
      if (!target.ws) return send(ws, { type: "error", message: "切断中のプレイヤーには譲渡できません" });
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
      if (typeof msg.wolfNightChat === "boolean") s.wolfNightChat = msg.wolfNightChat; // 【追加】
      if (DIVINE_MODES.includes(msg.seerResultMode)) s.seerResultMode = msg.seerResultMode;

      if (Number.isInteger(msg.discussTime)) s.discussTime = Math.min(Math.max(0, msg.discussTime), 120);
      if (Number.isInteger(msg.voteTime)) s.voteTime = Math.min(Math.max(0, msg.voteTime), 300);

      if (Number.isInteger(msg.wolfSlots)) s.factionSlots.wolf = Math.min(Math.max(0, msg.wolfSlots), MAX_PLAYERS);
      if (Number.isInteger(msg.villagerSlots)) s.factionSlots.villager = Math.min(Math.max(0, msg.villagerSlots), MAX_PLAYERS);
      if (Number.isInteger(msg.thirdSlots)) s.factionSlots.third = Math.min(Math.max(0, msg.thirdSlots), MAX_PLAYERS);

      if (Number.isInteger(msg.wolfCount)) s.roles.werewolf.count = Math.min(Math.max(0, msg.wolfCount), MAX_ROLE_COUNT);
      if (Number.isInteger(msg.wolfChance)) s.roles.werewolf.chance = Math.min(Math.max(0, msg.wolfChance), 100);
      if (Number.isInteger(msg.seerCount)) s.roles.seer.count = Math.min(Math.max(0, msg.seerCount), MAX_ROLE_COUNT);
      if (Number.isInteger(msg.seerChance)) s.roles.seer.chance = Math.min(Math.max(0, msg.seerChance), 100);
      if (Number.isInteger(msg.madmanCount)) s.roles.madman.count = Math.min(Math.max(0, msg.madmanCount), MAX_ROLE_COUNT);
      if (Number.isInteger(msg.madmanChance)) s.roles.madman.chance = Math.min(Math.max(0, msg.madmanChance), 100);
      if (Number.isInteger(msg.villagerCount)) s.roles.villager.count = Math.min(Math.max(0, msg.villagerCount), MAX_ROLE_COUNT);
      if (Number.isInteger(msg.villagerChance)) s.roles.villager.chance = Math.min(Math.max(0, msg.villagerChance), 100);

      broadcastState(room);
      return;
    }

    if (msg.type === "start") {
      if (room.phase !== "lobby") return;
      if (room.hostId !== ws.id) return send(ws, { type: "error", message: "開始できるのはホストだけです" });

      // ロビーの切断残骸を一掃
      let removed = false;
      for (const [id, p] of [...room.players]) {
        if (!p.ws) {
          room.players.delete(id);
          removed = true;
          if (room.hostId === id) reassignHostIfNeeded(room, id);
        }
      }
      if (removed) broadcastState(room);

      if (room.players.size === 0) {
        rooms.delete(room.code);
        return;
      }
      if (room.hostId !== ws.id) return send(ws, { type: "error", message: "開始できるのはホストだけです" });
      if (room.players.size < MIN_PLAYERS) return send(ws, { type: "error", message: `開始には${MIN_PLAYERS}人以上必要です` });

      const totalSlots = (room.settings.factionSlots.wolf || 0) +
                         (room.settings.factionSlots.third || 0) +
                         (room.settings.factionSlots.villager || 0);
      if (totalSlots !== room.players.size) {
        return send(ws, { type: "error", message: `枠の合計(${totalSlots})が人数(${room.players.size})と一致していません。` });
      }

      startGame(room);
      return;
    }

    if (msg.type === "reset") {
      if (room.phase !== "end") return;
      if (room.hostId !== ws.id) return send(ws, { type: "error", message: "ロビーに戻せるのはホストだけです" });
      if (room.timerInterval) clearInterval(room.timerInterval);
      for (const [id, p] of [...room.players]) {
        if (!p.ws) room.players.delete(id);
      }
      room.phase = "lobby";
      room.day = 0;
      room.winner = null;
      room.subPhase = null;
      room.timeLeft = 0;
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
      const text = String(msg.text ?? "").slice(0, 300);
      if (!text.trim()) return;

      const isNight = room.phase === "night";
      const isDayOrLobby = room.phase === "lobby" || room.phase === "day";

      // 夜のチャット：wolfNightChat ON かつ 送信者が生存人狼 のみ許可
      if (isNight) {
        if (!room.settings.wolfNightChat) return;
        if (me.role !== "werewolf" || !me.alive) return;

        // 生存人狼にだけ配信（村人・幽霊・切断者には一切渡らない）
        const recipients = [...room.players.values()].filter(q => q.alive && q.role === "werewolf");
        for (const q of recipients) {
          sendTo(q, {
            type: "chat",
            name: me.name,
            text: text,
            role: null,            // 全員人狼なので役職表示は不要
            isGhost: false,
            isWolfNight: true,     // 人狼会議チャットである印
          });
        }
        return;
      }

      // それ以外（昼・ロビー）は従来通り。終了フェーズは不可
      if (!isDayOrLobby) return;

      const senderIsGhost = !me.alive;
      for (const q of room.players.values()) {
        const receiverIsGhost = !q.alive;
        if (senderIsGhost && !receiverIsGhost) continue; // 幽霊の发言は幽霊にだけ

        let roleToSend = null;
        if (receiverIsGhost) roleToSend = me.role; // 受信者が幽霊なら役職を送る

        sendTo(q, {
          type: "chat",
          name: me.name,
          text: text,
          role: roleToSend,
          isGhost: senderIsGhost,
          isWolfNight: false,
        });
      }
      return;
    }

    if (msg.type === "vote") vote(room, me, String(msg.targetId ?? ""));
    if (msg.type === "attack") nightAction(room, me, "attack", String(msg.targetId ?? ""));
    if (msg.type === "divine") nightAction(room, me, "divine", String(msg.targetId ?? ""));
  });

  ws.on("close", () => processLeave(ws, "disconnect"));
});

httpServer.listen(PORT, () => console.log("listening on", PORT));
