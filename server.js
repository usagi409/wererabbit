import { WebSocketServer } from "ws";
import http from "http";

// ===================================================================
// サーバー起動 & WebSocket設定
// ===================================================================
const PORT = process.env.PORT || 8080;

// ★ CORS対策を含むHTTPサーバー作成
const server = http.createServer((req, res) => {
  // すべてのオリジンからのアクセスを許可
  res.setHeader("Access-Control-Allow-Origin", "*");
  res.setHeader("Access-Control-Allow-Methods", "GET, POST, OPTIONS");
  res.setHeader("Access-Control-Allow-Headers", "Content-Type");

  // プリフライト要求(OPTIONS)への対応
  if (req.method === 'OPTIONS') {
    res.writeHead(204);
    return res.end();
  }

  res.writeHead(200, { "Content-Type": "text/plain" });
  res.end("Werewolf Server Running\n");
});

const wss = new WebSocketServer({ server });

console.log(`WebSocket server started on port ${PORT}`);

// ...以降のコードは変更なし...

// ===================================================================
// 定数・データ定義
// ===================================================================

const MAX_ROOMS = 50;
const ROOM_TIMEOUT_MS = 60 * 60 * 1000; // 1時間で未使用部屋を掃除

// --- 役職定義 ---
const ROLES = {
  werewolf: { faction: "wolf", name: "人狼", night: "wolf-attack" },
  blackcat: { faction: "wolf", name: "黒猫", night: "wolf-attack" },
  sniper: { faction: "wolf", name: "狙撃手", night: "wolf-attack", day: "snipe" },
  wolfboy: { faction: "wolf", name: "人狼少年", night: "wolf-attack" },
  bigwolf: { faction: "wolf", name: "大狼", night: "wolf-attack" },

  villager: { faction: "villager", name: "村人", night: null },
  seer: { faction: "villager", name: "占い師", night: "divine" },
  madman: { faction: "villager", name: "狂人", night: null },
  sheriff: { faction: "villager", name: "保安官", night: "shoot" },
  hunter: { faction: "villager", name: "狩人", night: "protect" },
  medium: { faction: "villager", name: "霊媒師", night: null },
  knight: { faction: "villager", name: "騎士", night: "kill-once" },
  
  // ★ NEW: メイヤー追加
  mayor: { faction: "villager", name: "メイヤー", night: null }, 

  jackal: { faction: "third", name: "ジャッカル", night: "wolf-attack" },
  fox: { faction: "third", name: "妖狐", night: null },
  lovers: { faction: "third", name: "恋人", night: null },
  puppet: { faction: "third", name: "くす玉人形", night: null },
};

const FACTIONS = {
  wolf: ["werewolf", "blackcat", "sniper", "wolfboy", "bigwolf"],
  third: ["jackal", "fox", "lovers", "puppet"],
  villager: ["villager", "seer", "madman", "sheriff", "hunter", "medium", "knight", "mayor"], // ★ NEW: mayor追加
};

// --- デフォルト設定 ---
function getDefaultSettings() {
  return {
    firstNightAttack: true,
    wolfNightChat: false,
    anonVote: true,
    revealExecuted: false,
    revealVictim: false,
    allowVoteChange: false,
    
    discussTime: 60,
    voteTime: 120,
    
    factionSlots: {
      wolf: 1,
      villager: 2,
      third: 0,
    },

    roles: {
      werewolf: { count: 1, chance: 100 },
      blackcat: { count: 0, chance: 100 },
      sniper: { count: 0, chance: 100 },
      villager: { count: 0, chance: 0 }, // 自動計算用なので意味なし
      seer: { count: 1, chance: 100 },
      madman: { count: 0, chance: 100 },
      sheriff: { count: 0, chance: 100 },
      hunter: { count: 0, chance: 0 },
      medium: { count: 0, chance: 0 },
      knight: { count: 0, chance: 0 },
      
      // ★ NEW: メイヤーの設定追加
      mayor: { count: 0, chance: 100 }, 
      
      jackal: { count: 0, chance: 100 },
      fox: { count: 0, chance: 0 },
      lovers: { count: 0, chance: 0 },
      puppet: { count: 0, chance: 0 },
    },

    // ★ NEW: メイヤー固有設定
    mayorVotes: 2, // デフォルト2票
    
    // その他既存設定
    seerResultMode: "faction", // faction | role | bw
    sheriffCanShootMadman: false,
    sheriffUnlimitedShots: false,
    sheriffAmmo: 1,
    sheriffThirdMode: "lethalOnly", // lethalOnly | shootable | bothDie
    sheriffDeathMode: "sheriffOnly", // sheriffOnly | both
    sniperUnlimitedShots: false,
    sniperShotsPerMeeting: 1,
    sniperTotalShots: 3,
    sniperNoTeammates: true,
    blackCatAvoidTeam: true,
    blackCatChain: false,
    jackalNightChat: false,
    madSeesWolves: false,
    wolvesSeeMad: false,
    madJoinsWolfChat: false,
  };
}

// ===================================================================
// ゲーム状態管理
// ===================================================================

class Room {
  constructor(code, hostId) {
    this.code = code;
    this.hostId = hostId;
    this.players = []; // { id, socket, name, alive, disconnected }
    this.state = "lobby"; // lobby | game
    this.settings = getDefaultSettings();
    
    // ゲーム進行用
    this.day = 0;
    this.phase = ""; // night | day | duel | end
    this.subPhase = ""; // discuss | vote
    this.timerEndsAt = 0;
    this.timerInterval = null;
    
    // 夜の情報
    this.nightActions = {}; // playerId -> action data
    this.attackTarget = null;
    this.attackConfirmedBy = new Set();
    this.divineTarget = null;
    this.shootTarget = null;
    this.protectTarget = null;
    
    // 昼の情報
    this.votes = {}; // voterId -> targetId
    this.voteCounts = {}; // targetId -> count
    this.executedPlayerId = null;
    
    // スナイプ情報
    this.snipeUsedThisMeeting = false;
    this.snipeTotalUsed = 0;
    
    // デュエル情報
    this.duelParticipants = [];
    this.duelWinnerId = null;
    this.duelClicked = {};
    
    // 履歴
    this.history = [];
    this.lastReport = null;
  }

  addPlayer(socket, name) {
    const id = generateId();
    const player = {
      id,
      socket,
      name,
      alive: true,
      disconnected: false,
      role: null,
    };
    this.players.push(player);
    return player;
  }

  removePlayer(id) {
    const idx = this.players.findIndex(p => p.id === id);
    if (idx !== -1) {
      const p = this.players[idx];
      if (this.state === "game") {
        // ゲーム中なら死亡扱い
        p.alive = false;
        p.disconnected = true;
        broadcastState(this);
        checkWinCondition(this);
      } else {
        // ロビーなら削除
        this.players.splice(idx, 1);
        if (this.hostId === id && this.players.length > 0) {
          this.hostId = this.players[0].id;
        }
        broadcastState(this);
      }
    }
  }

  getPlayer(id) {
    return this.players.find(p => p.id === id);
  }
}

const rooms = new Map(); // code -> Room

// ===================================================================
// ユーティリティ関数
// ===================================================================

function generateCode() {
  let code;
  do {
    code = Math.random().toString(36).substring(2, 8).toUpperCase();
  } while (rooms.has(code));
  return code;
}

function generateId() {
  return Math.random().toString(36).substring(2, 10);
}

function getAlivePlayers(room) {
  return room.players.filter(p => p.alive && !p.disconnected);
}

function getAliveCount(room) {
  return getAlivePlayers(room).length;
}

function isWolf(role) {
  return ROLES[role]?.faction === "wolf";
}

function isVillager(role) {
  return ROLES[role]?.faction === "villager";
}

function isThird(role) {
  return ROLES[role]?.faction === "third";
}

function hasKillAbility(role) {
  return ["werewolf", "blackcat", "sniper", "jackal", "sheriff"].includes(role);
}

// ===================================================================
// ブロードキャスト・メッセージング
// ===================================================================

function sendToSocket(socket, obj) {
  if (socket.readyState === 1) {
    socket.send(JSON.stringify(obj));
  }
}

function broadcastState(room) {
  for (const p of room.players) {
    if (!p.socket || p.socket.readyState !== 1) continue;
    
    const self = p;
    const stateMsg = buildStateMessage(room, self);
    sendToSocket(p.socket, stateMsg);
  }
}

function buildStateMessage(room, self) {
  const playersInfo = room.players.map(p => ({
    id: p.id,
    name: p.name,
    alive: p.alive,
    disconnected: p.disconnected,
    // 幽霊または自分自身なら役職が見える
    role: (!p.alive || p.id === self.id) ? p.role : undefined,
  }));

  // 仲間情報の構築
  let teammates = [];
  if (self.alive && self.role) {
    const myFaction = ROLES[self.role]?.faction;
    if (myFaction === "wolf") {
      teammates = room.players.filter(p => p.alive && ROLES[p.role]?.faction === "wolf").map(p => p.id);
      // 狂人設定による調整
      if (room.settings.wolvesSeeMad) {
        const mads = room.players.filter(p => p.alive && p.role === "madman").map(p => p.id);
        teammates.push(...mads);
      }
    } else if (myFaction === "villager") {
      // 村人陣営は通常仲間が見えないが、狂人が人狼を知る設定の場合など特殊ケース考慮
      if (self.role === "madman" && room.settings.madSeesWolves) {
        teammates = room.players.filter(p => p.alive && ROLES[p.role]?.faction === "wolf").map(p => p.id);
      }
    } else if (myFaction === "third") {
      if (self.role === "jackal") {
        teammates = room.players.filter(p => p.alive && p.role === "jackal").map(p => p.id);
      }
    }
  }

  // 投票状況（記名投票の場合のみ公開）
  let publicVotes = null;
  if (!room.settings.anonVote && room.phase === "day" && room.subPhase === "vote") {
    publicVotes = { ...room.votes };
  }

  // スナイプ情報
  let snipeInfo = null;
  if (self.role === "sniper" && self.alive) {
    const unlimited = room.settings.sniperUnlimitedShots;
    const perMeeting = room.settings.sniperShotsPerMeeting;
    const total = room.settings.sniperTotalShots;
    
    snipeInfo = {
      canSnipe: !unlimited && (room.snipeTotalUsed < total),
      unlimited,
      meetingLeft: unlimited ? Infinity : Math.max(0, perMeeting - (room.snipeUsedThisMeeting ? 1 : 0)),
      totalLeft: unlimited ? Infinity : Math.max(0, total - room.snipeTotalUsed),
      noTeammates: room.settings.sniperNoTeammates,
    };
  }

  // 襲撃情報（人狼陣営・ジャッカル向け）
  let attackInfo = null;
  if (room.phase === "night") {
    const attackers = room.players.filter(p => 
      p.alive && 
      (ROLES[p.role]?.night === "wolf-attack")
    );
    
    if (attackers.some(a => a.id === self.id)) {
      const group = ROLES[self.role]?.faction === "third" ? "third" : "wolf";
      const neededCount = attackers.filter(a => ROLES[a.role]?.faction === group).length;
      const agreedCount = [...room.attackConfirmedBy].filter(id => {
        const p = room.getPlayer(id);
        return p && p.alive && ROLES[p.role]?.faction === group;
      }).length;
      
      attackInfo = {
        decision: room.attackTarget ? "target" : (room.attackConfirmedBy.size > 0 ? "skip" : null),
        targetId: room.attackTarget,
        agreedCount,
        neededCount,
        yourAgreed: room.attackConfirmedBy.has(self.id),
        canSkip: group === "third", // ジャッカルのみスキップ可能とする例
        group,
      };
    }
  }

  return {
    type: "state",
    you: self.id,
    code: room.code,
    hostId: room.hostId,
    phase: room.state === "lobby" ? "lobby" : room.phase,
    subPhase: room.subPhase,
    day: room.day,
    settings: room.settings,
    players: playersInfo,
    teammates,
    votesCast: Object.keys(room.votes).length,
    votesNeeded: getAliveCount(room),
    yourVote: room.votes[self.id],
    votes: publicVotes,
    attack: attackInfo,
    divineHistory: room.history.filter(h => h.type === "divine"),
    yourDivine: room.divineTarget === self.id ? room.nightActions[self.id]?.target : undefined,
    yourShoot: room.shootTarget === self.id ? room.nightActions[self.id]?.target : undefined,
    shotsLeft: self.role === "sheriff" ? (room.settings.sheriffUnlimitedShots ? Infinity : room.settings.sheriffAmmo - (room.history.filter(h => h.type === "shoot" && h.by === self.id).length)) : undefined,
    snipe: snipeInfo,
    timeLeft: room.timerEndsAt ? Math.max(0, Math.ceil((room.timerEndsAt - Date.now()) / 1000)) : undefined,
    winner: room.phase === "end" ? determineWinner(room) : undefined,
    duel: room.phase === "duel" ? {
      active: true,
      participants: room.duelParticipants.map(id => {
        const p = room.getPlayer(id);
        return { id, name: p?.name, role: p?.role };
      }),
      phase: room.duelClicked ? "finished" : "waiting",
      winnerId: room.duelWinnerId,
      youCanClick: room.duelParticipants.includes(self.id) && !room.duelClicked[self.id] && room.phase === "duel",
    } : null,
  };
}

function sendMessage(room, recipientId, msgObj) {
  const p = room.getPlayer(recipientId);
  if (p && p.socket) {
    sendToSocket(p.socket, msgObj);
  }
}

function broadcastSystem(room, text) {
  for (const p of room.players) {
    if (p.socket) {
      sendToSocket(p.socket, { type: "system", text });
    }
  }
}

// ===================================================================
// ゲームロジック: 開始・配役
// ===================================================================

function startGame(room) {
  if (room.state !== "lobby") return;
  if (getAliveCount(room) < 4) return; // 最低人数チェック
  
  // 枠の確認
  const totalSlots = room.settings.factionSlots.wolf + room.settings.factionSlots.villager + room.settings.factionSlots.third;
  if (totalSlots !== room.players.length) {
     // エラー返却 or ログ
     console.error("Slot mismatch in startGame");
     return;
  }

  room.state = "game";
  room.day = 1;
  room.phase = "night";
  room.subPhase = "";
  room.votes = {};
  room.voteCounts = {};
  room.history = [];
  room.snipeUsedThisMeeting = false;
  room.snipeTotalUsed = 0;
  room.attackTarget = null;
  room.attackConfirmedBy.clear();
  room.divineTarget = null;
  room.shootTarget = null;
  room.duelParticipants = [];
  room.duelWinnerId = null;
  room.duelClicked = {};

  assignRoles(room);
  broadcastSystem(room, "ゲームを開始します。夜が訪れました...");
  broadcastState(room);
  
  // 夜のタイマー開始
  startNightTimer(room);
}

function assignRoles(room) {
  const players = [...room.players];
  const slots = room.settings.factionSlots;
  
  // 各陣営のプールを作成
  const wolfPool = createRolePool(room, "wolf", slots.wolf);
  const villagerPool = createRolePool(room, "villager", slots.villager);
  const thirdPool = createRolePool(room, "third", slots.third);
  
  const allAssignedRoles = [...wolfPool, ...villagerPool, ...thirdPool];
  
  // シャッフルして割り当て
  shuffleArray(allAssignedRoles);
  
  for (let i = 0; i < players.length; i++) {
    players[i].role = allAssignedRoles[i];
    players[i].alive = true;
  }
}

function createRolePool(room, factionName, slotCount) {
  const pool = [];
  const availableRoles = FACTIONS[factionName];
  const settings = room.settings.roles;
  
  // 確率ロールで採用される役職を決める
  const adoptedRoles = [];
  for (const roleId of availableRoles) {
    if (roleId === "villager") continue; // 村人は自動充填用なのでスキップ
    const cfg = settings[roleId];
    if (!cfg) continue;
    
    if (Math.random() * 100 < cfg.chance) {
      for (let k = 0; k < cfg.count; k++) {
        adoptedRoles.push(roleId);
      }
    }
  }
  
  // 枠内に収まるように切り詰め、余りは基本役職で埋める
  let finalPool = adoptedRoles.slice(0, slotCount);
  
  if (finalPool.length < slotCount) {
    const fillerRole = factionName === "wolf" ? "werewolf" : 
                       factionName === "villager" ? "villager" : 
                       "villager"; // 第三陣営の余りは村人で埋める仕様
                       
    while (finalPool.length < slotCount) {
      finalPool.push(fillerRole);
    }
  }
  
  return finalPool;
}

function shuffleArray(array) {
  for (let i = array.length - 1; i > 0; i--) {
    const j = Math.floor(Math.random() * (i + 1));
    [array[i], array[j]] = [array[j], array[i]];
  }
}

// ===================================================================
// ゲームロジック: フェーズ遷移・タイマー
// ===================================================================

function startNightTimer(room) {
  clearTimers(room);
  
  // 初日噛みなしの場合は即朝へ
  if (room.day === 1 && !room.settings.firstNightAttack) {
     // ただし占い師や保安官がいる場合は待機が必要かも？
     // 今回は簡略化して、行動できる人がいなければ即朝、いれば一定時間待つ
     const hasActors = room.players.some(p => 
       p.alive && (ROLES[p.role]?.night === "divine" || ROLES[p.role]?.night === "shoot" || ROLES[p.role]?.night === "wolf-attack")
     );
     
     if (!hasActors) {
       transitionToDay(room);
       return;
     }
  }
  
  // 夜の固定時間（例えば30秒）
  const NIGHT_DURATION = 30000; 
  room.timerEndsAt = Date.now() + NIGHT_DURATION;
  
  room.timerInterval = setInterval(() => {
    if (Date.now() >= room.timerEndsAt) {
      clearInterval(room.timerInterval);
      resolveNight(room);
    } else {
      broadcastState(room); // タイマー更新のため頻繁にブロードキャスト（重いため注意）
    }
  }, 1000);
}

function resolveNight(room) {
  const deaths = [];
  const messages = [];
  
  // 1. 襲撃解決
  if (room.attackTarget) {
    const victim = room.getPlayer(room.attackTarget);
    if (victim && victim.alive) {
      victim.alive = false;
      deaths.push(victim);
      messages.push(`${victim.name} が襲撃されました。`);
      room.history.push({ type: "attack", targetId: victim.id, day: room.day });
      
      // 黒猫の道連れ
      if (victim.role === "blackcat") {
        handleBlackcatRevenge(room, victim, messages, deaths);
      }
    }
  }
  
  // 2. 護衛解決 (未実装だがフレームワークだけ)
  // if (room.protectTarget) { ... }
  
  // 3. 発砲解決 (保安官)
  if (room.shootTarget) {
    const shooter = room.players.find(p => p.role === "sheriff" && p.alive);
    const target = room.getPlayer(room.shootTarget);
    
    if (shooter && target && target.alive) {
      const targetRole = target.role;
      const isWolfTarget = isWolf(targetRole);
      const isMadTarget = targetRole === "madman";
      const isThirdTarget = isThird(targetRole);
      
      let shooterDies = false;
      let targetDies = false;
      
      if (isWolfTarget) {
        targetDies = true;
        messages.push(`保安官 ${shooter.name} が人狼 ${target.name} を射殺しました。`);
      } else if (isMadTarget) {
        if (room.settings.sheriffCanShootMadman) {
          targetDies = true;
          messages.push(`保安官 ${shooter.name} が狂人 ${target.name} を射殺しました。`);
        } else {
          shooterDies = true;
          messages.push(`保安官 ${shooter.name} は狂人を撃ち、自滅しました。`);
        }
      } else if (isThirdTarget) {
        const mode = room.settings.sheriffThirdMode;
        if (mode === "lethalOnly" && hasKillAbility(targetRole)) {
           targetDies = true;
           messages.push(`保安官 ${shooter.name} がキル能力者 ${target.name} を射殺しました。`);
        } else if (mode === "shootable") {
           targetDies = true;
           messages.push(`保安官 ${shooter.name} が ${target.name} を射殺しました。`);
        } else if (mode === "bothDie") {
           shooterDies = true;
           targetDies = true;
           messages.push(`保安官 ${shooter.name} と ${target.name} は共倒れになりました。`);
        } else {
           shooterDies = true;
           messages.push(`保安官 ${shooter.name} は第三陣営を撃ち、自滅しました。`);
        }
      } else {
        // 村人陣営（非狂人）
        shooterDies = true;
        messages.push(`保安官 ${shooter.name} は村人を撃ち、自滅しました。`);
        if (room.settings.sheriffDeathMode === "both") {
           targetDies = true;
           messages.push(`${target.name} も死亡しました。`);
        }
      }
      
      if (targetDies) {
        target.alive = false;
        deaths.push(target);
        room.history.push({ type: "shoot", by: shooter.id, targetId: target.id, day: room.day });
        
        // 黒猫の道連れ
        if (target.role === "blackcat") {
          handleBlackcatRevenge(room, target, messages, deaths);
        }
      }
      
      if (shooterDies) {
        shooter.alive = false;
        deaths.push(shooter);
        room.history.push({ type: "sheriff_death", by: shooter.id, day: room.day });
      }
    }
  }
  
  // 4. 占い結果通知
  const seers = room.players.filter(p => p.role === "seer" && p.alive);
  for (const seer of seers) {
    const action = room.nightActions[seer.id];
    if (action && action.target) {
      const target = room.getPlayer(action.target);
      if (target) {
        const result = getDivineResult(seer, target, room.settings.seerResultMode);
        sendMessage(room, seer.id, {
          type: "divine",
          name: target.name,
          result: result,
        });
        room.history.push({ type: "divine", by: seer.id, targetId: target.id, result, day: room.day });
      }
    }
  }
  
  // リセット
  room.attackTarget = null;
  room.attackConfirmedBy.clear();
  room.divineTarget = null;
  room.shootTarget = null;
  room.nightActions = {};
  
  // メッセージ表示
  if (messages.length > 0) {
    broadcastSystem(room, messages.join("\n"));
  } else {
    broadcastSystem(room, "昨夜は何も起こりませんでした。");
  }
  
  // 勝利判定
  if (checkWinCondition(room)) {
    return;
  }
  
  // 朝へ
  transitionToDay(room);
}

function handleBlackcatRevenge(room, deadCat, messages, deathsList) {
  if (!deadCat || deadCat.role !== "blackcat") return;
  
  const avoidTeam = room.settings.blackCatAvoidTeam;
  const chain = room.settings.blackCatChain;
  
  // ランダムな生存者を選ぶ
  const candidates = room.players.filter(p => 
    p.alive && 
    p.id !== deadCat.id &&
    (!avoidTeam || !isWolf(p.role)) // 仲間除外設定ONなら人狼系を除外
  );
  
  if (candidates.length > 0) {
    const victim = candidates[Math.floor(Math.random() * candidates.length)];
    victim.alive = false;
    deathsList.push(victim);
    messages.push(`黒猫 ${deadCat.name} の怨念により、${victim.name} が道連れになりました。`);
    room.history.push({ type: "revenge", by: deadCat.id, targetId: victim.id, day: room.day });
    
    // 連鎖判定
    if (chain && victim.role === "blackcat") {
      handleBlackcatRevenge(room, victim, messages, deathsList);
    }
  }
}

function getDivineResult(seer, target, mode) {
  const targetRole = target.role;
  const faction = ROLES[targetRole]?.faction;
  
  if (mode === "bw") {
    if (faction === "wolf") return "黒";
    if (faction === "third" && targetRole !== "jackal") return "白"; // 第三陣営は基本白（ジャッカル例外？）-> ここは仕様に従う。今回は「第三陣営は白」と仮定
    return "白";
  } else if (mode === "faction") {
    if (faction === "wolf") return "人狼陣営";
    if (faction === "villager") return "村人陣営";
    return "第三陣営";
  } else if (mode === "role") {
    return ROLES[targetRole]?.name || targetRole;
  }
  return "?";
}

function transitionToDay(room) {
  room.phase = "day";
  room.subPhase = "discuss";
  room.votes = {};
  room.voteCounts = {};
  room.snipeUsedThisMeeting = false;
  
  broadcastSystem(room, `第${room.day}日の朝になりました。議論を開始してください。`);
  broadcastState(room);
  
  // 議論タイマー
  const DISCUSS_TIME = room.settings.discussTime * 1000;
  room.timerEndsAt = Date.now() + DISCUSS_TIME;
  
  room.timerInterval = setInterval(() => {
    if (Date.now() >= room.timerEndsAt) {
      clearInterval(room.timerInterval);
      transitionToVote(room);
    } else {
      broadcastState(room);
    }
  }, 1000);
}

function transitionToVote(room) {
  room.subPhase = "vote";
  broadcastSystem(room, "投票時間を設けます。誰を追放するか決めてください。");
  broadcastState(room);
  
  const VOTE_TIME = room.settings.voteTime * 1000;
  room.timerEndsAt = Date.now() + VOTE_TIME;
  
  room.timerInterval = setInterval(() => {
    if (Date.now() >= room.timerEndsAt) {
      clearInterval(room.timerInterval);
      resolveVote(room);
    } else {
      broadcastState(room);
    }
  }, 1000);
}

function resolveVote(room) {
  // ★ NEW: メイヤーの票数加重を含む集計
  const counts = {};
  
  for (const [voterId, targetId] of Object.entries(room.votes)) {
    const voter = room.getPlayer(voterId);
    if (!voter || !voter.alive) continue;
    
    let weight = 1;
    // メイヤーであれば票数を設定値分にする
    if (voter.role === "mayor") {
      weight = room.settings.mayorVotes ?? 2;
    }
    
    if (targetId === "skip") {
      counts["skip"] = (counts["skip"] || 0) + weight;
    } else {
      counts[targetId] = (counts[targetId] || 0) + weight;
    }
  }
  
  room.voteCounts = counts;
  
  // 最多得票者を探す
  let maxCount = -1;
  let winners = [];
  
  for (const [tid, cnt] of Object.entries(counts)) {
    if (cnt > maxCount) {
      maxCount = cnt;
      winners = [tid];
    } else if (cnt === maxCount) {
      winners.push(tid);
    }
  }
  
  let executedId = null;
  let message = "";
  
  if (winners.length === 0 || maxCount <= 0) {
    message = "投票結果はありませんでした。誰も追放されません。";
  } else if (winners.length > 1) {
    // 同票時はランダム or 引き分け扱い。ここではランダムで1人选ぶ
    executedId = winners[Math.floor(Math.random() * winners.length)];
    const p = room.getPlayer(executedId);
    message = `同票の中、${p?.name || executedId} が追放されました。`;
  } else {
    executedId = winners[0];
    if (executedId === "skip") {
      message = "スキップが最多票だったため、誰も追放されません。";
    } else {
      const p = room.getPlayer(executedId);
      message = `${p?.name || executedId} が追放されました。`;
      
      // くす玉人形の勝利判定
      if (p && p.role === "puppet") {
        p.alive = false;
        room.phase = "end";
        room.winner = "puppet";
        broadcastSystem(room, `くす玉人形 ${p.name} が処刑され、単独勝利しました！`);
        showReport(room);
        return;
      }
    }
  }
  
  if (executedId && executedId !== "skip") {
    const victim = room.getPlayer(executedId);
    if (victim) {
      victim.alive = false;
      room.history.push({ type: "execute", targetId: victim.id, day: room.day });
      
      // 黒猫の道連れ（処刑時も発動する場合）
      if (victim.role === "blackcat") {
         const msgs = [];
         const deaths = [victim];
         handleBlackcatRevenge(room, victim, msgs, deaths);
         if (msgs.length > 0) message += "\n" + msgs.join("\n");
         
         // 道連れで死んだ人がいる場合、再度勝利判定が必要かもしれないが、ここでは簡略化
      }
    }
  }
  
  broadcastSystem(room, message);
  
  // 役職発表オプション
  if (room.settings.revealExecuted && executedId && executedId !== "skip") {
     const victim = room.getPlayer(executedId);
     if (victim) {
       broadcastSystem(room, `【役職発表】 ${victim.name} の役職は「${ROLES[victim.role]?.name}」でした。`);
     }
  }
  
  // 勝利判定
  if (checkWinCondition(room)) {
    return;
  }
  
  // 次の夜へ
  room.day++;
  room.phase = "night";
  room.subPhase = "";
  room.nightActions = {};
  room.attackTarget = null;
  room.attackConfirmedBy.clear();
  room.divineTarget = null;
  room.shootTarget = null;
  
  broadcastSystem(room, "夜が訪れました...");
  broadcastState(room);
  startNightTimer(room);
}

function checkWinCondition(room) {
  const alive = getAlivePlayers(room);
  if (alive.length === 0) {
    room.phase = "end";
    room.winner = "draw";
    showReport(room);
    return true;
  }
  
  const wolves = alive.filter(p => isWolf(p.role));
  const villagers = alive.filter(p => isVillager(p.role) && p.role !== "madman"); // 狂人は村人カウントに入れない？仕様次第。通常は村人陣営枠だが勝利条件では人狼側。
  // ここでは「人狼 vs 村人陣営(狂人含む)」で判定するのが一般的だが、狂人は人狼側に勝たせる。
  // 簡易的に：人狼数が村人以上なら人狼勝ち。
  
  const nonWolfNonJackal = alive.filter(p => !isWolf(p.role) && !isThird(p.role));
  
  // 1. 人狼勝利
  if (wolves.length >= nonWolfNonJackal.length && wolves.length > 0) {
     // ただしジャッカルがいる場合は複雑になるため、まずは単純判定
     // ジャッカルが生存している場合、人狼だけで勝ちはしない可能性もあるが、ここでは省略
     room.phase = "end";
     room.winner = "werewolf";
     showReport(room);
     return true;
  }
  
  // 2. 村人勝利 (人狼全滅)
  if (wolves.length === 0) {
     // ジャッカルが残っていればジャッカル戦、いなければ村人戦
     const jackals = alive.filter(p => p.role === "jackal");
     if (jackals.length > 0) {
        // キル能力者vsジャッカルのデュエル判定へ進むべきだが、ここでは簡略化して村人勝ちとするか、デュエル発動か
        // 仕様上「キル能力者2人だけ残るとデュエル」なので、ここはスルーして次へ
     } else {
        room.phase = "end";
        room.winner = "village";
        showReport(room);
        return true;
     }
  }
  
  // 3. ジャッカル勝利 (生存者がジャッカルのみ)
  const others = alive.filter(p => p.role !== "jackal");
  if (others.length === 0 && alive.length > 0) {
     room.phase = "end";
     room.winner = "jackal";
     showReport(room);
     return true;
  }
  
  // 4. デュエル判定 (キル能力者同士が2人だけ残った場合)
  const killers = alive.filter(p => hasKillAbility(p.role));
  if (killers.length === 2) {
     const factions = new Set(killers.map(k => ROLES[k.role]?.faction));
     if (factions.size === 2) { // 別陣営のキラー2人
        startDuel(room, killers);
        return true;
     }
  }
  
  return false;
}

function startDuel(room, participants) {
  room.phase = "duel";
  room.subPhase = "";
  room.duelParticipants = participants.map(p => p.id);
  room.duelWinnerId = null;
  room.duelClicked = {};
  
  broadcastSystem(room, "決闘が始まります！GOサインが出たらすぐにクリックしてください！");
  broadcastState(room);
  
  // 乱数でGOまでの待ち時間
  const waitTime = 2000 + Math.random() * 3000;
  
  setTimeout(() => {
    if (room.phase !== "duel") return;
    
    // GO送信
    for (const pid of room.duelParticipants) {
      sendMessage(room, pid, { type: "duelGo" });
    }
    broadcastState(room); // ステータス更新
    
    // クリック受付開始フラグなどはクライアント側で管理しつつ、サーバーはタイムアウト等で強制終了也可能
    // ここではシンプルに、どちらかがクリックしたら即判定
    
  }, waitTime);
}

function handleDuelClick(room, playerId) {
  if (room.phase !== "duel") return;
  if (!room.duelParticipants.includes(playerId)) return;
  if (room.duelClicked[playerId]) return; // 二重クリック防止
  
  room.duelClicked[playerId] = Date.now();
  
  // 全員クリック or タイムアウトで判定
  // 今回は「最初にクリックした人が勝ち」とする即時判定
  if (!room.duelWinnerId) {
    room.duelWinnerId = playerId;
    finishDuel(room);
  }
}

function finishDuel(room) {
  const winner = room.getPlayer(room.duelWinnerId);
  if (winner) {
    winner.alive = true; // 勝者は生存
    // 敗者は死亡
    for (const pid of room.duelParticipants) {
      if (pid !== room.duelWinnerId) {
        const loser = room.getPlayer(pid);
        if (loser) loser.alive = false;
      }
    }
    
    room.phase = "end";
    // 勝者の陣営で勝利宣言
    if (isWolf(winner.role)) room.winner = "werewolf";
    else if (isThird(winner.role)) room.winner = "jackal"; // ジャッカル想定
    else room.winner = "village";
    
    broadcastSystem(room, `決闘の結果、${winner.name} が勝利しました！`);
    showReport(room);
  }
}

function showReport(room) {
  const lines = [];
  lines.push("【試合結果】");
  lines.push("");
  
  const winnerText = 
    room.winner === "werewolf" ? "人狼陣営の勝利" :
    room.winner === "village" ? "村人陣営の勝利" :
    room.winner === "jackal" ? "ジャッカルの勝利" :
    room.winner === "puppet" ? "くす玉人形の勝利" :
    "引き分け";
    
  lines.push(`勝者: ${winnerText}`);
  lines.push("");
  lines.push("--- 参加者一覧 ---");
  
  for (const p of room.players) {
    const roleName = ROLES[p.role]?.name || p.role;
    const status = p.alive ? "生存" : "死亡";
    lines.push(`${p.name}: ${roleName} (${status})`);
  }
  
  room.lastReport = lines.join("\n");
  
  for (const p of room.players) {
    if (p.socket) {
      sendToSocket(p.socket, { type: "report", text: room.lastReport });
    }
  }
}

function clearTimers(room) {
  if (room.timerInterval) {
    clearInterval(room.timerInterval);
    room.timerInterval = null;
  }
}

// ===================================================================
// メッセージハンドリング
// ===================================================================

wss.on("connection", (socket) => {
  let currentRoom = null;
  let currentPlayerId = null;

  socket.on("message", (data) => {
    try {
      const msg = JSON.parse(data.toString());
      handleMessage(socket, msg, () => currentRoom, (r) => { currentRoom = r; }, () => currentPlayerId, (id) => { currentPlayerId = id; });
    } catch (e) {
      console.error("Parse error:", e);
    }
  });

  socket.on("close", () => {
    if (currentRoom && currentPlayerId) {
      currentRoom.removePlayer(currentPlayerId);
      if (currentRoom.players.length === 0) {
        rooms.delete(currentRoom.code);
      } else {
        broadcastState(currentRoom);
      }
    }
  });
});

function handleMessage(socket, msg, getRoom, setRoom, getPlayerId, setPlayerId) {
  const type = msg.type;
  
  if (type === "create") {
    const code = generateCode();
    const room = new Room(code, null);
    const player = room.addPlayer(socket, msg.name || "Anonymous");
    room.hostId = player.id;
    rooms.set(code, room);
    setRoom(room);
    setPlayerId(player.id);
    sendToSocket(socket, { type: "joined", code });
    broadcastState(room);
  }
  else if (type === "join") {
    const room = rooms.get(msg.code);
    if (!room) {
      sendToSocket(socket, { type: "error", message: "部屋が見つかりません" });
      return;
    }
    if (room.state !== "lobby") {
      sendToSocket(socket, { type: "error", message: "ゲームは既に始まっています" });
      return;
    }
    const player = room.addPlayer(socket, msg.name || "Anonymous");
    setRoom(room);
    setPlayerId(player.id);
    sendToSocket(socket, { type: "joined", code: room.code });
    broadcastState(room);
  }
  else if (type === "settings") {
    const room = getRoom();
    if (!room || room.hostId !== getPlayerId()) return;
    if (room.state !== "lobby") return;
    
    // パッチ適用
    applySettingsPatch(room.settings, msg);
    broadcastState(room);
  }
  else if (type === "start") {
    const room = getRoom();
    if (!room || room.hostId !== getPlayerId()) return;
    startGame(room);
  }
  else if (type === "chat") {
    const room = getRoom();
    if (!room) return;
    const self = room.getPlayer(getPlayerId());
    if (!self) return;
    
    // チャット権限チェック
    let allowed = false;
    if (room.state === "lobby") allowed = true;
    else if (room.phase === "day") allowed = true;
    else if (room.phase === "night") {
      if (room.settings.wolfNightChat && (isWolf(self.role) || (self.role === "madman" && room.settings.madJoinsWolfChat))) allowed = true;
      if (room.settings.jackalNightChat && self.role === "jackal") allowed = true;
      if (!self.alive) allowed = true; // 幽霊チャット
    }
    
    if (allowed) {
      const chatMsg = {
        type: "chat",
        name: self.name,
        text: msg.text,
        role: self.role,
        isGhost: !self.alive,
        isWolfNight: room.phase === "night" && (isWolf(self.role) || (self.role === "madman" && room.settings.madJoinsWolfChat)),
        isJackalNight: room.phase === "night" && self.role === "jackal",
      };
      
      // 受信者フィルタリング
      for (const p of room.players) {
        if (!p.socket) continue;
        let receive = false;
        
        if (room.state === "lobby" || room.phase === "day") {
           receive = true;
        } else if (room.phase === "night") {
           if (!self.alive) {
              // 幽霊チャットは幽霊にのみ
              receive = !p.alive;
           } else if (chatMsg.isWolfNight) {
              // 人狼会議は人狼陣営+狂人(許可時)+幽霊
              receive = isWolf(p.role) || (p.role === "madman" && room.settings.madJoinsWolfChat) || !p.alive;
           } else if (chatMsg.isJackalNight) {
              // ジャッカル会議はジャッカル+幽霊
              receive = p.role === "jackal" || !p.alive;
           }
        }
        
        if (receive) {
          sendToSocket(p.socket, chatMsg);
        }
      }
    }
  }
  else if (type === "vote") {
    const room = getRoom();
    if (!room || room.phase !== "day" || room.subPhase !== "vote") return;
    const self = room.getPlayer(getPlayerId());
    if (!self || !self.alive) return;
    
    // 変更不可設定なら既投票なら無視
    if (!room.settings.allowVoteChange && room.votes[self.id]) return;
    
    room.votes[self.id] = msg.targetId;
    broadcastState(room);
    
    // 全員投票したら即解決
    if (Object.keys(room.votes).length >= getAliveCount(room)) {
      clearInterval(room.timerInterval);
      resolveVote(room);
    }
  }
  else if (type === "attack") {
    const room = getRoom();
    if (!room || room.phase !== "night") return;
    const self = room.getPlayer(getPlayerId());
    if (!self || !self.alive || ROLES[self.role]?.night !== "wolf-attack") return;
    
    // 初日噛みなしチェック
    if (room.day === 1 && !room.settings.firstNightAttack) return;
    
    room.attackTarget = msg.targetId;
    room.attackConfirmedBy.clear(); // 誰かが変えたら全員やり直し
    broadcastState(room);
  }
  else if (type === "skipAttack") {
    const room = getRoom();
    if (!room || room.phase !== "night") return;
    const self = room.getPlayer(getPlayerId());
    if (!self || !self.alive) return;
    
    // ジャッカルのみスキップ可能とする例
    if (self.role !== "jackal") return; 
    
    room.attackTarget = null;
    room.attackConfirmedBy.clear();
    broadcastState(room);
  }
  else if (type === "confirmAttack") {
    const room = getRoom();
    if (!room || room.phase !== "night") return;
    const self = room.getPlayer(getPlayerId());
    if (!self || !self.alive) return;
    
    room.attackConfirmedBy.add(self.id);
    
    // 全員確定で夜を進める
    const group = ROLES[self.role]?.faction === "third" ? "third" : "wolf";
    const needed = room.players.filter(p => p.alive && ROLES[p.role]?.night === "wolf-attack" && ROLES[p.role]?.faction === group).length;
    const agreed = [...room.attackConfirmedBy].filter(id => {
       const p = room.getPlayer(id);
       return p && p.alive && ROLES[p.role]?.faction === group;
    }).length;
    
    if (agreed >= needed) {
      clearInterval(room.timerInterval);
      resolveNight(room);
    } else {
      broadcastState(room);
    }
  }
  else if (type === "divine") {
    const room = getRoom();
    if (!room || room.phase !== "night") return;
    const self = room.getPlayer(getPlayerId());
    if (!self || !self.alive || self.role !== "seer") return;
    
    room.nightActions[self.id] = { target: msg.targetId };
    broadcastState(room);
  }
  else if (type === "shoot") {
    const room = getRoom();
    if (!room || room.phase !== "night") return;
    const self = room.getPlayer(getPlayerId());
    if (!self || !self.alive || self.role !== "sheriff") return;
    
    // 弾数チェック
    if (!room.settings.sheriffUnlimitedShots) {
       const used = room.history.filter(h => h.type === "shoot" && h.by === self.id).length;
       if (used >= room.settings.sheriffAmmo) return;
    }
    
    room.shootTarget = msg.targetId === "skip" ? null : msg.targetId;
    broadcastState(room);
  }
  else if (type === "snipe") {
    const room = getRoom();
    if (!room || room.phase !== "day") return;
    const self = room.getPlayer(getPlayerId());
    if (!self || !self.alive || self.role !== "sniper") return;
    
    // 弾数チェック
    if (!room.settings.sniperUnlimitedShots) {
       if (room.snipeTotalUsed >= room.settings.sniperTotalShots) return;
       if (room.snipeUsedThisMeeting) return; // 1会議1回制限等
    }
    
    const target = room.getPlayer(msg.targetId);
    if (!target || !target.alive) return;
    
    // 仲間撃ち禁止チェック
    if (room.settings.sniperNoTeammates && isWolf(target.role)) return;
    
    // 実行
    room.snipeTotalUsed++;
    room.snipeUsedThisMeeting = true;
    
    const guessedRole = msg.guessedRole;
    const hit = target.role === guessedRole;
    
    if (hit) {
      target.alive = false;
      broadcastSystem(room, `狙撃手 ${self.name} が ${target.name} を狙撃し、命中させました！`);
      room.history.push({ type: "snipe_hit", by: self.id, targetId: target.id, day: room.day });
      
      // 黒猫道連れ
      if (target.role === "blackcat") {
         const msgs = [];
         const deaths = [target];
         handleBlackcatRevenge(room, target, msgs, deaths);
         if (msgs.length > 0) broadcastSystem(room, msgs.join("\n"));
      }
      
      // 投票リセット
      if (room.subPhase === "vote") {
         room.votes = {};
         room.voteCounts = {};
         broadcastSystem(room, "死者が出たため、投票をやり直します。");
      }
      
      checkWinCondition(room);
    } else {
      self.alive = false;
      broadcastSystem(room, `狙撃手 ${self.name} は外れてしまい、自爆しました。`);
      room.history.push({ type: "snipe_miss", by: self.id, targetId: target.id, day: room.day });
      checkWinCondition(room);
    }
    
    broadcastState(room);
  }
  else if (type === "duelClick") {
    const room = getRoom();
    if (!room || room.phase !== "duel") return;
    handleDuelClick(room, getPlayerId());
  }
  else if (type === "transferHost") {
    const room = getRoom();
    if (!room || room.hostId !== getPlayerId()) return;
    const target = room.getPlayer(msg.targetId);
    if (target && target.alive) {
      room.hostId = target.id;
      broadcastState(room);
    }
  }
  else if (type === "leave") {
    const room = getRoom();
    if (room) {
      room.removePlayer(getPlayerId());
      setRoom(null);
      setPlayerId(null);
      sendToSocket(socket, { type: "left" });
    }
  }
  else if (type === "reset") {
     const room = getRoom();
     if (room && room.hostId === getPlayerId() && room.phase === "end") {
        room.state = "lobby";
        room.phase = "";
        room.day = 0;
        room.players.forEach(p => { p.alive = true; p.role = null; p.disconnected = false; });
        room.history = [];
        room.votes = {};
        room.lastReport = null;
        broadcastState(room);
     }
  }
}

function applySettingsPatch(settings, patch) {
  if (patch.firstNightAttack !== undefined) settings.firstNightAttack = patch.firstNightAttack;
  if (patch.wolfNightChat !== undefined) settings.wolfNightChat = patch.wolfNightChat;
  if (patch.anonVote !== undefined) settings.anonVote = patch.anonVote;
  if (patch.revealExecuted !== undefined) settings.revealExecuted = patch.revealExecuted;
  if (patch.revealVictim !== undefined) settings.revealVictim = patch.revealVictim;
  if (patch.allowVoteChange !== undefined) settings.allowVoteChange = patch.allowVoteChange;
  
  if (patch.discussTime !== undefined) settings.discussTime = patch.discussTime;
  if (patch.voteTime !== undefined) settings.voteTime = patch.voteTime;
  
  if (patch.wolfSlots !== undefined) settings.factionSlots.wolf = patch.wolfSlots;
  if (patch.villagerSlots !== undefined) settings.factionSlots.villager = patch.villagerSlots;
  if (patch.thirdSlots !== undefined) settings.factionSlots.third = patch.thirdSlots;
  
  // 役職別設定
  const roleKeys = Object.keys(settings.roles);
  for (const key of roleKeys) {
     const countKey = key + "Count";
     const chanceKey = key + "Chance";
     if (patch[countKey] !== undefined) settings.roles[key].count = patch[countKey];
     if (patch[chanceKey] !== undefined) settings.roles[key].chance = patch[chanceKey];
  }
  
  // ★ NEW: メイヤー票数設定
  if (patch.mayorVotes !== undefined) settings.mayorVotes = patch.mayorVotes;
  
  // その他詳細設定
  if (patch.seerResultMode !== undefined) settings.seerResultMode = patch.seerResultMode;
  if (patch.sheriffCanShootMadman !== undefined) settings.sheriffCanShootMadman = patch.sheriffCanShootMadman;
  if (patch.sheriffUnlimitedShots !== undefined) settings.sheriffUnlimitedShots = patch.sheriffUnlimitedShots;
  if (patch.sheriffAmmo !== undefined) settings.sheriffAmmo = patch.sheriffAmmo;
  if (patch.sheriffThirdMode !== undefined) settings.sheriffThirdMode = patch.sheriffThirdMode;
  if (patch.sheriffDeathMode !== undefined) settings.sheriffDeathMode = patch.sheriffDeathMode;
  if (patch.sniperUnlimitedShots !== undefined) settings.sniperUnlimitedShots = patch.sniperUnlimitedShots;
  if (patch.sniperShotsPerMeeting !== undefined) settings.sniperShotsPerMeeting = patch.sniperShotsPerMeeting;
  if (patch.sniperTotalShots !== undefined) settings.sniperTotalShots = patch.sniperTotalShots;
  if (patch.sniperNoTeammates !== undefined) settings.sniperNoTeammates = patch.sniperNoTeammates;
  if (patch.blackCatAvoidTeam !== undefined) settings.blackCatAvoidTeam = patch.blackCatAvoidTeam;
  if (patch.blackCatChain !== undefined) settings.blackCatChain = patch.blackCatChain;
  if (patch.jackalNightChat !== undefined) settings.jackalNightChat = patch.jackalNightChat;
  if (patch.madSeesWolves !== undefined) settings.madSeesWolves = patch.madSeesWolves;
  if (patch.wolvesSeeMad !== undefined) settings.wolvesSeeMad = patch.wolvesSeeMad;
  if (patch.madJoinsWolfChat !== undefined) settings.madJoinsWolfChat = patch.madJoinsWolfChat;
}

// ===================================================================
// 定期メンテナンス
// ===================================================================

setInterval(() => {
  const now = Date.now();
  for (const [code, room] of rooms.entries()) {
    if (now - room.createdAt > ROOM_TIMEOUT_MS && room.players.length === 0) {
      rooms.delete(code);
    }
  }
}, 60000);

server.listen(PORT, () => {
  console.log(`HTTP server listening on port ${PORT}`);
});
