/**
 * Malha Arcana — Sistema Alternativo de Magia para D&D 5e no Foundry VTT
 *
 * Substitui espaços de magia por testes de conjuração com CD = 10 + Nível da Magia.
 * Inclui mecânicas de Corrupção, Ruptura Arcana e Dano de Rebote.
 *
 * Alvo: Foundry VTT v14 + dnd5e 6.x (hooks baseados em Atividades e fichas AppV2).
 */

import { MalhaArcanaConfig } from "./config.js";
import { MalhaArcanaRoller } from "./roller.js";
import { RupturaArcana } from "./ruptura.js";
import { ChatMessages } from "./chat-messages.js";
import { CorruptionTracker } from "./corruption.js";
import "./lib/lib.js";
import { RUPTURA_100_EFFECTS } from "./data/ruptura-effects.js";
import { initMonksTokenBarIntegration, isSpellcaster } from "./integrations/monks-tokenbar.js";
import { ScreenEffects } from "./ui/screen-effects.js";

const MODULE_ID = "malha-arcana";
const PURGE_NAMES = [
  "Ação: Purgar a Malha",
  "Purgar a Malha",
  "Action: Purge the Weave",
  "Purge the Weave",
];
const PURGE_ITEM_ID = "malhaPurgeFeat01";
const PURGE_ACTIVITY_ID = "malhaPurgar00001";

/** Ataques de magia aguardando a rolagem de ataque. Chave: `${actor.id}.${item.id}` */
const pendingSpellAttacks = new Map();

/** Estado de Sobrecarga selecionado no diálogo de conjuração. Chave: `${actor.id}.${item.id}` */
const pendingOverchannels = new Map();

/** Magias cujo teste de Sobrecarga teve sucesso e aguardam rolagem de dano maximizada */
const activeOverchannels = new Set();

/** Atores que já estão verificando/criando o feat de Purga (evita race condition) */
const _purgeFeatLocks = new Set();

const _pendingKey = (actor, item) => `${actor.id}.${item.id}`;
const _isPurgeItem = (item) =>
  item?.flags?.[MODULE_ID]?.isPurgeFeat === true || PURGE_NAMES.includes(item?.name);
const _appliesTo = (actor) =>
  actor.type === "character" || game.settings.get(MODULE_ID, "applyToNPCs");

Hooks.once("init", function () {
  console.log(`${MODULE_ID} | Inicializando Malha Arcana — Sistema Alternativo de Magia`);

  // Register module settings
  MalhaArcanaConfig.registerSettings();

  // Inicializa efeitos visuais de tela / Shader FX
  ScreenEffects.init();

  // Store module reference globally for convenience
  game.malhaArcana = {
    MODULE_ID,
    roller: MalhaArcanaRoller,
    ruptura: RupturaArcana,
    chat: ChatMessages,
    corruption: CorruptionTracker,
    screenEffects: ScreenEffects,
  };
});

Hooks.once("ready", async function () {
  console.log(`${MODULE_ID} | Malha Arcana pronta.`);

  // Inicializa integração com Monk's TokenBar se estiver ativo
  initMonksTokenBarIntegration();

  // Cria/importa a RollTable para a aba de Tabelas do mundo se o GM ainda não tiver
  await _ensureWorldRupturaTable();

  // Rotina de limpeza: remove pasta e atores de teste legados caso existam no mundo
  await _cleanupTestCharacters();

  // Remove cópias duplicadas legadas da característica "Ação: Purgar a Malha"
  await _deduplicateWorldPurgeFeats();

  // Boas-vindas na primeira inicialização (estilo Dice So Nice)
  if (game.user.isGM) {
    const hasRun = game.settings.get(MODULE_ID, "hasRunBefore");
    if (!hasRun) {
      await _showWelcomeDialog();
      await game.settings.set(MODULE_ID, "hasRunBefore", true);
    }
  }
});

/**
 * Exibe um diálogo temático de boas-vindas e introdução às mecânicas da Malha Arcana.
 */
async function _showWelcomeDialog() {
  const content = `
    <div class="malha-arcana-welcome">
      <div style="text-align: center; margin-bottom: 12px;">
        <h2 style="margin: 0; color: #a855f7; border: none; font-size: 20px;">${game.i18n.localize("malha-arcana.welcome.heading")}</h2>
        <p style="font-size: 12px; color: #aaa; margin: 4px 0;">${game.i18n.localize("malha-arcana.welcome.subheading")}</p>
      </div>
      <p style="font-size: 13px; line-height: 1.5;">
        ${game.i18n.localize("malha-arcana.welcome.p1")}
      </p>
      <div style="background: rgba(0,0,0,0.3); border-left: 3px solid #a855f7; padding: 8px 12px; margin: 10px 0; font-size: 12px;">
        <ul style="margin: 0; padding-left: 18px; line-height: 1.6;">
          <li>${game.i18n.localize("malha-arcana.welcome.li1")}</li>
          <li>${game.i18n.localize("malha-arcana.welcome.li2")}</li>
          <li>${game.i18n.localize("malha-arcana.welcome.li3")}</li>
          <li>${game.i18n.localize("malha-arcana.welcome.li4")}</li>
          <li>${game.i18n.localize("malha-arcana.welcome.li5")}</li>
        </ul>
      </div>
      <p style="font-size: 11px; color: #888; text-align: center; margin-top: 8px;">
        ${game.i18n.localize("malha-arcana.welcome.hint")}
      </p>
    </div>
  `;

  new Dialog({
    title: game.i18n.localize("malha-arcana.welcome.title"),
    content,
    buttons: {
      ok: {
        icon: '<i class="fas fa-check"></i>',
        label: game.i18n.localize("malha-arcana.welcome.btn"),
      },
    },
    default: "ok",
  }).render(true);
}

/**
 * Executa a purga de corrupção e envia a mensagem de chat.
 * @param {Actor} actor
 */
async function _purge(actor) {
  const oldCorruption = CorruptionTracker.getCorruption(actor);
  if (oldCorruption <= 0) {
    ui.notifications.info(game.i18n.format("malha-arcana.purge.notification.none", { name: actor.name }));
    return;
  }
  const newCorruption = await CorruptionTracker.purgeCorruption(actor);
  await ChatMessages.sendPurgeMessage(actor, oldCorruption, newCorruption);
}

// ─────────────────────────────────────────────────────────────────
// Integração com Descanso (Short Rest & Long Rest)
// ─────────────────────────────────────────────────────────────────
Hooks.on("dnd5e.restCompleted", async (actor, result) => {
  if (!actor || !_appliesTo(actor)) return;

  const currentCorruption = CorruptionTracker.getCorruption(actor);
  if (currentCorruption <= 0) return;

  const isLong = !!result?.longRest;
  let newCorruption = currentCorruption;

  if (isLong) {
    const longSetting = game.settings.get(MODULE_ID, "longRestCorruptionReduction") || "reset";
    if (longSetting === "reset") {
      newCorruption = 0;
    } else if (longSetting === "half") {
      newCorruption = Math.floor(currentCorruption / 2);
    } else if (longSetting === "5") {
      newCorruption = Math.max(0, currentCorruption - 5);
    }
  } else {
    const shortSetting = game.settings.get(MODULE_ID, "shortRestCorruptionReduction") || "0";
    if (shortSetting === "1") {
      newCorruption = Math.max(0, currentCorruption - 1);
    } else if (shortSetting === "half") {
      newCorruption = Math.floor(currentCorruption / 2);
    } else if (shortSetting === "1d4") {
      const r = new Roll("1d4");
      await r.evaluate();
      newCorruption = Math.max(0, currentCorruption - r.total);
    }
  }

  if (newCorruption !== currentCorruption) {
    await CorruptionTracker.setCorruption(actor, newCorruption);
    const restTypeLabel = isLong
      ? game.i18n.localize("malha-arcana.rest.longRest")
      : game.i18n.localize("malha-arcana.rest.shortRest");
    ui.notifications.info(game.i18n.format("malha-arcana.rest.notification", {
      name: actor.name,
      restType: restTypeLabel,
      oldVal: currentCorruption,
      newVal: newCorruption,
    }));
    await ChatMessages.sendRestPurgeMessage(actor, isLong, currentCorruption, newCorruption);
  }
});

// ─────────────────────────────────────────────────────────────────
// dnd5e 6.x — Hooks de Atividade
//   dnd5e.preUseActivity(activity, usageConfig, dialogConfig, messageConfig)
//   dnd5e.postUseActivity(activity, usageConfig, results)
// ─────────────────────────────────────────────────────────────────
/**
 * Indica se a regra de "sem espaços de magia" deve ser aplicada a esta magia.
 * @param {Item} item
 * @param {Actor} actor
 * @returns {boolean}
 */
const _bypassSlots = (item, actor) =>
  !!actor && item?.type === "spell" && (item.system?.level ?? 0) > 0
  && _appliesTo(actor) && game.settings.get(MODULE_ID, "disableSpellSlots");

/**
 * Desliga o consumo de espaço de magia no usageConfig e na atividade,
 * mantendo a chave do slot para escalonamento / upcast.
 * @param {object} usageConfig
 * @param {Activity} [activity]
 */
function _disableSlotConsumption(usageConfig, activity) {
  if (activity?.consumption) activity.consumption.spellSlot = false;
  if (!usageConfig) return;
  if (usageConfig.consume === true) {
    usageConfig.consume = { action: true, resources: [], spellSlot: false };
  } else if (usageConfig.consume && typeof usageConfig.consume === "object") {
    usageConfig.consume.spellSlot = false;
  }
}

/**
 * Retorna o maior círculo de magia (0 a 9) desbloqueado pelo ator
 * com base em system.spells (incluindo Pact Magic) e fallback pelas classes.
 * @param {Actor} actor
 * @returns {number}
 */
function _getMaxUnlockedSpellLevel(actor) {
  if (!actor) return 0;

  let maxLevel = 0;
  const spells = actor.system?.spells || {};

  // 1. Espaços de magia padrão (1º a 9º círculo) calculados pelo sistema dnd5e
  for (let lvl = 1; lvl <= 9; lvl++) {
    const slot = spells[`spell${lvl}`];
    if ((slot?.max ?? 0) > 0) {
      maxLevel = Math.max(maxLevel, lvl);
    }
  }

  // 2. Magia de Pacto (Bruxo / Warlock)
  if ((spells.pact?.max ?? 0) > 0 && (spells.pact?.level ?? 0) > 0) {
    maxLevel = Math.max(maxLevel, spells.pact.level);
  }

  // 3. Fallback pela progressão das classes (caso system.spells não esteja populado)
  if (maxLevel === 0 && actor.classes) {
    let casterLevel = 0;
    let pactLevel = 0;

    for (const cls of Object.values(actor.classes)) {
      const levels = cls.system?.levels ?? 0;
      const prog = cls.system?.spellcasting?.progression;
      if (!prog || prog === "none" || levels <= 0) continue;

      if (prog === "full") casterLevel += levels;
      else if (prog === "artificer") casterLevel += Math.ceil(levels / 2);
      else if (prog === "half") casterLevel += Math.floor(levels / 2);
      else if (prog === "third") casterLevel += Math.floor(levels / 3);
      else if (prog === "pact") pactLevel += levels;
    }

    if (casterLevel > 0) {
      maxLevel = Math.max(maxLevel, Math.min(9, Math.ceil(casterLevel / 2)));
    }
    if (pactLevel > 0) {
      maxLevel = Math.max(maxLevel, Math.min(5, Math.ceil(pactLevel / 2)));
    }
  }

  return maxLevel;
}

/**
 * Retorna o maior círculo permitido para o ator conjurar uma magia específica.
 * Respeita magias inatas/à vontade (ex: raciais, Arcano Místico) no nível base sem liberar upcast acima da classe.
 * @param {Actor} actor
 * @param {Item} item
 * @returns {number}
 */
function _getMaxAllowedSpellLevel(actor, item) {
  const baseLevel = item?.system?.level ?? 1;
  const maxUnlocked = _getMaxUnlockedSpellLevel(actor);

  const mode = item?.system?.method ?? item?.system?.preparation?.mode ?? "spell";
  const isInnate = mode === "innate" || mode === "atwill";
  const hasItemUsesOnly = maxUnlocked === 0 && (item?.system?.uses?.max ?? 0) > 0;

  if (isInnate || hasItemUsesOnly) {
    return Math.max(baseLevel, maxUnlocked);
  }
  if (actor?.type === "npc" && maxUnlocked === 0) {
    return baseLevel;
  }
  return maxUnlocked;
}

/**
 * Exibe notificação amigável quando a conjuração é bloqueada por nível de classe.
 */
function _notifySpellLevelBlocked(actor, item, attemptedLevel, maxAllowed) {
  if (maxAllowed <= 0) {
    ui.notifications.warn(game.i18n.format("malha-arcana.dialog.noLevelUnlocked", {
      name: actor.name,
      spell: item.name,
      level: attemptedLevel,
    }));
  } else {
    ui.notifications.warn(game.i18n.format("malha-arcana.dialog.levelBlocked", {
      name: actor.name,
      level: attemptedLevel,
      max: maxAllowed,
    }));
  }
}

Hooks.on("dnd5e.preActivityConsumption", (activity, usageConfig) => {
  const item = activity?.item;
  const actor = item?.actor;
  if (
    actor
    && item?.type === "spell"
    && (item.system?.level ?? 0) > 0
    && _appliesTo(actor)
    && game.settings.get(MODULE_ID, "restrictSpellLevelByClass")
  ) {
    const baseLevel = item.system?.level ?? 1;
    const castLevel = Math.max(baseLevel, _resolveCastLevel(actor, usageConfig, baseLevel));
    const maxAllowed = _getMaxAllowedSpellLevel(actor, item);
    if (castLevel > maxAllowed) {
      _notifySpellLevelBlocked(actor, item, castLevel, maxAllowed);
      return false;
    }
  }

  if (_bypassSlots(item, actor)) {
    _disableSlotConsumption(usageConfig, activity);
  }
  return true;
});

Hooks.on("dnd5e.preUseActivity", (activity, usageConfig) => {
  const item = activity.item;
  const actor = item?.actor;
  if (!actor) return true;

  // Intercept "Ação: Purgar a Malha" feature
  if (_isPurgeItem(item)) {
    _purge(actor);
    return false; // blocks default execution
  }

  // Bloqueio por nível máximo desbloqueado pela classe
  if (
    item?.type === "spell"
    && (item.system?.level ?? 0) > 0
    && _appliesTo(actor)
    && game.settings.get(MODULE_ID, "restrictSpellLevelByClass")
  ) {
    const baseLevel = item.system?.level ?? 1;
    const maxAllowed = _getMaxAllowedSpellLevel(actor, item);
    if (baseLevel > maxAllowed) {
      _notifySpellLevelBlocked(actor, item, baseLevel, maxAllowed);
      return false;
    }
    if (usageConfig?.spell?.slot) {
      const requestedLevel = _resolveCastLevel(actor, usageConfig, baseLevel);
      if (requestedLevel > maxAllowed) {
        usageConfig.spell.slot = `spell${baseLevel}`;
      }
    }
  }

  // Sem espaços de magia: desativa consumo de slot e ajusta chave padrão de nível
  if (_bypassSlots(item, actor)) {
    _disableSlotConsumption(usageConfig, activity);
    usageConfig.spell ??= {};
    const level = item.system?.level ?? 1;
    const current = usageConfig.spell.slot;
    if (!current || !/^spell\d+$/.test(current)) usageConfig.spell.slot = `spell${level}`;
  }

  // Captura flag de Sobrecarga selecionada
  const key = _pendingKey(actor, item);
  if (usageConfig?.malhaOverchannel || pendingOverchannels.get(key)) {
    usageConfig.overchannel = true;
  }

  return true;
});

Hooks.on("dnd5e.postUseActivity", async (activity, usageConfig) => {
  const item = activity.item;
  const actor = item?.actor;
  if (!actor) return;
  if (item.type !== "spell") return;
  if (!_appliesTo(actor)) return;

  const spellLevel = item.system?.level ?? 0;

  // Cantrips — safe, just post a flavor message (once per use)
  if (spellLevel === 0) {
    await ChatMessages.sendCantripSafe(actor, item);
    return;
  }

  const key = _pendingKey(actor, item);
  const isOverchannel = !!(usageConfig?.overchannel || usageConfig?.malhaOverchannel || pendingOverchannels.get(key));
  pendingOverchannels.delete(key);

  const castLevel = Math.max(spellLevel, _resolveCastLevel(actor, usageConfig, spellLevel));

  const isAttackSpell = activity.type === "attack";
  const isSaveSpell = activity.type === "save";

  // Attack spells: the attack roll itself acts as the check
  if (isAttackSpell) {
    pendingSpellAttacks.set(key, {
      castLevel,
      isOverchannel,
      lastTurnProcessed: null,
    });
    ui.notifications.info(game.i18n.format("malha-arcana.roll.attackPrompt", { name: item.name }));
    return;
  }

  await MalhaArcanaRoller.executeCheck(actor, item, castLevel, isAttackSpell, isSaveSpell, { overchannel: isOverchannel });
  if (isOverchannel) {
    activeOverchannels.add(key);
  }
});

/**
 * Resolve o nível de conjuração a partir do usageConfig (dnd5e 6.x).
 * `usageConfig.spell.slot` é uma chave como "spell3" ou "pact".
 * @param {Actor} actor
 * @param {object} usageConfig
 * @param {number} spellLevel - Nível base da magia (fallback)
 * @returns {number}
 */
function _resolveCastLevel(actor, usageConfig, spellLevel) {
  const slotKey = usageConfig?.spell?.slot;
  if (slotKey) {
    const level = actor.system?.spells?.[slotKey]?.level;
    if (Number.isFinite(level) && level > 0) return level;
    const match = /^spell(\d+)$/.exec(slotKey);
    if (match) return parseInt(match[1], 10);
  }
  if (Number.isFinite(usageConfig?.scaling)) return spellLevel + usageConfig.scaling;
  return spellLevel;
}

// ─────────────────────────────────────────────────────────────────
// dnd5e.rollAttack(rolls, { subject, ammoUpdate })
// Processa o ataque de magia como o teste da Malha Arcana
// ─────────────────────────────────────────────────────────────────
Hooks.on("dnd5e.rollAttack", async (rolls, data) => {
  const activity = data?.subject;
  const item = activity?.item;
  if (!item || item.type !== "spell") return;

  const actor = item.actor;
  if (!actor || !_appliesTo(actor)) return;

  if ((item.system?.level ?? 0) === 0) return; // Cantrips are safe

  const key = _pendingKey(actor, item);
  const pending = pendingSpellAttacks.get(key);
  if (!pending) return;

  const roll = rolls?.[0];
  if (!roll) return;

  if (game.settings.get(MODULE_ID, "onlyFirstAttackCheck")) {
    const currentTurnId = game.combat
      ? `${game.combat.id}-${game.combat.round}-${game.combat.turn}`
      : "out-of-combat";
    if (pending.lastTurnProcessed === currentTurnId) return;
    pending.lastTurnProcessed = currentTurnId;
  } else {
    // Sem a opção, cada conjuração consome um único teste
    pendingSpellAttacks.delete(key);
  }

  const isOverchannel = !!pending.isOverchannel;
  await MalhaArcanaRoller.executeAttackCheck(actor, item, roll, pending.castLevel, { overchannel: isOverchannel });
  if (isOverchannel) {
    activeOverchannels.add(key);
  }
});

// ─────────────────────────────────────────────────────────────────
// Sobrecarga Voluntária: Maximização de Dano no D&D 5e
// ─────────────────────────────────────────────────────────────────
Hooks.on("dnd5e.preRollDamage", (activity, rollConfig) => {
  const item = activity?.item;
  const actor = item?.actor;
  if (!actor || !item) return;
  const key = _pendingKey(actor, item);
  if (activeOverchannels.has(key)) {
    if (rollConfig) {
      rollConfig.maximize = true;
      if (Array.isArray(rollConfig.rolls)) {
        for (const r of rollConfig.rolls) {
          r.options ??= {};
          r.options.maximize = true;
        }
      }
    }
  }
});

Hooks.on("dnd5e.rollDamage", (rolls, data) => {
  const activity = data?.subject;
  const item = activity?.item;
  const actor = item?.actor;
  if (!actor || !item) return;
  const key = _pendingKey(actor, item);
  activeOverchannels.delete(key);
});

// ─────────────────────────────────────────────────────────────────
// UI Injection on Actor Sheet (dnd5e 6.x — AppV2, html é HTMLElement)
// Suporte a Personagens (Character) e Monstros (NPC)
// ─────────────────────────────────────────────────────────────────
function _injectMalhaActorSheet(app, html) {
  const actor = app.actor ?? app.document;
  if (!actor || !_appliesTo(actor) || !isSpellcaster(actor)) return;

  // Garante que o personagem tenha a ação de Purgar se tiver magias por classe, raça ou talento
  _ensurePurgeFeat(actor);

  const root = html instanceof HTMLElement ? html : (html?.[0] || html);
  if (!root || !root.querySelector) return;

  const corruption = CorruptionTracker.getCorruption(actor);
  const maxCorruption = 20;

  // Determina o estágio de perigo visual (01-05: Estável, 06-10: Instável, 11-15: Crítico, 16-20: Catastrófico)
  let dangerClass = "ma-danger-low";
  let dangerLabel = game.i18n.localize("malha-arcana.sheet.dangerLow");
  if (corruption >= 16) {
    dangerClass = "ma-danger-catastrophic";
    dangerLabel = game.i18n.localize("malha-arcana.sheet.dangerCatastrophic");
  } else if (corruption >= 11) {
    dangerClass = "ma-danger-critical";
    dangerLabel = game.i18n.localize("malha-arcana.sheet.dangerCritical");
  } else if (corruption >= 6) {
    dangerClass = "ma-danger-warning";
    dangerLabel = game.i18n.localize("malha-arcana.sheet.dangerWarning");
  }

  const ruptureChance = corruption * 5;
  const tooltipText = game.i18n.format("malha-arcana.sheet.tooltip", {
    corruption,
    max: maxCorruption,
    stage: dangerLabel,
    chance: ruptureChance,
  });

  // 1. Injeção do Mini-Badge no Cabeçalho da Ficha
  const header = root.querySelector(".sheet-header .header-details, .sheet-header .character-details, .sheet-header");
  if (header) {
    header.querySelector(".ma-header-corruption-badge")?.remove();
    const badge = document.createElement("div");
    badge.className = `ma-header-corruption-badge ${dangerClass}`;
    badge.setAttribute("data-tooltip", tooltipText);
    badge.setAttribute("data-tooltip-direction", "DOWN");
    badge.innerHTML = `
      <i class="fa-solid fa-meteor"></i>
      <span class="ma-badge-title">${game.i18n.localize("malha-arcana.sheet.barTitle")}:</span>
      <strong class="ma-badge-val">${corruption}/${maxCorruption}</strong>
    `;

    badge.addEventListener("click", async (ev) => {
      ev.preventDefault();
      if (ev.shiftKey) {
        await _purge(actor);
      } else {
        const spellTabBtn = root.querySelector('.tabs [data-tab="spells"], [data-action="tab"][data-tab="spells"]');
        if (spellTabBtn) spellTabBtn.click();
      }
    });

    header.appendChild(badge);
  }

  // 2. Injeção da Barra de Corrupção na Aba de Magias
  const spellbookTab = root.querySelector('.tab[data-tab="spells"], .tab.spells');
  if (!spellbookTab) return;

  // Evita duplicar a barra em re-renders parciais
  spellbookTab.querySelector(".malha-arcana-corruption-bar")?.remove();

  const isEditMode = !!app.isEditable;
  const bar = document.createElement("div");
  bar.className = `malha-arcana-corruption-bar ${dangerClass}`;
  bar.setAttribute("data-tooltip", tooltipText);
  bar.setAttribute("data-tooltip-direction", "UP");

  const barTitle = game.i18n.localize("malha-arcana.sheet.barTitle");
  const riskLabel = game.i18n.localize("malha-arcana.sheet.riskLabel");
  const purgeBtnText = game.i18n.localize("malha-arcana.sheet.purgeBtn");
  const purgeTooltipText = game.i18n.localize("malha-arcana.sheet.purgeTooltip");

  if (isEditMode) {
    bar.innerHTML = `
      <div class="ma-bar-header">
        <span class="ma-bar-title"><i class="fa-solid fa-meteor"></i> ${barTitle}</span>
        <span class="ma-bar-status">${dangerLabel} (${riskLabel}: ${ruptureChance}%)</span>
      </div>
      <div class="ma-bar-meter-row">
        <div class="ma-bar-container">
          <div class="ma-bar-fill" style="width: ${(corruption / maxCorruption) * 100}%;"></div>
          <div class="ma-bar-text-edit">
            <span>${barTitle}:</span>
            <input type="number" class="ma-corruption-input" min="0" max="20" value="${corruption}" title="${purgeTooltipText}">
            <span>/ ${maxCorruption}</span>
          </div>
        </div>
        <button type="button" class="ma-purge-btn" data-tooltip="${purgeTooltipText}">
          <i class="fa-solid fa-om"></i> <span>${purgeBtnText}</span>
        </button>
      </div>
    `;
    const input = bar.querySelector(".ma-corruption-input");
    input.addEventListener("change", async (ev) => {
      const val = parseInt(ev.target.value, 10);
      if (!isNaN(val)) {
        await CorruptionTracker.setCorruption(actor, val);
        ui.notifications.info(game.i18n.format("malha-arcana.sheet.updatedNotification", { name: actor.name, val }));
      }
    });
  } else {
    bar.innerHTML = `
      <div class="ma-bar-header">
        <span class="ma-bar-title"><i class="fa-solid fa-meteor"></i> ${barTitle}</span>
        <span class="ma-bar-status">${dangerLabel} (${riskLabel}: ${ruptureChance}%)</span>
      </div>
      <div class="ma-bar-meter-row">
        <div class="ma-bar-container">
          <div class="ma-bar-fill" style="width: ${(corruption / maxCorruption) * 100}%;"></div>
          <span class="ma-bar-text">${game.i18n.localize("malha-arcana.corruption.label")}: ${corruption}/${maxCorruption} (${dangerLabel})</span>
        </div>
        <button type="button" class="ma-purge-btn" data-tooltip="${purgeTooltipText}">
          <i class="fa-solid fa-om"></i> <span>${purgeBtnText}</span>
        </button>
      </div>
    `;
  }

  spellbookTab.prepend(bar);

  bar.querySelector(".ma-purge-btn").addEventListener("click", async (ev) => {
    ev.preventDefault();
    const feat = actor.items.find((i) => i.type === "feat" && _isPurgeItem(i));
    if (feat?.system?.activities?.size) {
      feat.use();
    } else {
      await _purge(actor);
    }
  });
}

Hooks.on("renderCharacterActorSheet", _injectMalhaActorSheet);
Hooks.on("renderNPCActorSheet", _injectMalhaActorSheet);

// ─────────────────────────────────────────────────────────────────
// Auto-add Purge Feat para conjuradores (classes, subclasses, raças, talentos e magias)
// ─────────────────────────────────────────────────────────────────
async function _ensurePurgeFeat(actor) {
  if (!actor || !actor.isOwner || !_appliesTo(actor) || !isSpellcaster(actor)) return;

  const lockKey = actor.uuid || actor.id;
  if (!lockKey || _purgeFeatLocks.has(lockKey)) return;
  _purgeFeatLocks.add(lockKey);

  try {
    const existingFeats = actor.items.filter((i) => i.type === "feat" && _isPurgeItem(i));
    if (existingFeats.length > 1) {
      const duplicateIds = existingFeats.slice(1).map((i) => i.id);
      await actor.deleteEmbeddedDocuments("Item", duplicateIds);
      return;
    }
    if (existingFeats.length === 1) return;

    const localizedName = game.i18n.localize("malha-arcana.purge.name");
    const featName = localizedName && localizedName !== "malha-arcana.purge.name"
      ? localizedName
      : PURGE_NAMES[0];

    const itemData = {
      _id: PURGE_ITEM_ID,
      name: featName,
      type: "feat",
      img: "icons/magic/light/explosion-star-glow-silhouette.webp",
      flags: {
        [MODULE_ID]: { isPurgeFeat: true },
      },
      system: {
        description: { value: game.i18n.localize("malha-arcana.purge.description") },
        activities: {
          [PURGE_ACTIVITY_ID]: {
            _id: PURGE_ACTIVITY_ID,
            type: "utility",
            activation: { type: "action", value: 1 },
          },
        },
      },
    };

    const created = await Item.create(itemData, { parent: actor, keepId: true });
    if (created) {
      ui.notifications.info(game.i18n.format("malha-arcana.sheet.autoAddNotification", { name: actor.name }));
    }
  } catch (err) {
    // Se outro cliente criou o mesmo _id simultaneamente, ignora silenciosamente
    const alreadyExists = actor.items.some((i) => i.type === "feat" && _isPurgeItem(i));
    if (!alreadyExists) {
      console.warn(`${MODULE_ID} | Falha ao adicionar característica de Purga em ${actor.name}:`, err);
    }
  } finally {
    _purgeFeatLocks.delete(lockKey);
  }
}

Hooks.on("createItem", async (item, options, userId) => {
  if (game.user.id !== userId) return;
  if (!item.parent || item.parent.documentName !== "Actor") return;
  if (_isPurgeItem(item)) return;

  const actor = item.parent;
  if (!_appliesTo(actor)) return;

  const relevantTypes = ["class", "subclass", "spell", "feat", "race", "background", "equipment", "consumable"];
  if (!relevantTypes.includes(item.type)) return;

  await _ensurePurgeFeat(actor);
});


/**
 * Garante que a RollTable oficial da Ruptura Arcana exista na aba de Tabelas do mundo para o Mestre.
 */
async function _ensureWorldRupturaTable() {
  if (!game.user.isGM) return;
  const tableName = "Ruptura Arcana";
  const existing = game.tables.getName(tableName);

  const resultType = CONST.TABLE_RESULT_TYPES?.TEXT ?? "text";
  const results = RUPTURA_100_EFFECTS.map((item) => ({
    type: resultType,
    name: item.title,
    description: item.description,
    text: `<strong>${item.title}</strong><br/>${item.description}`,
    weight: 1,
    range: [item.roll, item.roll],
    drawn: false,
    img: item.img || "icons/magic/lightning/bolt-strike-blue.webp"
  }));

  // Se a tabela ja existe com 100 resultados, verifica se precisa atualizar para os ícones temáticos
  if (existing && existing.results.size >= 100) {
    const hasOldGenericIcons = Array.from(existing.results).every((r) => !r.img || r.img.includes("spell-strike-spark-purple"));
    if (!hasOldGenericIcons) return;
    console.log("malha-arcana | Atualizando tabela 'Ruptura Arcana' do mundo com os novos ícones temáticos...");
    await existing.deleteEmbeddedDocuments("TableResult", existing.results.map((r) => r.id));
    await existing.createEmbeddedDocuments("TableResult", results);
    return;
  }

  // Se ja existe uma tabela antiga com menos de 100 resultados, atualiza para a nova completa de 100
  if (existing) {
    console.log("malha-arcana | Atualizando tabela 'Ruptura Arcana' do mundo para os 100 efeitos únicos...");
    await existing.deleteEmbeddedDocuments("TableResult", existing.results.map((r) => r.id));
    await existing.createEmbeddedDocuments("TableResult", results);
    return;
  }

  // Se nao existe, cria com os 100 efeitos unicos
  await RollTable.create({
    name: tableName,
    description: "Tabela oficial de Desastres Mágicos (1d100) da Malha Arcana com 100 efeitos únicos (1 a 100). Totalmente editável pelo Mestre!",
    results,
    formula: "1d100",
    replacement: true,
    displayRoll: true,
    img: "icons/magic/lightning/bolt-strike-blue.webp"
  });
  console.log("malha-arcana | Tabela 'Ruptura Arcana' com 100 efeitos únicos criada na aba de Tabelas do mundo.");
}

/**
 * Rotina de limpeza única: remove a pasta de teste legada e seus personagens caso existam.
 */
async function _cleanupTestCharacters() {
  if (!game.user.isGM) return;

  const folderName = "Malha Arcana — Personagens de Teste";
  const folder = game.folders.find((f) => f.type === "Actor" && f.name === folderName);

  const testActorNames = [
    "Elena Sombrévora (Arquimaga Evocadora - Nível 17)",
    "Irmão Theron (Sumo Sacerdote Solar - Nível 17)",
    "Malakor o Sussurrante (Bruxo do Olho Cósmico - Nível 17)",
    "Lyra das Cordas Eternas (Barda Celestial - Nível 16)",
    "Kaelen Chama-Primordial (Feiticeiro Dracônico - Nível 17)"
  ];

  const actorsToDelete = game.actors.filter((a) => {
    if (folder && a.folder?.id === folder.id) return true;
    if (testActorNames.includes(a.name)) return true;
    return false;
  });

  for (const actor of actorsToDelete) {
    try {
      console.log(`malha-arcana | Removendo ator de teste legado: "${actor.name}"...`);
      await actor.delete();
    } catch (err) {
      console.warn(`malha-arcana | Erro ao remover ator de teste:`, err);
    }
  }

  if (folder) {
    try {
      console.log(`malha-arcana | Removendo pasta de teste legada "${folderName}"...`);
      await folder.delete();
    } catch (err) {
      console.warn(`malha-arcana | Erro ao remover pasta de teste:`, err);
    }
  }
}

/**
 * Remove cópias duplicadas legadas de "Ação: Purgar a Malha" nos atores do mundo.
 */
async function _deduplicateWorldPurgeFeats() {
  if (!game.user.isGM) return;
  for (const actor of game.actors) {
    const feats = actor.items.filter((i) => i.type === "feat" && _isPurgeItem(i));
    if (feats.length > 1) {
      const duplicateIds = feats.slice(1).map((i) => i.id);
      await actor.deleteEmbeddedDocuments("Item", duplicateIds);
      console.log(`${MODULE_ID} | Removidas ${duplicateIds.length} cópia(s) duplicada(s) de Purgar a Malha em "${actor.name}".`);
    }
  }
}

// ─────────────────────────────────────────────────────────────────
// UI / UX: Prévia de Risco da Malha no Diálogo de Conjuração
// ─────────────────────────────────────────────────────────────────
Hooks.on("renderActivityUsageDialog", (dialog, html) => {
  const activity = dialog.activity;
  const item = activity?.item;
  const actor = item?.actor;
  if (!actor || item?.type !== "spell" || (item.system?.level ?? 0) === 0 || !_appliesTo(actor)) return;

  const currentCorruption = CorruptionTracker.getCorruption(actor);
  const baseSpellLevel = item.system?.level ?? 1;

  const form = html.querySelector("form") || html;

  // 1. DEDUPLICAÇÃO: remove instâncias anteriores de prévia e sobrecarga (ocorre quando o diálogo re-renderiza via submitOnChange)
  form.querySelectorAll(".malha-dialog-preview").forEach((el) => el.remove());
  form.querySelectorAll(".malha-overchannel-group").forEach((el) => el.remove());

  // 2. Se a opção de desativar espaços de magia estiver ativa:
  const bypass = game.settings.get(MODULE_ID, "disableSpellSlots");
  if (bypass) {
    // Remove avisos nativos do dnd5e de falta de slots ("Você não possui espaços de magia...")
    const notes = html.querySelectorAll(".note.warn, .notification.warning, .alert-warning");
    notes.forEach((n) => {
      const txt = (n.textContent || "").toLowerCase();
      if (txt.includes("espaços de magia") || txt.includes("slots")) {
        n.remove();
      }
    });

    // Oculta o checkbox de "Consumir Espaço de Magia?"
    const consumeSlotInput = html.querySelector('input[name="consume.spellSlot"]');
    if (consumeSlotInput) {
      consumeSlotInput.checked = false;
      const group = consumeSlotInput.closest(".form-group");
      if (group) group.style.display = "none";
    }
  }

  // 3. Dropdown de Escalonamento / Upcast
  const slotSelect = html.querySelector('select[name="spell.slot"]');
  let selectedLevel = baseSpellLevel;

  const restrictByClass = game.settings.get(MODULE_ID, "restrictSpellLevelByClass");
  const upperBound = restrictByClass
    ? Math.max(baseSpellLevel, _getMaxAllowedSpellLevel(actor, item))
    : 9;

  const _getOptionLevel = (optValue) => {
    const m = /^spell(\d+)$/.exec(optValue || "");
    if (m) return parseInt(m[1], 10);
    if (optValue === "pact") return actor.system?.spells?.pact?.level || 0;
    return 0;
  };

  if (slotSelect) {
    const prevValue = slotSelect.value;
    const existingByValue = new Map();
    for (const opt of Array.from(slotSelect.options)) {
      if (!opt.value) continue;
      const optLevel = _getOptionLevel(opt.value);
      if (!restrictByClass || optLevel <= upperBound) {
        existingByValue.set(opt.value, opt);
      }
    }

    if (bypass) {
      slotSelect.innerHTML = "";
      for (let lvl = baseSpellLevel; lvl <= upperBound; lvl++) {
        const val = `spell${lvl}`;
        const existingOpt = existingByValue.get(val);
        if (existingOpt) {
          existingOpt.disabled = false;
          slotSelect.appendChild(existingOpt);
        } else {
          const opt = document.createElement("option");
          opt.value = val;
          opt.textContent = game.i18n.format("malha-arcana.dialog.spellLevelOption", { level: lvl });
          slotSelect.appendChild(opt);
        }
      }

      const pactOpt = existingByValue.get("pact");
      const pactLevel = actor.system?.spells?.pact?.level || 0;
      if (pactOpt && pactLevel >= baseSpellLevel && (!restrictByClass || pactLevel <= upperBound)) {
        pactOpt.disabled = false;
        slotSelect.appendChild(pactOpt);
      }
    } else if (restrictByClass) {
      for (const opt of Array.from(slotSelect.options)) {
        if (!opt.value) continue;
        const optLevel = _getOptionLevel(opt.value);
        if (optLevel > upperBound) {
          opt.remove();
        }
      }
    }

    const availableValues = Array.from(slotSelect.options).map((o) => o.value);
    if (prevValue && availableValues.includes(prevValue)) {
      slotSelect.value = prevValue;
    } else if (availableValues.includes(`spell${baseSpellLevel}`)) {
      slotSelect.value = `spell${baseSpellLevel}`;
    } else if (slotSelect.options.length > 0) {
      slotSelect.selectedIndex = 0;
    }

    if (dialog.usageConfig?.spell && slotSelect.value) {
      dialog.usageConfig.spell.slot = slotSelect.value;
    }

    const resolvedOptLevel = _getOptionLevel(slotSelect.value);
    if (resolvedOptLevel > 0) selectedLevel = resolvedOptLevel;
  }

  const dc = 10 + selectedLevel;
  const nextCorruption = Math.min(20, currentCorruption + 1);
  const ruptureChance = nextCorruption * 5;

  const previewBox = document.createElement("div");
  previewBox.className = "malha-dialog-preview";
  previewBox.innerHTML = `
    <div class="malha-dialog-header">
      <i class="fas fa-meteor"></i> <strong>${game.i18n.localize("malha-arcana.dialog.title")}</strong>
    </div>
    <div class="malha-dialog-body">
      <div class="malha-dialog-row">
        <span>${game.i18n.localize("malha-arcana.dialog.dcLabel")}</span>
        <strong class="ma-preview-dc">${dc} (${game.i18n.format("malha-arcana.dialog.dcFormula", { dc, level: selectedLevel })})</strong>
      </div>
      <div class="malha-dialog-row">
        <span>${game.i18n.localize("malha-arcana.dialog.resultCorruption")}</span>
        <strong>${nextCorruption}/20</strong>
      </div>
      <div class="malha-dialog-row" style="color: #f87171;">
        <span>${game.i18n.localize("malha-arcana.dialog.ruptureRisk")}</span>
        <strong>d20 ≤ ${nextCorruption} (${ruptureChance}%)</strong>
      </div>
    </div>
  `;

  // Insere a prévia dentro do formulário antes dos botões de envio
  form.appendChild(previewBox);

  // Sobrecarga Voluntária (Overchanneling)
  const enableOverchannel = game.settings.get(MODULE_ID, "enableOverchannel") ?? true;
  if (enableOverchannel) {
    const key = _pendingKey(actor, item);
    const wasChecked = !!pendingOverchannels.get(key);

    const overchannelGroup = document.createElement("div");
    overchannelGroup.className = "form-group malha-overchannel-group";
    overchannelGroup.style.cssText = "margin-top: 8px; padding: 6px 10px; background: rgba(168, 85, 247, 0.1); border: 1px solid rgba(168, 85, 247, 0.3); border-radius: 4px;";
    overchannelGroup.innerHTML = `
      <label style="display: flex; align-items: center; gap: 8px; cursor: pointer; font-weight: bold; color: #d8b4fe;">
        <input type="checkbox" name="malhaOverchannel" id="ma-overchannel-input" style="margin: 0; width: 16px; height: 16px; accent-color: #a855f7;" ${wasChecked ? "checked" : ""}>
        <span>⚡ ${game.i18n.localize("malha-arcana.dialog.overchannel")}</span>
      </label>
      <p class="notes" style="margin: 4px 0 0 24px; font-size: 11px; color: #cbd5e1; line-height: 1.3;">
        ${game.i18n.localize("malha-arcana.dialog.overchannelHint")}
      </p>
    `;
    form.appendChild(overchannelGroup);

    const input = overchannelGroup.querySelector('input[name="malhaOverchannel"]');
    if (input) {
      input.addEventListener("change", (ev) => {
        pendingOverchannels.set(key, ev.target.checked);
        if (dialog.usageConfig) {
          dialog.usageConfig.overchannel = ev.target.checked;
        }
      });
    }
  }

  // Ao alterar o dropdown no formulário, atualiza a CD em tempo real
  if (slotSelect) {
    slotSelect.addEventListener("change", (ev) => {
      let lvl = baseSpellLevel;
      const val = ev.target.value;
      const m = /^spell(\d+)$/.exec(val);
      if (m) lvl = parseInt(m[1], 10);
      else if (val === "pact") lvl = actor.system?.spells?.pact?.level || baseSpellLevel;

      const newDC = 10 + lvl;
      const dcEl = previewBox.querySelector(".ma-preview-dc");
      if (dcEl) dcEl.textContent = `${newDC} (${game.i18n.format("malha-arcana.dialog.dcFormula", { dc: newDC, level: lvl })})`;
    });
  }
});