import { createServer } from "node:http";
import { WebSocketServer } from "ws";
import { randomUUID, randomInt } from "node:crypto";

const PORT = process.env.PORT || 10000;
const MIN_PLAYERS = 4;
const MAX_PLAYERS = 15;
const MAX_ROLE_COUNT = 15;
const HEARTBEAT_INTERVAL = 15000;

const DIVINE_MODES = ["faction", "role", "bw"];
const SHERIFF_THIRD_MODES = ["lethalOnly", "shootable", "bothDie"];
const SHERIFF_DEATH_MODES = ["sheriffOnly", "both"];
const SANTA_THIRD_MODES = ["none", "all", "nonLethal"];
const KILL_NIGHT_KINDS = new Set(["wolf-attack", "shoot", "kill-once"]);

// 襲撃グループ設定
const ATTACK_GROUP_CONFIG = {
  wolf: { allowSkip: false },
  third: { allowSkip: true },
};

// ===== 役職レジストリ =====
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
    night: "wolf-attack",
    desc: "人狼陣営。毎夜、仲間と相談して1人を襲撃できる。死亡したとき、ランダムな生存者を1人道連れする。切断・退出では発動しない。",
  },
  sniper: {
    name: "狙撃手",
    faction: "wolf",
    implemented: true,
    night: "wolf-attack",
    day: "snipe",
    killCapable: true,
    desc: "人狼陣営。夜は人狼として襲撃に参加でき、昼は1人の役職を推測して狙撃できる。命中すれば相手を殺せ、外すと自分が死ぬ。",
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
    desc: "判定的には村人陣営（占い白・生存カウントも村人側）だが、勝利条件は人狼側。サンタのプレゼントで途中から生まれる場合もある。",
  },
  sheriff: {
    name: "保安官",
    faction: "villager",
    implemented: true,
    night: "shoot",
    desc: "夜に1人を発砲できる。村人陣営を撃つと保安官が死亡する。設定により相手も死亡する。",
  },
  mayor: {
    name: "メイヤー",
    faction: "villager",
    implemented: true,
    night: null,
    desc: "村人陣営。投票時に通常より多い票（設定票数）を持つ。それ以外は普通の村人。",
  },
  santa: {
    name: "サンタクロース",
    faction: "villager",
    implemented: true,
    night: "gift",
    desc: "村人陣営。毎夜、生存者1人の枕元にプレゼントを置ける。受け取った者は確率で保安官/メイヤー/狂人/(村人)に変化するが、結果は本人しか知らない。人狼陣営や設定外の第三陣営に配ると自滅する。",
  },
  bsanta: {
    name: "ブラックサンタ",
    faction: "villager",
    implemented: true,
    night: "gift",
    desc: "狂人タイプの裏切り者（村人カウント・人狼側勝利）。毎夜、生存者1人の枕元に黒いプレゼントを置ける。受け取った者は確率で黒猫/狙撃手/(人狼)に変化するが、結果は本人しか知らない。人狼陣営と設定された第三陣営以外に配ると自滅する。認知・会議・仲間の扱いは狂人設定に追従。",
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

  jackal: {
    name: "ジャッカル",
    faction: "third",
    implemented: true,
    night: "wolf-attack",
    killCapable: true,
    desc: "第三陣営。毎夜1人を襲撃できる。襲撃しない選択も可能。生存者がジャッカルだけになれば勝利。キル能力者2人（別陣営）だけ残ると反射神経勝負が発生する。",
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
  puppet: {
    name: "くす玉人形",
    faction: "third",
    implemented: true,
    night: null,
    desc: "第三陣営。投票で処刑された瞬間に単独勝利。処刑以外で死んだ場合は普通に死亡する。",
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
const aliveMadmen = (room) => alivePlayers(room).filter((p) => isMadTypeRole(p.role));
const aliveJackals = (room) => alivePlayers(room).filter((p) => p.role === "jackal");
const nameIn = (room, id) => room.players.get(id)?.name ?? id;

// メイヤーの票重み
function voteWeightOf(room, p) {
  return p.role === "mayor" ? Math.max(1, room.settings.mayorVotes ?? 2) : 1;
}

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
function isMadTypeRole(role) {
  return role === "madman" || role === "bsanta";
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
function hasLethalAbility(role) {
  const def = ROLE_DEFS[role];
  if (!def) return false;
  if (def.killCapable) return true;
  return def.night === "wolf-attack" || def.night === "kill-once";
}
function isKillCapable(role) {
  const def = ROLE_DEFS[role];
  if (!def) return false;
  return !!def.killCapable || KILL_NIGHT_KINDS.has(def.night);
}

function attackGroupKeyForRole(role) {
  const def = ROLE_DEFS[role];
  if (!def || def.night !== "wolf-attack") return null;
  return def.faction;
}

function resetAttackGroups(room) {
  room.attack = {
    wolf: { decision: null, agreed: new Set() },
    third: { decision: null, agreed: new Set() },
  };
}

function getAttackGroup(room, role) {
  const key = attackGroupKeyForRole(role);
  if (!key) return null;
  if (!room.attack) resetAttackGroups(room);
  if (!room.attack[key]) room.attack[key] = { decision: null, agreed: new Set() };
  return room.attack[key];
}

function aliveAttackersInGroup(room, key) {
  return alivePlayers(room).filter((p) => attackGroupKeyForRole(p.role) === key);
}

function canAttackTarget(attackerRole, targetRole) {
  if (attackerRole === "jackal") return targetRole !== "jackal";
  if (isWolfFactionRole(attackerRole)) return !isWolfFactionRole(targetRole);
  return factionOf(attackerRole) !== factionOf(targetRole);
}

function resetSnipeMeetings(room) {
  for (const p of alivePlayers(room)) {
    if (p.role !== "sniper") continue;

    if (room.settings.sniperUnlimitedShots) {
      p.roleState.snipeTotalLeft = null;
      p.roleState.snipeMeetingLeft = null;
    } else {
      if (typeof p.roleState.snipeTotalLeft !== "number") {
        p.roleState.snipeTotalLeft = room.settings.sniperTotalShots;
      }
      p.roleState.snipeMeetingLeft = Math.min(
        room.settings.sniperShotsPerMeeting,
        p.roleState.snipeTotalLeft
      );
    }
  }
}

function nightInstruction(room, roles) {
  const firstNightNoAttack = room.day === 1 && !room.settings.firstNightAttack;
  const parts = [];

  if (!firstNightNoAttack && roles.some((r) => ROLE_DEFS[r]?.night === "wolf-attack")) {
    parts.push("人狼/ジャッカルは襲撃先を");
  }
  if (roles.some((r) => ROLE_DEFS[r]?.night === "shoot")) {
    parts.push("保安官は発砲先を");
  }
  if (roles.some((r) => ROLE_DEFS[r]?.night === "divine")) {
    parts.push("占い師は占い先を");
  }
  if (roles.some((r) => ROLE_DEFS[r]?.night === "protect")) {
    parts.push("狩人は護衛先を");
  }
  if (roles.some((r) => ROLE_DEFS[r]?.night === "gift")) {
    parts.push("サンタ/ブラックサンタはプレゼント先を");
  }

  if (parts.length === 0) return "今夜は誰も行動しません。";
  return parts.join("、") + "選んでください。";
}

function teammatesFor(room, p) {
  const all = [...room.players.values()];

  if (isWolfFactionRole(p.role)) {
    const ids = all.filter((q) => isWolfFactionRole(q.role) && q.id !== p.id).map((q) => q.id);
    if (room.settings.wolvesSeeMad) {
      ids.push(...all.filter((q) => isMadTypeRole(q.role)).map((q) => q.id));
    }
    return ids.length ? ids : null;
  }

  if (p.role === "jackal") {
    const ids = all.filter((q) => q.role === "jackal" && q.id !== p.id).map((q) => q.id);
    return ids.length ? ids : null;
  }

  if (isMadTypeRole(p.role) && room.settings.madSeesWolves) {
    const ids = all.filter((q) => isWolfFactionRole(q.role)).map((q) => q.id);
    return ids.length ? ids : null;
  }

  return null;
}

function playerView(room, p) {
  const attackKey = p.alive ? attackGroupKeyForRole(p.role) : null;
  const attackGroup = attackKey ? getAttackGroup(room, p.role) : null;
  const attackNeeded = attackKey ? aliveAttackersInGroup(room, attackKey).length : 0;
  const attackAgreed = attackGroup
    ? [...attackGroup.agreed].filter((id) => room.players.get(id)?.alive).length
    : 0;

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
    attack: attackKey
      ? {
          group: attackKey,
          decision: attackGroup?.decision?.type ?? null,
          targetId: attackGroup?.decision?.type === "target" ? attackGroup.decision.targetId : null,
          yourAgreed: attackGroup?.agreed.has(p.id) ?? false,
          agreedCount: attackAgreed,
          neededCount: attackNeeded,
          canSkip: !!ATTACK_GROUP_CONFIG[attackKey]?.allowSkip,
        }
      : null,
    yourDivine: room.divines.get(p.id) ?? null,
    yourShoot: p.role === "sheriff" ? room.shoots.get(p.id) ?? null : null,
    yourGift: ROLE_DEFS[p.role]?.night === "gift" ? room.gifts.get(p.id) ?? null : null,
    shotsLeft:
      p.role === "sheriff"
        ? room.settings.sheriffUnlimitedShots
          ? null
          : p.roleState.shotsLeft ?? room.settings.sheriffAmmo
        : null,
    snipe:
      p.role === "sniper" && p.alive
        ? {
            unlimited: room.settings.sniperUnlimitedShots,
            totalLeft: room.settings.sniperUnlimitedShots
              ? null
              : p.roleState.snipeTotalLeft ?? 0,
            meetingLeft: room.settings.sniperUnlimitedShots
              ? null
              : p.roleState.snipeMeetingLeft ?? 0,
            canSnipe:
              room.phase === "day" &&
              (room.subPhase === "discuss" || room.subPhase === "vote") &&
              (room.settings.sniperUnlimitedShots || (p.roleState.snipeMeetingLeft ?? 0) > 0),
            noTeammates: room.settings.sniperNoTeammates,
          }
        : null,
    duel: room.duel
      ? {
          active: room.duel.active,
          phase: room.duel.phase,
          participants: room.duel.participants,
          winnerId: room.duel.winnerId,
          reason: room.duel.reason,
          youCanClick:
            room.duel.active &&
            room.duel.participants.some((x) => x.id === p.id) &&
            p.alive &&
            (room.duel.phase === "waiting" || room.duel.phase === "go"),
        }
      : null,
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
  for (const [id, def] of Object.entries(ROLE_DEFS)) if (c[id]) parts.push(`${def.name}${c[id]}`);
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
      if (id === "villager") continue;
      if (!def.implemented) continue;
      const rs = room.settings.roles[id];
      if (!rs || rs.count <= 0) continue;
      if (randomInt(0, 100) < rs.chance) {
        for (let i = 0; i < rs.count; i++) pool.push(id);
      }
    }

    shuffle(pool);

    // 第三陣営の余りは村人で埋める。無職は廃止。
    const base = f === "wolf" ? "werewolf" : "villager";
    while (pool.length < slots) pool.push(base);

    assigned.push(...pool.slice(0, slots));
  }

  shuffle(assigned);

  players.forEach((p, i) => {
    p.role = assigned[i];
    p.alive = true;
    p.revealed = false;
    p.roleState = {};
    if (p.role === "sheriff") {
      p.roleState.shotsLeft = room.settings.sheriffUnlimitedShots ? null : room.settings.sheriffAmmo;
    }
    if (p.role === "sniper") {
      p.roleState.snipeTotalLeft = room.settings.sniperUnlimitedShots ? null : room.settings.sniperTotalShots;
      p.roleState.snipeMeetingLeft = 0;
    }
  });

  room.votes = new Map();
  resetAttackGroups(room);
  room.divines = new Map();
  room.protects = new Map();
  room.shoots = new Map();
  room.gifts = new Map();
  room.divineResults = new Map();
  room.deathLog = [];
  room.voteLog = [];
  room.blackCatQueue = [];
  room.duel = null;

  room.day = 1;
  room.phase = "night";
  room.subPhase = null;
  room.timeLeft = 0;
  if (room.timerInterval) clearInterval(room.timerInterval);
  room.timerInterval = null;

  system(room, `ゲーム開始！ 構成: ${summarizeRoles(assigned)}`);

  // 開始時に各プレイヤーへ役職と味方を個別通知（本人にだけ見える）
  for (const p of players) {
    sendTo(p, { type: "system", text: `あなたの役職は ${ROLE_NAMES[p.role] || p.role} です` });

    const mates = teammatesFor(room, p);
    if (mates && mates.length > 0) {
      const names = mates.map((id) => room.players.get(id)?.name ?? id).join("、");
      sendTo(p, { type: "system", text: `あなたの味方は: ${names} です` });
    }
  }

  if (evaluateEnd(room)) return;

  const madChat = canMadJoinWolfChat(room);
  const wolfChatOpen =
    room.settings.wolfNightChat &&
    (assigned.some((r) => isWolfFactionRole(r)) || (madChat && assigned.some((r) => isMadTypeRole(r))));
  const jackalChatOpen = room.settings.jackalNightChat && assigned.includes("jackal");

  let msg = `第${room.day}夜。`;
  if (room.day === 1 && !room.settings.firstNightAttack) {
    msg += "初日噛みなしの設定です。";
  }
  msg += nightInstruction(room, assigned);
  if (wolfChatOpen) msg += "（人狼会議チャット開放中）";
  if (jackalChatOpen) msg += "（ジャッカル会議チャット開放中）";

  system(room, msg);
  broadcastState(room);
  resolveNightIfReady(room);
}

function checkWin(room) {
  const alive = alivePlayers(room);
  if (alive.length === 0) return "draw";

  const jackals = alive.filter((p) => p.role === "jackal").length;
  if (jackals > 0 && alive.every((p) => p.role === "jackal")) return "jackal";

  const wolves = alive.filter((p) => isWolfFactionRole(p.role)).length;
  if (wolves === 0 && jackals === 0) return "village";

  const others = alive.length - wolves;
  if (wolves >= others) return "werewolf";

  return null;
}

function gameWinnerFromRole(role) {
  if (role === "jackal") return "jackal";
  if (isWolfFactionRole(role)) return "werewolf";
  if (factionOf(role) === "villager") return "village";
  return factionOf(role);
}

function clearDuelTimers(room) {
  if (!room.duel) return;
  if (room.duel.goTimer) clearTimeout(room.duel.goTimer);
  if (room.duel.resultTimer) clearTimeout(room.duel.resultTimer);
  room.duel.goTimer = null;
  room.duel.resultTimer = null;
}

function endGame(room, winner) {
  clearDuelTimers(room);

  room.phase = "end";
  room.winner = winner;
  for (const p of room.players.values()) p.revealed = true;

  let winTitle;
  if (winner === "village") winTitle = "🎉 村陣営の勝利！";
  else if (winner === "werewolf") winTitle = "🐺 人狼陣営の勝利！";
  else if (winner === "jackal") winTitle = "🐾 ジャッカル陣営の勝利！";
  else if (winner === "puppet") winTitle = "🎈 くす玉人形の単独勝利！";
  else if (winner === "draw") winTitle = "⚖️ 引き分け";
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

  if (room.duel && room.duel.winnerId) {
    const w = room.players.get(room.duel.winnerId);
    lines.push("", "■ 反射神経勝負");
    lines.push(`${w?.name ?? room.duel.winnerId}: ${ROLE_NAMES[w?.role] || w?.role || "?"} が勝利（${room.duel.reason || "判定"}）`);
  }

  for (const p of room.players.values()) sendTo(p, { type: "report", text: lines.join("\n") });
  broadcastState(room);
}

function shouldStartDuel(room) {
  if (room.phase === "end" || room.phase === "lobby" || room.phase === "duel") return false;
  if (room.duel?.active) return false;

  const alive = alivePlayers(room);
  if (alive.length !== 2) return false;

  const [a, b] = alive;
  if (!isKillCapable(a.role) || !isKillCapable(b.role)) return false;
  if (factionOf(a.role) === factionOf(b.role)) return false;

  return true;
}

function startDuel(room) {
  clearDuelTimers(room);

  const alive = alivePlayers(room);
  const participants = alive.map((p) => ({ id: p.id, name: p.name, role: p.role }));

  if (room.timerInterval) {
    clearInterval(room.timerInterval);
    room.timerInterval = null;
  }

  room.phase = "duel";
  room.subPhase = null;
  room.timeLeft = 0;

  room.duel = {
    active: true,
    phase: "waiting",
    participants,
    winnerId: null,
    reason: null,
    goTimer: null,
    resultTimer: null,
    goAt: null,
  };

  system(
    room,
    `⚔️ 反射神経勝負: ${participants
      .map((p) => `${p.name}(${ROLE_NAMES[p.role] || p.role})`)
      .join(" VS ")}`
  );
  system(room, "GOが出るまで待ってください。GOより先に押すと負けです。");
  broadcastState(room);

  const delay = 1500 + randomInt(0, 3501); // 1.5秒〜5秒

  room.duel.goTimer = setTimeout(() => {
    if (!room.duel?.active || room.duel.phase !== "waiting") return;

    room.duel.phase = "go";
    room.duel.goAt = Date.now();
    system(room, "🟢 GO!");
    broadcastState(room);

    room.duel.resultTimer = setTimeout(() => {
      if (!room.duel?.active || room.duel.phase !== "go") return;

      const aliveParticipants = room.duel.participants
        .map((x) => room.players.get(x.id))
        .filter((q) => q && q.alive);

      if (aliveParticipants.length === 1) {
        declareDuelWinner(room, aliveParticipants[0].id, "タイムアウト（相手が反応しなかった）");
      } else if (aliveParticipants.length === 0) {
        room.duel.active = false;
        room.duel.phase = "finished";
        endGame(room, "draw");
      } else {
        const winner = aliveParticipants[randomInt(0, aliveParticipants.length)];
        declareDuelWinner(room, winner.id, "タイムアウトによるランダム判定");
      }
    }, 10000);
  }, delay);
}

function declareDuelWinner(room, winnerId, reason) {
  if (!room.duel?.active) return;

  clearDuelTimers(room);

  const winner = room.players.get(winnerId);
  if (!winner) {
    room.duel.active = false;
    room.duel.phase = "finished";
    endGame(room, "draw");
    return;
  }

  room.duel.active = false;
  room.duel.phase = "finished";
  room.duel.winnerId = winnerId;
  room.duel.reason = reason;

  system(room, `⚔️ ${winner.name}(${ROLE_NAMES[winner.role] || winner.role}) が勝利！ (${reason})`);
  endGame(room, gameWinnerFromRole(winner.role));
}

function evaluateEnd(room) {
  if (room.phase === "end") return true;
  if (room.phase === "duel") return true;
  if (room.phase === "lobby") return false;

  if (shouldStartDuel(room)) {
    startDuel(room);
    return true;
  }

  const w = checkWin(room);
  if (!w) return false;

  endGame(room, w);
  return true;
}

function killPlayer(room, p, when, cause, opts = {}) {
  if (!p.alive) return;
  const canDrag = opts.canDrag !== false;

  p.alive = false;
  room.deathLog.push({ day: room.day, when, name: p.name, role: p.role, cause });

  if (p.role === "blackcat" && canDrag) {
    room.blackCatQueue.push(p);
  }
}

function blackCatCandidates(room, dead) {
  const avoid = room.settings.blackCatAvoidTeam;
  return alivePlayers(room).filter((q) => {
    if (!avoid) return true;
    if (isWolfFactionRole(q.role)) return false;
    if (room.settings.wolvesSeeMad && isMadTypeRole(q.role)) return false;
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

    killPlayer(room, victim, room.phase === "day" ? "日" : "夜", "黒猫に道連れされた", {
      canDrag: !!room.settings.blackCatChain,
    });
  }
}

function sheriffShotOutcome(room, sheriff, target) {
  const tf = factionOf(target.role);
  const deathBoth = room.settings.sheriffDeathMode === "both";

  if (tf === "wolf") {
    return {
      sheriffDies: false,
      targetDies: true,
      sheriffCause: null,
      targetCause: "保安官に撃たれた",
    };
  }

  if (tf === "villager") {
    if (isMadTypeRole(target.role)) {
      if (room.settings.sheriffCanShootMadman) {
        return {
          sheriffDies: false,
          targetDies: true,
          sheriffCause: null,
          targetCause: "保安官に撃たれた",
        };
      } else {
        return {
          sheriffDies: true,
          targetDies: deathBoth,
          sheriffCause: "狂人系役職を撃ち誤って死亡",
          targetCause: "保安官に撃たれた",
        };
      }
    }

    return {
      sheriffDies: true,
      targetDies: deathBoth,
      sheriffCause: "村人陣営を撃ち誤って死亡",
      targetCause: "保安官に撃たれた",
    };
  }

  const mode = room.settings.sheriffThirdMode;

  if (mode === "lethalOnly") {
    if (hasLethalAbility(target.role)) {
      return {
        sheriffDies: false,
        targetDies: true,
        sheriffCause: null,
        targetCause: "保安官に撃たれた",
      };
    } else {
      return {
        sheriffDies: true,
        targetDies: deathBoth,
        sheriffCause: "非殺傷の第三陣営を撃ち誤って死亡",
        targetCause: "保安官に撃たれた",
      };
    }
  }

  if (mode === "shootable") {
    return {
      sheriffDies: false,
      targetDies: true,
      sheriffCause: null,
      targetCause: "保安官に撃たれた",
    };
  }

  return {
    sheriffDies: true,
    targetDies: deathBoth,
    sheriffCause: "第三陣営を撃ち誤って死亡",
    targetCause: "保安官に撃たれた",
  };
}

function resolveNightIfReady(room) {
  if (room.phase !== "night") return;

  const firstNightNoAttack = room.day === 1 && !room.settings.firstNightAttack;
  const alive = alivePlayers(room);

  // 準備判定
  for (const p of alive) {
    const kind = ROLE_DEFS[p.role]?.night;
    if (!kind) continue;

    if (kind === "wolf-attack") {
      if (firstNightNoAttack) continue;

      const key = attackGroupKeyForRole(p.role);
      const group = key ? room.attack?.[key] : null;
      if (!group?.decision) return;
      if (group.decision.type === "target" && group.decision.targetId == null) return;
      if (!group.agreed.has(p.id)) return;
    } else if (kind === "divine") {
      if (!room.divines.has(p.id)) return;
    } else if (kind === "protect") {
      if (!room.protects.has(p.id)) return;
    } else if (kind === "shoot") {
      if (!room.shoots.has(p.id)) {
        if (!room.settings.sheriffUnlimitedShots && (p.roleState.shotsLeft ?? 0) <= 0) {
          room.shoots.set(p.id, "skip");
        } else {
          return;
        }
      }
    } else if (kind === "gift") {
      if (!room.gifts.has(p.id)) return;
    }
  }

  // 護衛
  const protectedIds = new Set();
  for (const p of alive) {
    if (ROLE_DEFS[p.role]?.night === "protect" && room.protects.has(p.id)) {
      protectedIds.add(room.protects.get(p.id));
    }
  }

  const nightDeaths = new Map();

  // 襲撃（人狼陣営・ジャッカル陣営を別グループで処理）
  if (!firstNightNoAttack && room.attack) {
    const protectedMsg = new Set();

    for (const key of Object.keys(room.attack)) {
      const group = room.attack[key];
      if (!group?.decision || group.decision.type !== "target") continue;

      const attackers = aliveAttackersInGroup(room, key);
      if (attackers.length === 0) continue;

      const targetId = group.decision.targetId;
      const target = room.players.get(targetId);
      if (!target || !target.alive) continue;

      if (protectedIds.has(targetId)) {
        if (!protectedMsg.has(targetId)) {
          const label = key === "third" ? "ジャッカル" : "人狼";
          system(room, `🛡 護衛により ${target.name} は${label}の襲撃から守られた。`);
          protectedMsg.add(targetId);
        }
      } else {
        nightDeaths.set(targetId, "襲撃で死亡");
      }
    }
  }

  // 占い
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

  // 保安官の発砲
  for (const p of alive) {
    if (ROLE_DEFS[p.role]?.night !== "shoot") continue;

    const shot = room.shoots.get(p.id);
    if (!shot || shot === "skip") continue;

    if (!room.settings.sheriffUnlimitedShots) {
      p.roleState.shotsLeft = Math.max(0, (p.roleState.shotsLeft ?? room.settings.sheriffAmmo) - 1);
    }

    const target = room.players.get(shot);
    if (!target || !target.alive) continue;

    const outcome = sheriffShotOutcome(room, p, target);

    if (outcome.sheriffDies) {
      nightDeaths.set(p.id, outcome.sheriffCause || "保安官の誤射で死亡");
    }
    if (outcome.targetDies) {
      nightDeaths.set(target.id, outcome.targetCause || "保安官に撃たれた");
    }
  }

  // サンタ / ブラックサンタのプレゼント（役職変化・自滅判定）
  for (const p of alive) {
    if (ROLE_DEFS[p.role]?.night !== "gift") continue;

    const g = room.gifts.get(p.id);
    if (!g || g === "skip") continue;

    const target = room.players.get(g);
    if (!target || !target.alive || target.id === p.id) continue;

    const isBlack = p.role === "bsanta";
    const thirdMode = isBlack ? room.settings.bsantaThirdMode : room.settings.santaThirdMode;

    // 許可範囲: サンタ=村人陣営+設定第三 / ブラックサンタ=人狼陣営+設定第三
    const tf = factionOf(target.role);
    let allowed = true;
    if (isBlack) {
      if (tf === "villager") allowed = false;
    } else {
      if (tf === "wolf") allowed = false;
    }
    if (allowed && tf === "third") {
      if (thirdMode === "none") allowed = false;
      else if (thirdMode === "nonLethal") allowed = !hasLethalAbility(target.role);
    }

    if (!allowed) {
      // 公開メッセージは出さない。死亡者としてのみ扱われる。本人にだけ通知。
      nightDeaths.set(p.id, isBlack ? "ブラックサンタがプレゼントの配り先を誤って自滅" : "サンタがプレゼントの配り先を誤って自滅");
      sendTo(p, {
        type: "system",
        text: isBlack
          ? "🖤 あなたは黒いプレゼントの配り先を誤り、自滅した。"
          : "🎅 あなたはプレゼントの配り先を誤り、自滅した。",
      });
      continue;
    }

    const reveal = isBlack ? room.settings.bsantaRevealRecipient : room.settings.santaRevealRecipient;
    if (reveal) {
      system(room, isBlack
        ? `🖤 ${target.name} の枕元に黒いプレゼントが届いた。`
        : `🎁 ${target.name} の枕元にプレゼントが届いた。`);
    }
    sendTo(p, {
      type: "system",
      text: `${target.name} に${isBlack ? "黒いプレゼント" : "プレゼント"}を配った。（何が起きたかは受け取った本人しか知らない）`,
    });

    // 役職配分と同じ方式: 各確率を独立ロール、通った中からランダム1つ
    const table = [];
    let includeExtra = false;
    if (isBlack) {
      if (randomInt(0, 100) < room.settings.bsantaBlackcatChance) table.push("blackcat");
      if (randomInt(0, 100) < room.settings.bsantaSniperChance) table.push("sniper");
      includeExtra = room.settings.bsantaIncludeWerewolf;
      if (includeExtra && randomInt(0, 100) < room.settings.bsantaWerewolfChance) table.push("werewolf");
    } else {
      if (randomInt(0, 100) < room.settings.santaSheriffChance) table.push("sheriff");
      if (randomInt(0, 100) < room.settings.santaMayorChance) table.push("mayor");
      if (randomInt(0, 100) < room.settings.santaMadmanChance) table.push("madman");
      includeExtra = room.settings.santaIncludeVillager;
      if (includeExtra && randomInt(0, 100) < room.settings.santaVillagerChance) table.push("villager");
    }

    let newRole = null;
    if (table.length > 0) {
      newRole = table[randomInt(0, table.length)];
    } else if (!includeExtra) {
      // 追加枠 inclusion OFF のときはハズレなし: 確率比で重み付け再抽選
      const weights = isBlack
        ? [
            ["blackcat", Math.max(0, room.settings.bsantaBlackcatChance)],
            ["sniper", Math.max(0, room.settings.bsantaSniperChance)],
          ]
        : [
            ["sheriff", Math.max(0, room.settings.santaSheriffChance)],
            ["mayor", Math.max(0, room.settings.santaMayorChance)],
            ["madman", Math.max(0, room.settings.santaMadmanChance)],
          ];
      const total = weights.reduce((s, w) => s + w[1], 0);
      if (total > 0) {
        let roll = randomInt(0, total);
        for (const [role, w] of weights) {
          if (roll < w) {
            newRole = role;
            break;
          }
          roll -= w;
        }
      }
    }

    if (newRole === null) {
      sendTo(target, {
        type: "system",
        text: isBlack
          ? "🖤 黒いプレゼントを受け取った…が、中身はハズレのようだ。"
          : "🎁 プレゼントを受け取った…が、中身はハズレのようだ。",
      });
      continue;
    }

    target.role = newRole;
    target.roleState = {};
    if (newRole === "sheriff") {
      target.roleState.shotsLeft = room.settings.sheriffUnlimitedShots ? null : room.settings.sheriffAmmo;
    }
    sendTo(target, {
      type: "system",
      text: `${isBlack ? "🖤" : "🎁"} プレゼントを受け取った: あなたは今後 ${ROLE_NAMES[newRole]} だ！`,
    });
  }

  // 死亡適用
  const deathLogStart = room.deathLog.length;
  for (const [id, cause] of nightDeaths) {
    const p = room.players.get(id);
    if (p && p.alive) killPlayer(room, p, "夜", cause);
  }

  processBlackCatQueue(room);

  const nightDeathLogs = room.deathLog.slice(deathLogStart);

  if (evaluateEnd(room)) return;

  room.phase = "day";
  room.subPhase = "discuss";
  room.timeLeft = room.settings.discussTime;
  room.votes = new Map();

  resetSnipeMeetings(room);

  if (nightDeathLogs.length) {
    const names = nightDeathLogs.map((d) => d.name);
    let msg = `朝になりました。昨夜は ${names.join("、")} が死亡しました。`;
    if (room.settings.revealVictim) {
      const roles = nightDeathLogs.map((d) => `${d.name}=${ROLE_NAMES[d.role] || d.role}`);
      msg += ` 役職: ${roles.join(", ")}`;
    }
    system(room, msg);
  } else {
    system(room, "朝になりました。昨夜は平和な夜でした。");
  }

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
        system(
          room,
          `議論時間終了。投票時間 (${room.settings.voteTime}秒) に移ります。投票してください。` +
            (room.settings.allowVoteChange ? "（投票は変更できます）" : "（一度投票すると変更できません）")
        );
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

  // メイヤーの票は重み付きで集計
  for (const q of alive) {
    const t = room.votes.get(q.id);
    if (t) counts.set(t, (counts.get(t) ?? 0) + voteWeightOf(room, q));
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

  if (executedPuppet) {
    endGame(room, "puppet");
    return;
  }

  processBlackCatQueue(room);

  if (evaluateEnd(room)) return;

  room.day += 1;
  room.phase = "night";
  room.subPhase = null;
  room.timeLeft = 0;
  room.votes = new Map();
  resetAttackGroups(room);
  room.divines = new Map();
  room.protects = new Map();
  room.shoots = new Map();
  room.gifts = new Map();

  const roles = alivePlayers(room).map((p) => p.role);
  const madChat = canMadJoinWolfChat(room);
  const wolfChatOpen =
    room.settings.wolfNightChat &&
    (aliveWolfFaction(room).length > 0 || (madChat && aliveMadmen(room).length > 0));
  const jackalChatOpen = room.settings.jackalNightChat && aliveJackals(room).length > 0;

  let msg = `第${room.day}夜。`;
  msg += nightInstruction(room, roles);
  if (wolfChatOpen) msg += "（人狼会議チャット開放中）";
  if (jackalChatOpen) msg += "（ジャッカル会議チャット開放中）";

  system(room, msg);
  broadcastState(room);
  resolveNightIfReady(room);
}

function vote(room, p, targetId) {
  if (room.phase !== "day" || room.subPhase !== "vote" || !p.alive) return;

  // 投票ロックチェック
  if (!room.settings.allowVoteChange && room.votes.has(p.id)) {
    return sendTo(p, { type: "error", message: "投票はすでに変更できません" });
  }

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

  if (kind === "shoot") {
    if (targetId === "skip") {
      room.shoots.set(p.id, "skip");
      broadcastState(room);
      resolveNightIfReady(room);
      return;
    }

    if (!room.settings.sheriffUnlimitedShots && (p.roleState.shotsLeft ?? room.settings.sheriffAmmo) <= 0) {
      return sendTo(p, { type: "error", message: "弾切れです" });
    }

    const target = room.players.get(targetId);
    if (!target || !target.alive || target.id === p.id) return;

    room.shoots.set(p.id, targetId);
    broadcastState(room);
    resolveNightIfReady(room);
    return;
  }

  if (kind === "gift") {
    if (targetId === "skip") {
      room.gifts.set(p.id, "skip");
      broadcastState(room);
      resolveNightIfReady(room);
      return;
    }
    const giftTarget = room.players.get(targetId);
    if (!giftTarget || !giftTarget.alive || giftTarget.id === p.id) return;
    room.gifts.set(p.id, targetId);
    broadcastState(room);
    resolveNightIfReady(room);
    return;
  }

  const target = room.players.get(targetId);
  if (!target || !target.alive || target.id === p.id) return;

  if (kind === "wolf-attack") {
    if (room.day === 1 && !room.settings.firstNightAttack) {
      return sendTo(p, { type: "error", message: "初日噛みなしの設定です" });
    }

    const mates = teammatesFor(room, p);
    if (mates?.includes(target.id)) {
      return sendTo(p, { type: "error", message: "仲間は襲撃できません" });
    }

    if (!canAttackTarget(p.role, target.role)) {
      return sendTo(p, { type: "error", message: "その相手は襲撃できません" });
    }

    const group = getAttackGroup(room, p.role);
    if (!group) return sendTo(p, { type: "error", message: "襲撃グループが見つかりません" });

    group.decision = { type: "target", targetId };
    group.agreed.clear();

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

function skipAttack(room, p) {
  if (room.phase !== "night" || !p.alive) return;

  const def = ROLE_DEFS[p.role];
  if (!def || def.night !== "wolf-attack") return;

  const key = attackGroupKeyForRole(p.role);
  const cfg = ATTACK_GROUP_CONFIG[key];
  if (!cfg?.allowSkip) {
    return sendTo(p, { type: "error", message: "この陣営は襲撃しないを選べません" });
  }

  const group = getAttackGroup(room, p.role);
  if (!group) return sendTo(p, { type: "error", message: "襲撃グループが見つかりません" });

  group.decision = { type: "skip" };
  group.agreed.clear();

  broadcastState(room);
  resolveNightIfReady(room);
}

function confirmAttack(room, p) {
  if (room.phase !== "night" || !p.alive) return;

  const def = ROLE_DEFS[p.role];
  if (!def || def.night !== "wolf-attack") return;

  const group = getAttackGroup(room, p.role);
  if (!group) return sendTo(p, { type: "error", message: "襲撃グループが見つかりません" });

  if (!group.decision) {
    return sendTo(p, { type: "error", message: "まず襲撃先または襲撃しないを選んでください" });
  }

  if (group.decision.type === "target") {
    const target = room.players.get(group.decision.targetId);
    if (!target || !target.alive || target.id === p.id) {
      group.decision = null;
      group.agreed.clear();
      broadcastState(room);
      return sendTo(p, { type: "error", message: "襲撃先が無効です" });
    }
  }

  group.agreed.add(p.id);
  broadcastState(room);
  resolveNightIfReady(room);
}

function snipeAction(room, p, targetId, guessedRole) {
  if (room.phase !== "day" || !p.alive) return;
  if (room.subPhase !== "discuss" && room.subPhase !== "vote") return;
  if (p.role !== "sniper") return;

  const target = room.players.get(targetId);
  if (!target || !target.alive || target.id === p.id) {
    return sendTo(p, { type: "error", message: "狙撃先が無効です" });
  }

  if (!room.settings.sniperUnlimitedShots) {
    if ((p.roleState.snipeMeetingLeft ?? 0) <= 0) {
      return sendTo(p, { type: "error", message: "この会議での狙撃弾がありません" });
    }
    if ((p.roleState.snipeTotalLeft ?? 0) <= 0) {
      return sendTo(p, { type: "error", message: "狙撃の合計弾がありません" });
    }
  }

  if (room.settings.sniperNoTeammates) {
    const mates = teammatesFor(room, p);
    if (mates?.includes(target.id)) {
      return sendTo(p, { type: "error", message: "仲間は狙撃できません" });
    }
  }

  const guessedDef = ROLE_DEFS[guessedRole];
  if (!guessedDef || !guessedDef.implemented) {
    return sendTo(p, { type: "error", message: "無効な役職を指定しました" });
  }

  // 弾を消費（試行した時点で消費）
  if (!room.settings.sniperUnlimitedShots) {
    p.roleState.snipeMeetingLeft = Math.max(0, (p.roleState.snipeMeetingLeft ?? 0) - 1);
    p.roleState.snipeTotalLeft = Math.max(0, (p.roleState.snipeTotalLeft ?? 0) - 1);
  }

  const hit = target.role === guessedRole;
  const deadNames = [];

  if (hit) {
    killPlayer(room, target, "日", `狙撃手 ${p.name} に狙撃された`);
    deadNames.push(target.name);
    sendTo(p, {
      type: "system",
      text: `🎯 ${target.name} を ${ROLE_NAMES[guessedRole]} と推測して狙撃した。命中した。`,
    });
  } else {
    killPlayer(room, p, "日", "狙撃を外して死亡");
    deadNames.push(p.name);
    sendTo(p, {
      type: "system",
      text: `🎯 ${target.name} を ${ROLE_NAMES[guessedRole]} と推測して狙撃した。外れた。自分は死亡した。`,
    });
  }

  processBlackCatQueue(room);

  if (deadNames.length) {
    system(room, `☠ 会議中に ${deadNames.join("、")} が死亡した。`);

    // 投票のリセット
    if (room.subPhase === "vote") {
      room.votes.clear();
      system(room, "🗳️ 死亡が発生したため、全員の投票がリセットされました。再度投票してください。");

      if (room.timerInterval) {
        clearInterval(room.timerInterval);
        room.timerInterval = null;
      }
      if (room.timeLeft < 10) {
        room.timeLeft = 10;
      }
      startTimer(room);
    }
  }

  if (evaluateEnd(room)) return;

  broadcastState(room);
}

function handleDuelDisconnect(room, p, kind) {
  if (room.phase !== "duel") return false;
  if (!room.duel?.active) return false;

  const isParticipant = room.duel.participants.some((x) => x.id === p.id);
  if (!isParticipant) return false;

  if (p.alive) {
    killPlayer(room, p, "デュエル", kind === "leave" ? "退出した" : "切断した", { canDrag: false });
  }

  const aliveParticipants = room.duel.participants
    .map((x) => room.players.get(x.id))
    .filter((q) => q && q.alive);

  if (aliveParticipants.length === 1) {
    declareDuelWinner(room, aliveParticipants[0].id, "相手が退出/切断した");
  } else if (aliveParticipants.length === 0) {
    clearDuelTimers(room);
    room.duel.active = false;
    room.duel.phase = "finished";
    endGame(room, "draw");
  } else {
    broadcastState(room);
  }

  return true;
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

  if (room.phase === "duel") {
    if (handleDuelDisconnect(room, p, kind)) return;

    const connected = [...room.players.values()].some((q) => q.ws);
    if (!connected) {
      clearDuelTimers(room);
      rooms.delete(room.code);
      return;
    }
    broadcastState(room);
    return;
  }

  reassignHostIfNeeded(room, p.id);

  if (p.alive) {
    p.revealed = false;

    killPlayer(
      room,
      p,
      room.phase === "day" ? "日" : "夜",
      kind === "leave" ? "退出で死亡" : "切断で死亡",
      { canDrag: false }
    );

    room.votes.delete(p.id);
    if (room.attack) {
      for (const g of Object.values(room.attack)) g.agreed.delete(p.id);
    }
    room.divines.delete(p.id);
    room.protects.delete(p.id);
    room.shoots.delete(p.id);
    room.gifts.delete(p.id);

    system(
      room,
      kind === "leave"
        ? `${p.name} が退出しました。死亡扱いとします`
        : `${p.name} が切断しました。死亡扱いとします`
    );

    processBlackCatQueue(room);

    if (evaluateEnd(room)) return;

    if (room.phase === "day") {
      broadcastState(room);

      if (room.subPhase === "vote") {
        const aliveCount = alivePlayers(room).length;
        if (aliveCount > 0 && room.votes.size >= aliveCount) {
          if (room.timerInterval) {
            clearInterval(room.timerInterval);
            room.timerInterval = null;
          }
          setTimeout(() => processVoteResult(room), 500);
        }
      }
    } else {
      resolveNightIfReady(room);
    }
  }

  const connected = [...room.players.values()].some((q) => q.ws);
  if (!connected) {
    clearDuelTimers(room);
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
          jackalNightChat: false,
          madSeesWolves: false,
          wolvesSeeMad: false,
          madJoinsWolfChat: false,
          blackCatAvoidTeam: true,
          blackCatChain: false,
          sheriffUnlimitedShots: true,
          sheriffAmmo: 3,
          sheriffThirdMode: "lethalOnly",
          sheriffDeathMode: "sheriffOnly",
          sheriffCanShootMadman: false,
          sniperUnlimitedShots: false,
          sniperShotsPerMeeting: 1,
          sniperTotalShots: 3,
          sniperNoTeammates: true,
          allowVoteChange: false,
          mayorVotes: 2,
          santaIncludeVillager: true,
          santaRevealRecipient: true,
          santaSheriffChance: 30,
          santaMayorChance: 30,
          santaMadmanChance: 20,
          santaVillagerChance: 20,
          santaThirdMode: "none",
          bsantaIncludeWerewolf: true,
          bsantaRevealRecipient: true,
          bsantaBlackcatChance: 40,
          bsantaSniperChance: 40,
          bsantaWerewolfChance: 20,
          bsantaThirdMode: "none",
          seerResultMode: "bw",
          discussTime: 60,
          voteTime: 120,
          factionSlots: { wolf: 1, villager: 3, third: 0 },
          roles: {
            werewolf: { count: 1, chance: 100 },
            blackcat: { count: 0, chance: 100 },
            sniper: { count: 0, chance: 100 },
            seer: { count: 1, chance: 100 },
            madman: { count: 1, chance: 100 },
            sheriff: { count: 0, chance: 100 },
            mayor: { count: 0, chance: 100 },
            santa: { count: 0, chance: 100 },
            bsanta: { count: 0, chance: 100 },
            hunter: { count: 0, chance: 0 },
            medium: { count: 0, chance: 0 },
            knight: { count: 0, chance: 0 },
            wolfboy: { count: 0, chance: 0 },
            bigwolf: { count: 0, chance: 0 },
            jackal: { count: 0, chance: 100 },
            fox: { count: 0, chance: 0 },
            lovers: { count: 0, chance: 0 },
            puppet: { count: 0, chance: 0 },
            villager: { count: 10, chance: 100 },
          },
        },
        players: new Map(),
        votes: new Map(),
        attack: {
          wolf: { decision: null, agreed: new Set() },
          third: { decision: null, agreed: new Set() },
        },
        divines: new Map(),
        protects: new Map(),
        shoots: new Map(),
        gifts: new Map(),
        divineResults: new Map(),
        deathLog: [],
        voteLog: [],
        blackCatQueue: [],
        duel: null,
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
      if (p) finalizeDisconnect(room, p, "leave");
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
        "jackalNightChat",
        "madSeesWolves",
        "wolvesSeeMad",
        "madJoinsWolfChat",
        "blackCatAvoidTeam",
        "blackCatChain",
        "sheriffUnlimitedShots",
        "sheriffCanShootMadman",
        "sniperUnlimitedShots",
        "sniperNoTeammates",
        "allowVoteChange",
        "santaIncludeVillager",
        "santaRevealRecipient",
        "bsantaIncludeWerewolf",
        "bsantaRevealRecipient",
      ];
      for (const k of boolKeys) {
        if (typeof msg[k] === "boolean") s[k] = msg[k];
      }

      if (!(s.madSeesWolves && s.wolvesSeeMad)) {
        s.madJoinsWolfChat = false;
      }

      if (DIVINE_MODES.includes(msg.seerResultMode)) s.seerResultMode = msg.seerResultMode;
      if (SHERIFF_THIRD_MODES.includes(msg.sheriffThirdMode)) s.sheriffThirdMode = msg.sheriffThirdMode;
      if (SANTA_THIRD_MODES.includes(msg.santaThirdMode)) s.santaThirdMode = msg.santaThirdMode;
      if (SANTA_THIRD_MODES.includes(msg.bsantaThirdMode)) s.bsantaThirdMode = msg.bsantaThirdMode;

      if (msg.sheriffDeathMode === "targetOnly") {
        s.sheriffDeathMode = "sheriffOnly";
      } else if (SHERIFF_DEATH_MODES.includes(msg.sheriffDeathMode)) {
        s.sheriffDeathMode = msg.sheriffDeathMode;
      }

      if (Number.isInteger(msg.discussTime)) s.discussTime = Math.min(Math.max(0, msg.discussTime), 120);
      if (Number.isInteger(msg.voteTime)) s.voteTime = Math.min(Math.max(0, msg.voteTime), 300);
      if (Number.isInteger(msg.sheriffAmmo)) s.sheriffAmmo = Math.min(Math.max(0, msg.sheriffAmmo), MAX_ROLE_COUNT);
      if (Number.isInteger(msg.sniperShotsPerMeeting)) {
        s.sniperShotsPerMeeting = Math.min(Math.max(0, msg.sniperShotsPerMeeting), MAX_ROLE_COUNT);
      }
      if (Number.isInteger(msg.sniperTotalShots)) {
        s.sniperTotalShots = Math.min(Math.max(0, msg.sniperTotalShots), MAX_ROLE_COUNT);
      }
      if (Number.isInteger(msg.mayorVotes)) {
        s.mayorVotes = Math.min(Math.max(1, msg.mayorVotes), 5);
      }
      for (const k of [
        "santaSheriffChance", "santaMayorChance", "santaMadmanChance", "santaVillagerChance",
        "bsantaBlackcatChance", "bsantaSniperChance", "bsantaWerewolfChance",
      ]) {
        if (Number.isInteger(msg[k])) s[k] = Math.min(Math.max(0, msg[k]), 100);
      }

      if (Number.isInteger(msg.wolfSlots)) s.factionSlots.wolf = Math.min(Math.max(0, msg.wolfSlots), MAX_PLAYERS);
      if (Number.isInteger(msg.villagerSlots)) s.factionSlots.villager = Math.min(Math.max(0, msg.villagerSlots), MAX_PLAYERS);
      if (Number.isInteger(msg.thirdSlots)) s.factionSlots.third = Math.min(Math.max(0, msg.thirdSlots), MAX_PLAYERS);

      const roleMap = {};
      for (const id of Object.keys(ROLE_DEFS)) {
        roleMap[`${id}Count`] = id;
        roleMap[`${id}Chance`] = id;
      }
      Object.assign(roleMap, {
        wolfCount: "werewolf",
        wolfChance: "werewolf",
        blackCatCount: "blackcat",
        blackCatChance: "blackcat",
      });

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
      clearDuelTimers(room);

      for (const [id, p] of [...room.players]) {
        if (!p.ws) room.players.delete(id);
      }

      room.phase = "lobby";
      room.day = 0;
      room.winner = null;
      room.subPhase = null;
      room.timeLeft = 0;
      room.votes = new Map();
      resetAttackGroups(room);
      room.divines = new Map();
      room.protects = new Map();
      room.shoots = new Map();
      room.gifts = new Map();
      room.divineResults = new Map();
      room.deathLog = [];
      room.voteLog = [];
      room.blackCatQueue = [];
      room.duel = null;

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

    if (msg.type === "duelClick") {
      if (!room.duel?.active) return;
      if (!me.alive) return;
      if (!room.duel.participants.some((x) => x.id === me.id)) return;

      if (room.duel.phase === "waiting") {
        const other = room.duel.participants.find((x) => x.id !== me.id);
        const otherPlayer = other ? room.players.get(other.id) : null;

        if (otherPlayer && otherPlayer.alive) {
          declareDuelWinner(room, otherPlayer.id, `${me.name} がGO前に押した`);
        } else {
          declareDuelWinner(room, me.id, "相手が死亡/切断していたため勝利");
        }
        return;
      }

      if (room.duel.phase === "go") {
        declareDuelWinner(room, me.id, `${me.name} がGO後に最速でクリックした`);
        return;
      }

      return;
    }

    if (msg.type === "chat") {
      const text = String(msg.text ?? "").slice(0, 300);
      if (!text.trim()) return;

      const isNight = room.phase === "night";
      const isDayOrLobby = room.phase === "lobby" || room.phase === "day";

      if (isNight) {
        const madChat = canMadJoinWolfChat(room);
        const senderWolf = me.alive && isWolfFactionRole(me.role);
        const senderMad = madChat && me.alive && isMadTypeRole(me.role);
        const senderJackal = me.alive && me.role === "jackal";

        if ((senderWolf || senderMad) && room.settings.wolfNightChat) {
          const recipients = [...room.players.values()].filter((q) => {
            if (!q.alive) return true;
            if (isWolfFactionRole(q.role)) return true;
            if (isMadTypeRole(q.role)) return madChat;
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
              isJackalNight: false,
            });
          }
          return;
        }

        if (senderJackal && room.settings.jackalNightChat) {
          const recipients = [...room.players.values()].filter((q) => {
            if (!q.alive) return true;
            if (q.role === "jackal") return true;
            return false;
          });

          for (const q of recipients) {
            sendTo(q, {
              type: "chat",
              name: me.name,
              text,
              role: null,
              isGhost: false,
              isWolfNight: false,
              isJackalNight: true,
            });
          }
          return;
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
          isJackalNight: false,
        });
      }
      return;
    }

    if (msg.type === "vote") vote(room, me, String(msg.targetId ?? ""));
    if (msg.type === "attack") nightAction(room, me, "wolf-attack", String(msg.targetId ?? ""));
    if (msg.type === "skipAttack") skipAttack(room, me);
    if (msg.type === "confirmAttack" || msg.type === "confirmWolfTarget") confirmAttack(room, me);
    if (msg.type === "divine") nightAction(room, me, "divine", String(msg.targetId ?? ""));
    if (msg.type === "protect") nightAction(room, me, "protect", String(msg.targetId ?? ""));
    if (msg.type === "shoot") nightAction(room, me, "shoot", String(msg.targetId ?? ""));
    if (msg.type === "gift") nightAction(room, me, "gift", String(msg.targetId ?? ""));
    if (msg.type === "snipe") snipeAction(room, me, String(msg.targetId ?? ""), String(msg.guessedRole ?? ""));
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
