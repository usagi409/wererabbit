import { createServer } from "node:http";
import { WebSocketServer } from "ws";
import { randomUUID, randomInt } from "node:crypto";

const PORT = process.env.PORT || 10000;
const MIN_PLAYERS = 4;
const MAX_PLAYERS = 15;
const MAX_ROLE_COUNT = 15;
const HEARTBEAT_INTERVAL = 15000;

const DIVINE_MODES = ["faction", "role", "bw"];

// ===== 役職レジストリ（土台）=====
const ROLE_DEFS = {
  werewolf: {
    name: "人狼",
    faction: "wolf",
    implemented: true,
    night: "wolf-attack",
    desc: "毎夜、仲間と相談して1人を襲撃する。人狼数が村人以上になれば勝利。",
  },
  blackcat: {
    name: "黒猫",
    faction: "wolf",
    implemented: true,
    night: null,
    desc: "人狼陣営。死亡したとき、ランダムな生存者を1人道連れする。夜行動はなし。設定で仲間を道連れ対象から外せる。",
  },
  wolfboy: {
    name: "人狼少年",
    faction: "wolf",
    implemented: false,
    night: "wolf-attack",
    seerAs: "villager",
    desc: "占い師には村人として見える人狼。",
  },
  bigwolf: {
    name: "大狼",
    faction: "wolf",
    implemented: false,
    night: "wolf-attack",
    desc: "占われても襲撃を続けられる強力な人狼。",
  },

  villager: {
    name: "村人",
    faction: "villager",
    implemented: true,
    night: null,
    desc: "村人陣営の基本役職。昼の投票で人狼をすべて処刑すれば勝利。特殊能力なし。",
  },
  seer: {
    name: "占い師",
    faction: "villager",
    implemented: true,
    night: "divine",
    desc: "毎夜1人を占い、その人が人狼かどうかを知れる。村人陣営の核心。",
  },
  madman: {
    name: "狂人",
    faction: "villager",
    implemented: true,
    night: null,
    desc: "判定的には村人陣営（占い白・生存カウントも村人側）だが、勝利条件は人狼側。人狼が勝てば自分も勝ち。設定次第で人狼と互いの顔を見られる。",
  },
  hunter: {
    name: "狩人",
    faction: "villager",
    implemented: false,
    night: "protect",
    desc: "毎夜1人を護衛し、人狼の襲撃から守れる。（未実装・土台のみ）",
  },
  medium: {
    name: "霊媒師",
    faction: "villager",
    implemented: false,
    night: null,
    desc: "前日に処刑された人の役職を知れる。（未実装）",
  },
  knight: {
    name: "騎士",
    faction: "villager",
    implemented: false,
    night: "kill-once",
    desc: "ゲーム中1度だけ、選んだ相手を突き刺して殺せる。（未実装）",
  },

  fox: {
    name: "妖狐",
    faction: "third",
    implemented: false,
    night: null,
    desc: "第三陣営。ゲーム終了時に生存していれば単独勝利。（未実装）",
  },
  lovers: {
    name: "恋人",
    faction: "third",
    implemented: false,
    night: null,
    desc: "第三陣営。2人が運命を共有し、片方が死ぬともう片方も死ぬ。（未実装）",
  },
  jackal: {
    name: "ジャッカル",
    faction: "third",
    implemented: false,
    night: "wolf-attack",
    desc: "第三陣営。人狼のように襲撃でき、単独勝利を狙う。（未実装）",
  },
  puppet: {
    name: "くす玉人形",
    faction: "third",
    implemented: true,
    night: null,
    desc: "第三陣営。投票で処刑された瞬間に単独勝利。夜に噛まれるなど処刑以外で死んだ場合は普通に死亡するだけで勝利しない。生きている間は人狼以外の生存数として人狼の勝利条件にカウントされる。",
  },
  none: {
    name: "無職",
    faction: "third",
    implemented: true,
    night: null,
    desc: "能力なし。第三陣営の枠が余ったときの埋め用。",
  },
};
const ROLE_NAMES = Object.fromEntries(Object.entries(ROLE_DEFS).map(([k, v]) => [k, v.name]));

const httpServer = createServer((req, res) => {
  res.setHeader("Access-Control-Allow-Origin", "*");
  res.setHeader("Access-Control-Allow-Methods", "GET, HEAD, OPTIONS");
  res.setHeader("Access-Control-Allow-Headers", "Content-Type");

  if (req.method === "OPTIONS") {
    res.writeHead(200);
    res.end();
    return;
  }

  res.writeHead(200, { "Content-Type": "text/plain; charset=utf-8" });
  res.end("werewolf server\n");
});

const wss = new WebSocketServer({ server: httpServer });
const rooms = new Map();

const send = (ws, obj) => {
  if (ws && ws.readyState === ws.OPEN) ws.send(JSON.stringify(obj));
};
const sendTo = (p, obj) => send(p.ws, obj);
const alivePlayers = (room) => [...room.players.values()].filter((p) => p.alive);
const aliveWolfFaction = (room) => alivePlayers(room).filter((p) => isWolfFactionRole(p.role));
const aliveWolfAttackers = (room) => alivePlayers(room).filter((p) => ROLE_DEFS[p.role]?.night === "wolf-attack");
const aliveMadmen = (room) => alivePlayers(room).filter((p) => p.role === "madman");
const nameIn = (room, id) => room.players.get(id)?.name ?? id;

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
  return ROLE_DEFS[role]?.faction ?? "third";
}
function isWolfFactionRole(role) {
  return ROLE_DEFS[role]?.faction === "wolf";
}
function seerFactionOf(role) {
  const def = ROLE_DEFS[role];
  return def?.seerAs || def?.faction || "third";
}
function isDetectedWolf(role) {
  return seerFactionOf(role) === "wolf";
}
function factionTitle(f) {
  return f === "wolf" ? "人狼陣営" : f === "villager" ? "村人陣営" : "第三陣営";
}
function divineResultText(room, role) {
  const mode = room.settings.seerResultMode;
  if (mode === "role") return ROLE_NAMES[role] ?? role;
  if (mode === "faction") return factionTitle(seerFactionOf(role));
  return isDetectedWolf(role) ? "黒" : "白";
}
function reassignHostIfNeeded(room, leavingId) {
  if (room.hostId !== leavingId) return;
  const candidates = [...room.players.values()].filter((p) => p.id !== leavingId && p.ws);
  if (candidates.length > 0) {
    room.hostId = candidates[randomInt(0, candidates.length)].id;
    system(room, `${nameIn(room, room.hostId)} がホストになりました`);
  } else {
    room.hostId = null;
  }
}
function canMadJoinWolfChat(room) {
  return !!(room.settings.madJoinsWolfChat && room.settings.madSeesWolves && room.settings.wolvesSeeMad);
}

function teammatesFor(room, p) {
  const all = [...room.players.values()];

  if (isWolfFactionRole(p.role)) {
    const ids = all.filter((q) => isWolfFactionRole(q.role) && q.id !== p.id).map((q) => q.id);
    if (room.settings.wolvesSeeMad) {
      ids.push(...all.filter((q) => q.role === "madman").map((q) => q.id));
    }
    return ids.length ? ids : null;
  }

  if (p.role === "madman" && room.settings.madSeesWolves) {
    const ids = all.filter((q) => isWolfFactionRole(q.role)).map((q) => q.id);
    return ids.length ? ids : null;
  }

  return null;
}

function playerView(room, p) {
  const isWolfFaction = isWolfFactionRole(p.role);
  const isWolfAttacker = ROLE_DEFS[p.role]?.night === "wolf-attack";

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
    teammates: teammatesFor(room, p),
    divineHistory: p.role === "seer" ? room.divineResults.get(p.id) ?? [] : null,
    votes: room.subPhase === "vote" && !room.settings.anonVote ? Object.fromEntries(room.votes) : null,
    players: [...room.players.values()].map((q) => ({
      id: q.id,
      name: q.name,
      alive: q.alive,
      role: q.id === p.id || !p.alive ? q.role : null,
      disconnected: !q.ws,
    })),
    votesCast: alivePlayers(room).filter((q) => room.votes.has(q.id)).length,
    votesNeeded: alivePlayers(room).length,
    yourVote: room.votes.get(p.id) ?? null,
    wolfTarget: isWolfFaction ? room.wolfTarget : null,
    yourAgreed: isWolfAttacker ? room.wolfAgreed.has(p.id) : false,
    wolvesAgreed: isWolfAttacker ? room.wolfAgreed.size : 0,
    wolvesNeeded: aliveWolfAttackers(room).length,
    yourDivine: room.divines.get(p.id) ?? null,
    winner: room.winner,
  };
}
function broadcastState(room) {
  for (const p of room.players.values()) sendTo(p, playerView(room, p));
}

function joinRoom(room, ws, name) {
  const p = { ws, id: ws.id, name, alive: true, role: null, revealed: false, roleState: {} };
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
  for (const [id, def] of Object.entries(ROLE_DEFS)) {
    if (c[id]) parts.push(`${def.name}${c[id]}`);
  }
  return parts.join(" / ");
}

function startGame(room) {
  const players = [...room.players.values()];
  const n = players.length;
  const totalSlots =
    (room.settings.factionSlots.wolf || 0) +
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
    for (const [id, def] of Object.entries(ROLE_DEFS)) {
      if (def.faction !== f) continue;
      if (id === "villager" || id === "none") continue;
      if (!def.implemented) continue;
      const rs = room.settings.roles[id];
      if (!rs || rs.count <= 0) continue;
      if (randomInt(0, 100) < rs.chance) {
        for (let i = 0; i < rs.count; i++) pool.push(id);
      }
    }

    shuffle(pool);
    const base = f === "wolf" ? "werewolf" : f === "villager" ? "villager" : "none";
    while (pool.length < slots) pool.push(base);
    assigned.push(...pool.slice(0, slots));
  }

  shuffle(assigned);

  players.forEach((p, i) => {
    p.role = assigned[i];
    p.alive = true;
    p.revealed = false;
    p.roleState = {};
  });

  room.votes = new Map();
  room.wolfTarget = null;
  room.wolfAgreed = new Set();
  room.divines = new Map();
  room.protects = new Map();
  room.divineResults = new Map();
  room.deathLog = [];
  room.voteLog = [];
  room.blackCatQueue = [];

  room.day = 1;
  room.phase = "night";
  room.subPhase = null;
  room.timeLeft = 0;
  if (room.timerInterval) clearInterval(room.timerInterval);
  room.timerInterval = null;

  system(room, `ゲーム開始！ 構成: ${summarizeRoles(assigned)}`);
  if (endIfWin(room)) return;

  const seerCount = assigned.filter((r) => r === "seer").length;
  const madChat = canMadJoinWolfChat(room);
  const wolfChatOpen =
    room.settings.wolfNightChat &&
    (assigned.some((r) => isWolfFactionRole(r)) || (madChat && assigned.includes("madman")));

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
  if (wolfChatOpen) msg += "（人狼会議チャット開放中）";
  system(room, msg);

  broadcastState(room);
  resolveNightIfReady(room);
}

function checkWin(room) {
  const alive = alivePlayers(room);
  const wolves = alive.filter((p) => isWolfFactionRole(p.role)).length;
  const others = alive.length - wolves;

  if (wolves === 0) return "village";
  if (wolves >= others) return "werewolf";
  return null;
}

function endGame(room, winner) {
  room.phase = "end";
  room.winner = winner;
  for (const p of room.players.values()) p.revealed = true;

  let winTitle;
  if (winner === "village") winTitle = "🎉 村陣営の勝利！";
  else if (winner === "werewolf") winTitle = "🐺 人狼陣営の勝利！";
  else if (winner === "puppet") winTitle = "🎈 くす玉人形の単独勝利！";
  else winTitle = "第三陣営の勝利！";

  system(room, winTitle);

  const lines = [`【試合結果】${winTitle}`, "", "■ 役職"];
  const sorted = [...room.players.values()].sort((a, b) => a.name.localeCompare(b.name));
  for (const p of sorted) {
    lines.push(`${p.name}: ${ROLE_NAMES[p.role] || p.role} (${p.alive ? "生存" : "死亡"})`);
  }

  if (room.deathLog.length) {
    lines.push("", "■ 死亡経過");
    for (const d of room.deathLog) {
      lines.push(`第${d.day}${d.when}: ${d.name}(${ROLE_NAMES[d.role] || d.role}) ${d.cause}`);
    }
  }

  if (room.voteLog.length) {
    lines.push("", "■ 投票");
    for (const v of room.voteLog) {
      lines.push(`第${v.day}日: ${v.summary}`);
    }
  }

  for (const p of room.players.values()) sendTo(p, { type: "report", text: lines.join("\n") });
  broadcastState(room);
}

function endIfWin(room) {
  const w = checkWin(room);
  if (!w) return false;
  endGame(room, w);
  return true;
}

function killPlayer(room, p, when, cause) {
  if (!p.alive) return;
  p.alive = false;
  room.deathLog.push({ day: room.day, when, name: p.name, role: p.role, cause });

  if (p.role === "blackcat") {
    room.blackCatQueue.push(p);
  }
}

function blackCatCandidates(room, dead) {
  const avoid = room.settings.blackCatAvoidTeam;

  return alivePlayers(room).filter((q) => {
    if (!avoid) return true;

    // 仲間を道連れしない ON: 人狼陣営は除外
    if (isWolfFactionRole(q.role)) return false;

    // 人狼が狂人を知る ON なら、狂人も仲間として除外
    if (room.settings.wolvesSeeMad && q.role === "madman") return false;

    return true;
  });
}

function processBlackCatQueue(room) {
  while (room.blackCatQueue.length) {
    const dead = room.blackCatQueue.shift();

    if (dead.roleState?.blackCatDone) continue;
    dead.roleState.blackCatDone = true;

    const candidates = blackCatCandidates(room, dead);
    if (candidates.length === 0) {
      system(room, `🐈‍⬛ ${dead.name} は道連れする相手がいなかった。`);
      continue;
    }

    const victim = candidates[randomInt(0, candidates.length)];
    system(room, `🐈‍⬛ ${dead.name} の死により、${victim.name} が道連れになった。`);
    killPlayer(room, victim, room.phase === "day" ? "日" : "夜", "黒猫に道連れされた");
  }
}

function resolveNightIfReady(room) {
  if (room.phase !== "night") return;

  const firstNightNoAttack = room.day === 1 && !room.settings.firstNightAttack;
  const alive = alivePlayers(room);

  for (const p of alive) {
    const kind = ROLE_DEFS[p.role]?.night;
    if (!kind) continue;

    if (kind === "wolf-attack") {
      if (firstNightNoAttack) continue;
      if (room.wolfTarget == null) return;
      if (!room.wolfAgreed.has(p.id)) return;
    } else if (kind === "divine") {
      if (!room.divines.has(p.id)) return;
    } else if (kind === "protect") {
      if (!room.protects.has(p.id)) return;
    }
  }

  const protectedIds = new Set();
  for (const p of alive) {
    if (ROLE_DEFS[p.role]?.night === "protect" && room.protects.has(p.id)) {
      protectedIds.add(room.protects.get(p.id));
    }
  }

  let killedId = null;
  if (!firstNightNoAttack && room.wolfTarget != null) {
    if (protectedIds.has(room.wolfTarget)) {
      system(room, `🛡 護衛により ${nameIn(room, room.wolfTarget)} は襲撃から守られた。`);
    } else {
      killedId = room.wolfTarget;
    }
  }

  for (const p of alive) {
    if (ROLE_DEFS[p.role]?.night === "divine" && room.divines.has(p.id)) {
      const t = room.players.get(room.divines.get(p.id));
      const isWolf = isDetectedWolf(t.role);
      const result = divineResultText(room, t.role);

      if (!room.divineResults.has(p.id)) room.divineResults.set(p.id, []);
      room.divineResults.get(p.id).push({ targetId: t.id, name: t.name, isWolf, result });
      sendTo(p, { type: "divine", name: t.name, isWolf, result });
    }
  }

  room.phase = "day";
  room.subPhase = "discuss";
  room.timeLeft = room.settings.discussTime;
  room.votes = new Map();

  if (killedId) {
    const t = room.players.get(killedId);
    t.revealed = room.settings.revealVictim;
    killPlayer(room, t, "夜", "襲撃で死亡");
    system(
      room,
      t.revealed
        ? `朝になりました。${t.name} が襲撃されました。役職は ${ROLE_NAMES[t.role]} でした。`
        : `朝になりました。${t.name} が襲撃されました。`
    );
  } else {
    system(room, "朝になりました。昨夜は平和な夜でした。");
  }

  processBlackCatQueue(room);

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
        system(room, `議論時間終了。投票時間 (${room.settings.voteTime}秒) に移ります。投票してください（投票は変更できます）。`);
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

  let best = null;
  let bestCount = 0;
  let tie = false;

  for (const [target, count] of counts) {
    if (count > bestCount) {
      best = target;
      bestCount = count;
      tie = false;
    } else if (count === bestCount) {
      tie = true;
    }
  }

  let summary;
  let executedPuppet = null;

  if (best && !tie) {
    if (best === "skip") {
      summary = `スキップが最多票 (${bestCount}票)。誰も処刑されません。`;
      system(room, `投票結果：${summary}`);
    } else {
      const t = room.players.get(best);
      t.revealed = room.settings.revealExecuted;
      killPlayer(room, t, "日", "処刑された");
      summary = `${t.name} が処刑 (${bestCount}票)。` + (t.revealed ? `役職は ${ROLE_NAMES[t.role]}。` : "");
      system(room, `投票結果：${summary}`);

      if (t.role === "puppet") executedPuppet = t;
    }
  } else {
    summary = "同票のため誰も処刑されませんでした。";
    system(room, `投票結果：${summary}`);
  }

  room.voteLog.push({ day: room.day, summary });

  // くす玉人形は投票処刑された瞬間に単独勝利。黒猫道連れより先に優先。
  if (executedPuppet) {
    endGame(room, "puppet");
    return;
  }

  processBlackCatQueue(room);

  if (endIfWin(room)) return;

  room.day += 1;
  room.phase = "night";
  room.subPhase = null;
  room.timeLeft = 0;
  room.votes = new Map();
  room.wolfTarget = null;
  room.wolfAgreed = new Set();
  room.divines = new Map();
  room.protects = new Map();

  const seerCount = alivePlayers(room).filter((p) => p.role === "seer").length;
  const madChat = canMadJoinWolfChat(room);
  const wolfChatOpen =
    room.settings.wolfNightChat &&
    (aliveWolfFaction(room).length > 0 || (madChat && aliveMadmen(room).length > 0));

  let msg = `第${room.day}夜。`;
  msg += "人狼は襲撃先を";
  if (seerCount > 0) msg += "、占い師は占い先を";
  msg += "選んでください。";
  if (wolfChatOpen) msg += "（人狼会議チャット開放中）";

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

  const def = ROLE_DEFS[p.role];
  if (!def || def.night !== kind) return;

  const target = room.players.get(targetId);
  if (!target || !target.alive || target.id === p.id) return;

  if (kind === "wolf-attack") {
    if (room.day === 1 && !room.settings.firstNightAttack) {
      return sendTo(p, { type: "error", message: "初日噛みなしの設定です" });
    }
    if (isWolfFactionRole(target.role)) {
      return sendTo(p, { type: "error", message: "人狼陣営は襲撃できません" });
    }

    room.wolfTarget = targetId;
    room.wolfAgreed.clear();
    broadcastState(room);
    resolveNightIfReady(room);
    return;
  }

  if (kind === "divine") {
    const hist = room.divineResults.get(p.id) ?? [];
    if (hist.some((h) => h.targetId === targetId)) {
      return sendTo(p, { type: "error", message: "その人は既に占い済みです" });
    }
    room.divines.set(p.id, targetId);
    broadcastState(room);
    resolveNightIfReady(room);
    return;
  }

  if (kind === "protect") {
    room.protects.set(p.id, targetId);
    broadcastState(room);
    resolveNightIfReady(room);
    return;
  }
}

function confirmWolfTarget(room, p) {
  if (room.phase !== "night" || !p.alive) return;
  if (ROLE_DEFS[p.role]?.night !== "wolf-attack") return;
  if (room.day === 1 && !room.settings.firstNightAttack) return;
  if (room.wolfTarget == null) return sendTo(p, { type: "error", message: "まず襲撃先を選んでください" });

  room.wolfAgreed.add(p.id);
  broadcastState(room);
  resolveNightIfReady(room);
}

function finalizeDisconnect(room, p, kind) {
  if (room.phase === "lobby" || room.phase === "end") {
    room.players.delete(p.id);
    reassignHostIfNeeded(room, p.id);

    if (room.players.size === 0) {
      rooms.delete(room.code);
    } else {
      system(room, `${p.name} が退出しました`);
      broadcastState(room);
    }
    return;
  }

  p.ws = null;
  reassignHostIfNeeded(room, p.id);

  if (p.alive) {
    p.revealed = false;
    killPlayer(room, p, room.phase === "day" ? "日" : "夜", kind === "leave" ? "退出で死亡" : "切断で死亡");
    system(
      room,
      kind === "leave"
        ? `${p.name} が退出しました。死亡扱いとします`
        : `${p.name} が切断しました。死亡扱いとします`
    );

    processBlackCatQueue(room);

    if (!endIfWin(room)) {
      if (room.phase === "day") {
        // 昼はタイマー継続
      } else {
        resolveNightIfReady(room);
      }
    }
  }

  const connected = [...room.players.values()].some((q) => q.ws);
  if (!connected) {
    rooms.delete(room.code);
    return;
  }

  broadcastState(room);
}

wss.on("connection", (ws) => {
  ws.id = randomUUID();
  ws.isAlive = true;
  ws.on("pong", () => {
    ws.isAlive = true;
  });
  ws.on("error", () => {
    ws.isAlive = false;
  });

  ws.on("message", (raw) => {
    let msg;
    try {
      msg = JSON.parse(raw);
    } catch {
      return send(ws, { type: "error", message: "JSONが不正" });
    }

    const room = rooms.get(ws.roomCode);
    const me = room ? room.players.get(ws.id) : null;

    if (msg.type === "create") {
      if (room) return send(ws, { type: "error", message: "既に部屋に入っています" });

      const name = cleanName(msg.name);
      if (!name) return send(ws, { type: "error", message: "名前を入力してください" });

      const code = makeCode();
      const r = {
        code,
        hostId: ws.id,
        phase: "lobby",
        day: 0,
        winner: null,
        subPhase: null,
        timeLeft: 0,
        timerInterval: null,
        settings: {
          firstNightAttack: true,
          anonVote: true,
          revealExecuted: false,
          revealVictim: false,
          wolfNightChat: false,
          madSeesWolves: false,
          wolvesSeeMad: false,
          madJoinsWolfChat: false,
          blackCatAvoidTeam: true,
          seerResultMode: "bw",
          discussTime: 60,
          voteTime: 120,
          factionSlots: { wolf: 1, villager: 3, third: 0 },
          roles: {
            werewolf: { count: 1, chance: 100 },
            blackcat: { count: 0, chance: 100 },
            seer: { count: 1, chance: 100 },
            madman: { count: 1, chance: 100 },
            hunter: { count: 0, chance: 0 },
            medium: { count: 0, chance: 0 },
            knight: { count: 0, chance: 0 },
            wolfboy: { count: 0, chance: 0 },
            bigwolf: { count: 0, chance: 0 },
            fox: { count: 0, chance: 0 },
            lovers: { count: 0, chance: 0 },
            jackal: { count: 0, chance: 0 },
            puppet: { count: 0, chance: 0 },
            villager: { count: 10, chance: 100 },
          },
        },
        players: new Map(),
        votes: new Map(),
        wolfTarget: null,
        wolfAgreed: new Set(),
        divines: new Map(),
        protects: new Map(),
        divineResults: new Map(),
        deathLog: [],
        voteLog: [],
        blackCatQueue: [],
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
      const p = room.players.get(ws.id);
      if (p) {
        p.ws = null;
        finalizeDisconnect(room, p, "leave");
      }
      send(ws, { type: "left" });
      ws.roomCode = undefined;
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
      const boolKeys = [
        "firstNightAttack",
        "anonVote",
        "revealExecuted",
        "revealVictim",
        "wolfNightChat",
        "madSeesWolves",
        "wolvesSeeMad",
        "madJoinsWolfChat",
        "blackCatAvoidTeam",
      ];
      for (const k of boolKeys) {
        if (typeof msg[k] === "boolean") s[k] = msg[k];
      }

      if (!(s.madSeesWolves && s.wolvesSeeMad)) {
        s.madJoinsWolfChat = false;
      }

      if (DIVINE_MODES.includes(msg.seerResultMode)) s.seerResultMode = msg.seerResultMode;
      if (Number.isInteger(msg.discussTime)) s.discussTime = Math.min(Math.max(0, msg.discussTime), 120);
      if (Number.isInteger(msg.voteTime)) s.voteTime = Math.min(Math.max(0, msg.voteTime), 300);

      if (Number.isInteger(msg.wolfSlots)) s.factionSlots.wolf = Math.min(Math.max(0, msg.wolfSlots), MAX_PLAYERS);
      if (Number.isInteger(msg.villagerSlots)) s.factionSlots.villager = Math.min(Math.max(0, msg.villagerSlots), MAX_PLAYERS);
      if (Number.isInteger(msg.thirdSlots)) s.factionSlots.third = Math.min(Math.max(0, msg.thirdSlots), MAX_PLAYERS);

      const roleMap = {
        wolfCount: "werewolf",
        wolfChance: "werewolf",
        blackCatCount: "blackcat",
        blackCatChance: "blackcat",
        seerCount: "seer",
        seerChance: "seer",
        madmanCount: "madman",
        madmanChance: "madman",
        hunterCount: "hunter",
        hunterChance: "hunter",
        mediumCount: "medium",
        mediumChance: "medium",
        knightCount: "knight",
        knightChance: "knight",
        wolfboyCount: "wolfboy",
        wolfboyChance: "wolfboy",
        bigwolfCount: "bigwolf",
        bigwolfChance: "bigwolf",
        foxCount: "fox",
        foxChance: "fox",
        loversCount: "lovers",
        loversChance: "lovers",
        jackalCount: "jackal",
        jackalChance: "jackal",
        puppetCount: "puppet",
        puppetChance: "puppet",
        villagerCount: "villager",
        villagerChance: "villager",
      };

      for (const [mk, rid] of Object.entries(roleMap)) {
        if (!Number.isInteger(msg[mk])) continue;
        if (!s.roles[rid]) s.roles[rid] = { count: 0, chance: 0 };
        if (mk.endsWith("Count")) s.roles[rid].count = Math.min(Math.max(0, msg[mk]), MAX_ROLE_COUNT);
        if (mk.endsWith("Chance")) s.roles[rid].chance = Math.min(Math.max(0, msg[mk]), 100);
      }

      broadcastState(room);
      return;
    }

    if (msg.type === "start") {
      if (room.phase !== "lobby") return;
      if (room.hostId !== ws.id) return send(ws, { type: "error", message: "開始できるのはホストだけです" });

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

      const totalSlots =
        (room.settings.factionSlots.wolf || 0) +
        (room.settings.factionSlots.third || 0) +
        (room.settings.factionSlots.villager || 0);

      if (totalSlots !== room.players.size) {
        return send(ws, {
          type: "error",
          message: `枠の合計(${totalSlots})が人数(${room.players.size})と一致していません。`,
        });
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
      room.wolfTarget = null;
      room.wolfAgreed = new Set();
      room.divines = new Map();
      room.protects = new Map();
      room.divineResults = new Map();
      room.deathLog = [];
      room.voteLog = [];
      room.blackCatQueue = [];

      for (const p of room.players.values()) {
        p.alive = true;
        p.role = null;
        p.revealed = false;
        p.roleState = {};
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

      if (isNight) {
        if (!room.settings.wolfNightChat) return;

        const madChat = canMadJoinWolfChat(room);
        const senderWolf = me.alive && isWolfFactionRole(me.role);
        const senderMad = madChat && me.alive && me.role === "madman";

        if (!senderWolf && !senderMad) return;

        const recipients = [...room.players.values()].filter((q) => {
          if (!q.alive) return true;
          if (isWolfFactionRole(q.role)) return true;
          if (q.role === "madman") return madChat;
          return false;
        });

        for (const q of recipients) {
          sendTo(q, {
            type: "chat",
            name: me.name,
            text,
            role: null,
            isGhost: false,
            isWolfNight: true,
          });
        }
        return;
      }

      if (!isDayOrLobby) return;

      const senderIsGhost = !me.alive;
      for (const q of room.players.values()) {
        const receiverIsGhost = !q.alive;
        if (senderIsGhost && !receiverIsGhost) continue;

        let roleToSend = null;
        if (receiverIsGhost) roleToSend = me.role;

        sendTo(q, {
          type: "chat",
          name: me.name,
          text,
          role: roleToSend,
          isGhost: senderIsGhost,
          isWolfNight: false,
        });
      }
      return;
    }

    if (msg.type === "vote") vote(room, me, String(msg.targetId ?? ""));
    if (msg.type === "attack") nightAction(room, me, "wolf-attack", String(msg.targetId ?? ""));
    if (msg.type === "divine") nightAction(room, me, "divine", String(msg.targetId ?? ""));
    if (msg.type === "protect") nightAction(room, me, "protect", String(msg.targetId ?? ""));
    if (msg.type === "confirmWolfTarget") confirmWolfTarget(room, me);
  });

  ws.on("close", () => {
    const room = rooms.get(ws.roomCode);
    if (!room) return;

    const p = room.players.get(ws.id);
    if (!p) return;
    if (p.ws !== ws) return;

    p.ws = null;
    finalizeDisconnect(room, p, "disconnect");
    ws.roomCode = undefined;
  });
});

setInterval(() => {
  for (const client of wss.clients) {
    if (client.isAlive === false) {
      if (client.readyState === 1) client.terminate();
      continue;
    }
    client.isAlive = false;
    try {
      client.ping();
    } catch {
      // ignore
    }
  }
}, HEARTBEAT_INTERVAL);

httpServer.listen(PORT, () => console.log("listening on", PORT));
