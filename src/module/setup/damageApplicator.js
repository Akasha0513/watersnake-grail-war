const REGEX_EXPANDED_INLINE_ROLL = /.*=\s(\d+)/gm;

export class DamageApplicator {

  getRollValue(roll) {
    if (Number.isInteger(roll)) {
      return roll;
    }
    if (roll instanceof Roll) {
      return roll.total;
    }
    // Try the regex for expanded rolls.
    let match = REGEX_EXPANDED_INLINE_ROLL.exec(roll[0].innerText);
    if (match) return Number.parseInt(match[1]);
    // Regex failed to match, try grabbing the inner text.
    match = Number.parseInt(roll[0].innerText.trim());
    return match || 0;  // Fallback if we failed to parse
  }

  getTargets(targetType) {
    const targets = targetType === 'targeted'
      ? [...game.user.targets]
      : (canvas?.tokens?.controlled ?? []);

    if (!targets || targets?.length < 1) {
      ui.notifications.warn(game.i18n.localize(`ARCHMAGE.UI.${targetType === 'targeted' ? 'noTarget' : 'noToken'}`));
      return [];
    }

    return targets;
  }

  /**
   * 성배전쟁 피해 정산 파이프라인: SP → 임시 체력(hp.temp) → HP(hp.value).
   * - SP(sp.max > 0 && sp.value > 0) 우선 삭감 (ignoreSp=true 시 건너뜀: 화상·출혈·기회공격 등).
   * - SP가 0 이하로 파괴되면 최대 HP 10%(일반 마스터·NPC는 5%) 추가 피해 후 SP 최대치 회복.
   * - SP 초과분 + 파괴 추가 피해는 임시 체력에서 먼저 차감하고, 남은 분량을 HP에서 차감.
   */
  static computeDamage(actor, amount, { ignoreSp = false } = {}) {
    const dmg = Math.max(0, Number(amount) || 0);
    const attrs = actor?.system?.attributes ?? {};
    const spVal = Number(attrs.sp?.value) || 0;
    const spMax = Number(attrs.sp?.max) || 0;
    const hpTemp = Number(attrs.hp?.temp) || 0;
    const hpVal = Number(attrs.hp?.value) || 0;
    const hpMax = Number(attrs.hp?.max) || 0;

    if (dmg <= 0) {
      return {
        updates: {},
        spUsed: 0, spBroken: false, breakBonus: 0,
        tempUsed: 0, hpDamage: 0,
        nextSp: spVal, nextTemp: hpTemp, nextHp: hpVal
      };
    }

    let spUsed = 0;
    let spBroken = false;
    let breakBonus = 0;
    let nextSp = spVal;
    let postSpDmg = dmg;

    if (!ignoreSp && spMax > 0 && spVal > 0) {
      spUsed = Math.min(spVal, dmg);
      const spAfter = spVal - spUsed;
      const overflow = dmg - spUsed;
      if (spAfter <= 0) {
        spBroken = true;
        const isServantLike = actor.type === 'character'
          || ['three', 'sorcery'].includes(actor.system?.details?.masterAsServant?.value);
        breakBonus = hpMax > 0 ? Math.floor(hpMax * (isServantLike ? 0.1 : 0.05)) : 0;
        nextSp = spMax;
        postSpDmg = overflow + breakBonus;
      } else {
        nextSp = spAfter;
        postSpDmg = 0;
      }
    }

    const curTemp = Math.max(0, hpTemp);
    const tempUsed = Math.min(curTemp, postSpDmg);
    const nextTemp = curTemp - tempUsed;
    const hpDamage = postSpDmg - tempUsed;
    const nextHp = hpVal - hpDamage;

    const updates = {};
    if (nextSp !== spVal) updates["system.attributes.sp.value"] = nextSp;
    if (nextTemp !== hpTemp) updates["system.attributes.hp.temp"] = nextTemp;
    if (nextHp !== hpVal) updates["system.attributes.hp.value"] = nextHp;

    return {
      updates,
      spUsed, spBroken, breakBonus,
      tempUsed, hpDamage,
      nextSp, nextTemp, nextHp
    };
  }

  static async applyDamageToActor(actor, amount, { ignoreSp = false } = {}) {
    if (!actor) return null;
    const plan = DamageApplicator.computeDamage(actor, amount, { ignoreSp });
    if (Object.keys(plan.updates).length > 0) {
      await actor.update(plan.updates, { grailDamage: plan });
    } else if (plan.spBroken) {
      // SP가 가득 찬 상태에서 딱 파괴되고 추가 피해 0인 드문 케이스에도 스크롤 텍스트 알림
      actor._showScrollingText?.(0, "SP 파괴! (회복)", { anchor: CONST.TEXT_ANCHOR_POINTS.TOP, fill: 0xf0c24b });
    }
    return plan;
  }

  asDamage(roll, modifier = 1, targetType = 'selected', { ignoreSp = false } = {}) {
    let toApply = this.getRollValue(roll);

    if (game.settings.get('watersnake-grail-war', 'roundUpDamageApplication')) {
      toApply = Math.ceil(toApply * modifier);
    }
    else {
      toApply = Math.floor(toApply * modifier);
    }

    const targets = this.getTargets(targetType);
    // Apply damage if user is a GM or controls the selected token.
    if (game.user.isGM || targetType === 'selected') {
      targets.forEach(token => {
        if (!token.actor) return;
        DamageApplicator.applyDamageToActor(token.actor, toApply, { ignoreSp });
      });
    }
    // Otherwise, emit a socket so that a GM user can apply it.
    else {
      game.socket.emit('system.watersnake-grail-war', {
        type: 'applyDamageHealing',
        uuids: targets.map(t => t.document.uuid),
        attr: 'system.attributes.hp.value',
        operation: 'damage',
        value: toApply,
        ignoreSp,
      });
    }
  }

  asDamageIgnoreSp(roll, modifier = 1, targetType = 'selected') {
    return this.asDamage(roll, modifier, targetType, { ignoreSp: true });
  }

  asHealing(roll, modifier = 1, targetType = 'selected') {
    let toApply = this.getRollValue(roll);

    if (game.settings.get('watersnake-grail-war', 'roundUpDamageApplication')) {
      toApply = Math.ceil(toApply * modifier);
    }
    else {
      toApply = Math.floor(toApply * modifier);
    }

    const targets = this.getTargets(targetType);
    // Apply damage if user is a GM.
    if (game.user.isGM || targetType === 'selected') {
      targets.forEach(token => {
        let actorData = foundry.utils.duplicate(token.actor);
        token.actor.update({
          "system.attributes.hp.value": Math.max(0, actorData.system.attributes.hp.value) + toApply,
        });
      });
    }
    // Otherwise, emit a socket so that a GM user can apply it.
    else {
      game.socket.emit('system.watersnake-grail-war', {
        type: 'applyDamageHealing',
        uuids: targets.map(t => t.document.uuid),
        attr: 'system.attributes.hp.value',
        operation: 'healing',
        value: toApply,
      });
    }
  }

  asTempHealth(roll, modifier = 1, targetType = 'selected') {
    let toApply = this.getRollValue(roll);
    if (game.settings.get('watersnake-grail-war', 'roundUpDamageApplication')) {
      toApply = Math.ceil(toApply * modifier);
    }
    else {
      toApply = Math.floor(toApply * modifier);
    }
    const targets = this.getTargets(targetType);
    // Apply damage if user is a GM.
    if (game.user.isGM || targetType === 'selected') {
      targets.forEach(token => {
        const hp = {...token.actor.system.attributes.hp};
        if (isNaN(hp.temp) || hp.temp === undefined) hp.temp = 0;
        hp.temp = Math.max(hp.temp, toApply);
        token.actor.update({
          "system.attributes.hp.temp": hp.temp,
        });
      });
    }
    // Otherwise, emit a socket so that a GM user can apply it.
    else {
      game.socket.emit('system.watersnake-grail-war', {
        type: 'applyDamageHealing',
        uuids: targets.map(t => t.document.uuid),
        attr: 'system.attributes.hp.temp',
        operation: 'tempHealing',
        value: toApply,
      });
    }
  }

  /**
   * Callback to reroll dice
   * 
   * If an inline dice roll or standard dice roll is passed into the callback,
   * this will reroll the dice, update the DOM, and then push out an update
   * to the message document for storage.
   * 
   * @param html jQuery object passed by the callback.
   */
  static async rerollDice(html) {
    const element = html[0];
    const rollRaw = element.dataset?.roll ?? false;
    // If there's a roll data prop, proceed.
    if (rollRaw) {
      // Build a new copy of the roll.
      const roll = Roll.fromJSON(unescape(rollRaw));
      // Get the actor and message.
      const actorElement = element.closest('[data-actor-uuid]');
      const messageElement = element.closest('[data-message-id]');
      const actor = actorElement?.dataset?.actorUuid ? await fromUuid(actorElement.dataset.actorUuid) : false;
      const message = messageElement?.dataset?.messageId ? game.messages.get(messageElement.dataset.messageId) : false;

      // Only proceed if those were valid.
      if (actor && message) {
        // Reroll and store.
        const rollData = actor.getRollData();
        roll.data = rollData;
        const newRoll = await roll.reroll();
        // Show Dice So Nice roll.
        if (game.dice3d) {
          const chatData = {
            whisper: message.whisper,
            blind: message.blind,
            speaker: message.speaker,
          };
          await game.holygrailwar.ArchmageUtility.show3DDiceForRoll(newRoll, chatData, messageElement.dataset.messageId)
        }
        // Apply changes to the DOM.
        const rollContent = element.innerHTML.replace(/(<\/i>)(\s*)(\d+)/g, (full, p1, p2, p3) => `${p1}${p2}${newRoll.total}`);
        element.dataset.roll = escape(JSON.stringify(newRoll.toJSON()));
        element.innerHTML = rollContent;
        // Force the context closed since we just manipulated the DOM.
        if (ui.context) {
          ui.context.close();
        }
        // Add a short timeout to allow the DOM to update before updating the message document.
        setTimeout(() => {
          const contentElement = element.closest('[data-actor-uuid]');
          if (contentElement) {
            message.update({content: contentElement.outerHTML});
          }
        }, 250);
      }
    }
    // Otherwise, handle general purpose rolls.
    else {
      const rollFormula = element.querySelector('.dice-formula')?.innerText ?? false;
      if (rollFormula) {
        const messageElement = element.closest('[data-message-id]');
        const message = messageElement?.dataset?.messageId ? game.messages.get(messageElement.dataset.messageId) : false;
        const newRoll = new Roll(rollFormula);
        await newRoll.evaluate();
        // Show Dice So Nice roll.
        if (game.dice3d) {
          const chatData = {
            whisper: message.whisper,
            blind: message.blind,
            speaker: message.speaker,
          };
          await game.holygrailwar.ArchmageUtility.show3DDiceForRoll(newRoll, chatData, messageElement.dataset.messageId)
        }
        // Replace the roll contents of the chat message.
        const content = await newRoll.render();
        const contentElement = document.createElement('div');
        contentElement.innerHTML = content.trim();
        contentElement.querySelector('.dice-roll').classList.add('dice-roll--archmage');
        element.outerHTML = contentElement.innerHTML;
        // Force the context closed since we just manipulated the DOM.
        if (ui.context) {
          ui.context.close();
        }
        // Add a short timeout to allow the DOM to update before updating the message document.
        setTimeout(() => {
          const wrapperElement = messageElement.querySelector('.message-content');
          if (wrapperElement) {
            message.update({content: wrapperElement.innerHTML});
          }
        }, 250);
      }
    }
  }
}
