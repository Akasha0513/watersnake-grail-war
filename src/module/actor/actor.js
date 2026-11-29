import { ArchmageUtility } from '../setup/utility-classes.js';

// ActiveEffect 변동 직전 파생 최대 자원 스냅샷(WeakMap: reset() 영향 무관, 메모리 누수 없음)
const _pendingMaxSnapshots = new WeakMap();

/**
 * Extend the base Actor class to implement additional logic specialized for the system.
 */
export class ActorArchmage extends Actor {

  /** @override */
  async rollInitiative({createCombatants=false, rerollInitiative=false, initiativeOptions={}}={}) {
    // Obtain (or create) a combat encounter
    let combat = game.combat;
    if ( !combat ) {
      if ( game.user.isGM && canvas.scene ) {
        combat = await game.combats.object.create({scene: canvas.scene.id, active: true});
      }
      else {
        ui.notifications.warn(game.i18n.localize("COMBAT.NoneActive"));
        return null;
      }
    }

    // Create new combatants
    if ( createCombatants ) {
      const tokens = this.isToken ? [this.token] : this.getActiveTokens();
      const createData = tokens.reduce((arr, t) => {
        if ( t.inCombat ) return arr;
        arr.push({tokenId: t.id, hidden: t.hidden});
        return arr;
      }, []);
      await combat.createEmbeddedDocuments("Combatant", createData);
    }

    // Iterate over combatants to roll for
    const combatantIds = combat.combatants.reduce((arr, c) => {
      if ( !c.actor ) return arr;
      if ( (c.actor.id !== this.id) || (this.isToken && (c.tokenId !== this.token.id)) ) return arr;
      if ( c.initiative && !rerollInitiative ) return arr;
      arr.push(c.id);
      return arr;
    }, []);
    return combatantIds.length ? combat.rollInitiative(combatantIds, initiativeOptions) : combat;
  }

  /**
   * Augment the basic actor data with additional dynamic data.
   * @param {Object} actorData The actor to prepare.
   *
   * @return {undefined}
   */
  prepareData() {
    // Reset all derived and effects data.
    //this.reset();
    this.overrides = {};

    // AE formula 해석용 롤데이터 캐시 — prepare 구간 동안만 활성.
    // (formula AE마다 getRollData 풀 클론을 반복하던 비용 절감. 구간 밖 호출은 매번 신선한 값.)
    this._formulaRollDataCache = null;
    this._formulaCacheActive = true;

    // 능력치 상시보정(flatBonus: 서번트 클래스 보정·마스터 패러미터 등)을 _source 수치에 먼저 합산.
    // → 이후 능력치 AE가 그 위에 적용됨: ADD(강화)는 가산, OVERRIDE(빈약 등)는 덮어써서 보정 무시(E(3) 고정).
    if (this.type === 'character' || this.type === 'master' || this.type === 'npc') {
      for (const [k, abl] of Object.entries(this.system.abilities ?? {})) {
        // 상시보정(flatBonus): AE로 대체(override) 또는 기존값 + 증감(add). 18 상한 대상.
        const fbOver = this._effectOverride(`abilities.${k}.flatBonus`);
        abl.flatBonus = (fbOver !== null ? fbOver : (Number(abl.flatBonus) || 0)) + this._effectAdd(`abilities.${k}.flatBonus`);
        // ±개수(rerollPlus): AE로 대체 또는 기존값 + 증감. (표기용)
        const rpOver = this._effectOverride(`abilities.${k}.rerollPlus`);
        abl.rerollPlus = (rpOver !== null ? rpOver : (Number(abl.rerollPlus) || 0)) + this._effectAdd(`abilities.${k}.rerollPlus`);
        // 기반수치 대체(AE override): 있으면 _source 대신 그 값을 기반으로. 이후 강화(flatBonus·ADD AE)는 누적.
        const baseOv = this._effectOverride(`abilities.${k}.base`);
        const base = baseOv !== null ? baseOv : (Number(abl.value) || 0);
        let v = base + abl.flatBonus;
        // 상시보정(+)으로는 능력치 수치 18을 초과할 수 없음(AE 상시보정 포함). 기본값 자체는 안 깎음.
        if (abl.flatBonus > 0) v = Math.max(base, Math.min(v, 18));
        abl.value = v;
      }
    }

    // Apply active effects in group 0 (ability scores, base attributes).
    this.applyActiveEffects('pre');

    // Prepare data, items, derived data, and effects.
    this.prepareBaseData();

    // Apply activeEffects in group 1 (most properties).
    this.applyActiveEffects('default');
    // 기본 준비로 상태가 바뀌었으므로 캐시 무효화 후 파생 계산.
    this._formulaRollDataCache = null;
    this.prepareDerivedData();

    // Apply activeEffects to group 2 (standardBonuses).
    this.applyActiveEffects('post');

    this._formulaCacheActive = false;
    this._formulaRollDataCache = null;
  }

  /** @inheritdoc */
  prepareBaseData() {
    // Get the Actor's data object
    const actorData = this;
    if (!actorData.img) actorData.img = CONST.DEFAULT_TOKEN;
    if (!actorData.name) actorData.name = actorData.type;

    const data = actorData.system;

    // Initialize the model for data calculations.
    let model = game.data.model.Actor[actorData.type];

    // Level, experience, and proficiency
    data.attributes.level.value = parseInt(data.attributes.level.value);
    // Set a copy of level in details in order to mimic 5e's data structure.
    data.details.level = data.attributes.level;

    // Fallback for attack modifier and defenses
    if (data.attributes.attackMod === undefined) data.attributes.attackMod = model.attributes.attackMod;

    // Tier multiplier (used by both PCs and monsters)
    data.tierMult = CONFIG.HOLYGRAILWAR.tierMultPerLevel[data.attributes.level.value];

    // Prepare Character data
    // npc(일반인·마술사)는 마스터와 동일하게 취급 → 마스터/캐릭터 파생계산 경로 사용.
    if (actorData.type === 'character' || actorData.type === 'master' || actorData.type === 'npc') {
      this._prepareCharacterData(data);
    }

    // Get the escalation die value.
    data.attributes.escalation = {
      value: (game.combats != undefined && game.combat != null) ? ArchmageUtility.getEscalation(game.combat, ArchmageUtility.getFaction(this, game.combat)) : 0,
    };

  }

  /**
   * Override applyActiveEffects() to allow staggered updates.
   *
   * @param {string} weight Determines which set of effects to apply.
   */
  applyActiveEffects(weight = 'default') {
    const overrides = foundry.utils.flattenObject(this.overrides ?? {});

    // Extract non-disabled and relevant changes
    let relevant = (c => {return c.value.disabled !== true;});
    switch (weight) {
      // Handle ability scores and base attributes.
      case 'pre':
        relevant = (c => {return c.key.match(/system\.(abilities\..*\.value|attributes\..*\.base|attributes\.grade\.value|attributes\.hp\.extra)/g);});
        break;
      // Handle the non-special active effects.
      case 'default':
        relevant = (c => {return !c.key.includes('standardBonuses') && !c.key.includes('escalation');});
        break;
      // Handle escalation die.
      case 'ed':
        relevant = (c => {return c.key == 'system.attributes.escalation.value';});
        break;
      // Handle standard bonuses.
      case 'std':
        relevant = (c => {return c.key == 'system.attributes.standardBonuses.value';});
        break;
      // Handle remaining active effects.
      case 'post':
        // Use the default filter function defined prior to the switch statement.
        break;
    }
    const changes = this.effects.reduce((changes, e) => {
      if ( e.disabled ) return changes;
      return changes.concat(e.changes.map(src => ({
        // 원본 change 보호용 사본 — 이후 단계에서 value/numeric을 변이하므로.
        // (JSON 왕복 duplicate는 패스×이펙트×체인지마다 돌기엔 비싸 얕은 복사로 대체)
        key: src.key,
        value: src.value,
        mode: src.mode,
        priority: src.priority ?? (src.mode * 10),
        effect: e,
        name: e?.name
      }))).filter(c => relevant(c) && !String(c.key).startsWith('system.overrides.'));
    }, []);

    // Apply stacking rules:
    // - Only worst penalty applies
    // - Bonuses stack so long as their source is different
    // - Item bonuses don't stack, but they aren't AEs anyway
    let uniqueChanges = [];
    let uniquePenalties = {};
    let uniqueBonuses = {};
    let stackingPenalties = {};
    let stackingBonuses = {};
    let uniqueBonusLabels = {};
    let stackedChange;

    // formula 지원: AE 값에 @참조/산술식이 있으면 롤데이터로 해석해 숫자화.
    // (순환 방지 위해 prepare 재실행 없이 현재 상태의 롤데이터 사용 — 'default'/'post' 단계에선
    //  능력치·수정치가 이미 계산돼 @str.mod 등 참조 가능. 'pre' 단계에선 능력치 참조는 제한적.)
    let _effRollData = null;
    const _resolveVal = (raw) => {
      const s = String(raw ?? '').trim();
      if (s === '' || !isNaN(s)) return s;              // 빈값/숫자는 그대로
      try {
        if (!_effRollData) _effRollData = this.getRollData(null, { skipPrepare: true });
        const replaced = Roll.replaceFormulaData(s, _effRollData, { missing: 0, warn: false });
        const val = Roll.safeEval(replaced);
        if (typeof val === 'number' && isFinite(val)) return String(val);
      } catch (e) { /* 해석 실패 → 원본 유지(숫자 아니면 0으로 처리됨) */ }
      return s;
    };

    for ( let change of changes ) {
      // formula 해석 (숫자/빈값이면 그대로).
      change.value = _resolveVal(change.value);

      // First save numeric value if we have it
      if (!isNaN(change.value)) {
        change.numeric = Number(change.value);
        change.value = "";
      } else {
        change.numeric = 0;
      }

      // For non-stacking bonuses, let the users sort it out
      if (change.mode != CONST.ACTIVE_EFFECT_MODES.ADD) {
        // OVERRIDE 등 비가산 모드는 위에서 비워둔 숫자값을 복원해서 apply.
        // (복원 없이 value=""로 apply하면 0으로 캐스팅돼 '급 대체 4'가 0이 되던 버그.
        //  ADD 경로는 아래 uniquePenalties 병합에서 복원되지만 이 경로는 그냥 통과라 여기서 복원.)
        if (change.value === "") change.value = String(change.numeric);
        uniqueChanges.push(change);
        continue;
      }

      // Penalties do not stack (use the worst) unless flagged to
      if (change.numeric < 0) {
        // If it's meant to stack save it and handle it later
        if (change.effect.flags['watersnake-grail-war']?.stacksAlways) {
          if (!stackingPenalties[change.key]) stackingPenalties[change.key] = [];
          stackingPenalties[change.key].push(change);
        }
        // Else if it's new save it
        else if (!uniquePenalties[change.key]) uniquePenalties[change.key] = change;
        // And if it isn't check if the new penalty is worse
        else { // Check if the new penalty is worse than the earlier one
          if (change.numeric < uniquePenalties[change.key].numeric) {
            uniquePenalties[change.key].numeric = change.numeric;
          }
        }
      }
      // Bonuses stack if the name is different or if flagged to
      else {
        // If it's meant to stack save it and handle it later
        if (change.effect.flags['watersnake-grail-war']?.stacksAlways) {
          if (!stackingBonuses[change.key]) stackingBonuses[change.key] = [];
          stackingBonuses[change.key].push(change);
        }
        // Else if it's new save it
        else if (!uniqueBonuses[change.key]) {
          uniqueBonuses[change.key] = change;
          uniqueBonusLabels[change.key] = {};
          uniqueBonusLabels[change.key][change.name] = change;
        }
        // And if it isn't check if the new bonus has a new name
        else { // Check if we have other bonuses with the same name
          if (uniqueBonusLabels[change.key][change.name]) {
            // An effect with the same name already exists, use better one
            if (change.numeric > uniqueBonusLabels[change.key][change.name].numeric) {
              uniqueBonuses[change.key] = change;
              uniqueBonusLabels[change.key][change.name] = change;
            }
          } else {
            // No other effect with this name exists, stack
            uniqueBonusLabels[change.key][change.name] = change;
            if (change.value) uniqueBonuses[change.key].value = (Object.values(uniqueBonusLabels[change.key]).reduce((a, b) => a.value + b.value)).toString();
            if (change.numeric) uniqueBonuses[change.key].numeric += change.numeric;
          }
        }
      }
    }
    // Merge stacking bonuses and penalties into unique bonuses
    for (let [k, v] of Object.entries(stackingPenalties)) {
      //TODO: is this correct, or should we stack by name and still keep the worst?
      // Compute stacked change
      stackedChange = v[0];
      for (let change of Object.values(v.slice(1))) {
        stackedChange.value += change.value; // Concatenation
        stackedChange.numeric += change.numeric;
      }
      // Set or adjust unique penalty
      if (!uniquePenalties[stackedChange.key]) uniquePenalties[stackedChange.key] = stackedChange;
      else {
        uniquePenalties[stackedChange.key].value += stackedChange.value; // Concatenation
        uniquePenalties[stackedChange.key].numeric += stackedChange.numeric;
      }
    }
    for (let [k, v] of Object.entries(stackingBonuses)) {
      // Compute stacked change
      stackedChange = v[0];
      for (let change of Object.values(v.slice(1))) {
        stackedChange.value += change.value; // Concatenation
        stackedChange.numeric += change.numeric;
      }
      // Set or adjust unique bonus
      if (!uniqueBonuses[stackedChange.key]) uniqueBonuses[stackedChange.key] = stackedChange;
      else {
        uniqueBonuses[stackedChange.key].value += stackedChange.value; // Concatenation
        uniqueBonuses[stackedChange.key].numeric += stackedChange.numeric;
      }
    }
    // Merge stacked bonuses into penalties to get overall change
    for (let change of Object.values(uniqueBonuses)) {
      if (!uniquePenalties[change.key]) uniquePenalties[change.key] = change;
      else {
        uniquePenalties[change.key].value = (uniquePenalties[change.key].value + change.value).toString();
        uniquePenalties[change.key].numeric += change.numeric;
      }
    }
    // Finally merge value and numeric
    for (let change of Object.values(uniquePenalties)) {
      if (change.numeric) uniquePenalties[change.key].value += (change.numeric < 0 ? "" : "+") + change.numeric;
    }
    // Put everything together into an array of changes, once per target value
    uniqueChanges = uniqueChanges.concat(Object.values(uniquePenalties));

    // Organize changes by their application priority
    uniqueChanges.sort((a, b) => a.priority - b.priority);

    // Apply all changes of this phase
    for ( let change of uniqueChanges ) {
      // Skip anything we already applied
      if (overrides[change.key]) continue;

      // Apply effect
      const result = change.effect.apply(this, change);
      // Remember we already applied change for everything but @ed and @std
      if ( result !== null && !change.key.includes('standardBonuses') && !change.key.includes('escalation')) {
        overrides[change.key] = result[change.key];
      }
    }

    // Expand the set of final overrides
    this.overrides = foundry.utils.expandObject(overrides);
  }

  /**
   * AE 값(숫자 또는 @참조/산술식)을 숫자로 해석. 해석 불가/빈값이면 null.
   * (기반수치·수정치 대체 등 파생계산이 직접 읽는 override 값 처리용.)
   */
  _resolveEffectFormula(raw) {
    const s = String(raw ?? '').trim();
    if (s === '') return null;
    if (!isNaN(s)) return Number(s);
    try {
      const rd = this._formulaCacheActive
        ? (this._formulaRollDataCache ??= this.getRollData(null, { skipPrepare: true }))
        : this.getRollData(null, { skipPrepare: true });
      const replaced = Roll.replaceFormulaData(s, rd, { missing: 0, warn: false });
      const val = Roll.safeEval(replaced);
      if (typeof val === 'number' && isFinite(val)) return val;
    } catch (e) { /* 무시 */ }
    return null;
  }

  /**
   * 활성 이펙트에서 `system.overrides.<subkey>` 키의 값을 읽어 반환(마지막 활성값). 없으면 null.
   * 이 키들은 applyActiveEffects에서 제외되고, 파생계산이 계산 순서에 맞춰 직접 읽는다.
   * 예: 'pd.base'(신방 기반 대체), 'pd.mod'(신방 수정치 대체), 'abilities.str.base'(근력 기반 대체).
   */
  _effectOverride(subkey) {
    const fullKey = `system.overrides.${subkey}`;
    const OVERRIDE = CONST.ACTIVE_EFFECT_MODES.OVERRIDE;
    let result = null;
    for (const e of this.effects) {
      if (e.disabled) continue;
      for (const c of e.changes) {
        if (c.key === fullKey && Number(c.mode) === OVERRIDE) {
          const v = this._resolveEffectFormula(c.value);
          if (v !== null) result = v;
        }
      }
    }
    return result;
  }

  /** `system.overrides.<subkey>` 키의 ADD change들을 합산해 반환(없으면 0). formula 지원. */
  _effectAdd(subkey) {
    const fullKey = `system.overrides.${subkey}`;
    const ADD = CONST.ACTIVE_EFFECT_MODES.ADD;
    let sum = 0;
    for (const e of this.effects) {
      if (e.disabled) continue;
      for (const c of e.changes) {
        if (c.key === fullKey && Number(c.mode) === ADD) {
          const v = this._resolveEffectFormula(c.value);
          if (v !== null) sum += v;
        }
      }
    }
    return sum;
  }

  /**
   * 역할별 유효 전투고조(판정 가산치) 계산.
   * 룰: 서번트(및 영령 취급 마스터/npc) = min(고조, 영령의 급) / 마스터·npc = floor(고조/3).
   * raw(escalation.value)는 위젯·AE·standardBonuses용으로 그대로 두고, 굴림 경로만 이 값을 쓴다.
   */
  _effectiveEscalation(raw) {
    const ed = Math.max(0, Number(raw) || 0);
    const isMasterLike = this.type === 'master' || this.type === 'npc';
    const asServant = isMasterLike && ['three', 'sorcery'].includes(this.system.details?.masterAsServant?.value);
    if (!isMasterLike || asServant) return Math.min(ed, Math.max(0, Number(this.system.attributes?.grade?.value) || 0));
    return Math.floor(ed / 3);
  }

  /**
   * 전투고조 유효치 파이프라인(캐릭터별 AE 보정). prepareDerivedData에서만 호출.
   * ① 인식 증감/대체: applyActiveEffects('ed')가 escalation.value에 이미 적용(호출 전).
   * ② 기준 대체(ed.mode: 1=서번트, 2=마스터) + 상한 대체(ed.cap: formula, 서번트형 전용, 빈값/해석불가→급)
   * ③ 최종 증감(ed.bonus, ADD 합산, 제한 무시) ④ 최종 대체(ed.value, 0도 유효=차단) ⑤ 반전(ed.invert=1 → 부호 반전)
   * formula(@end.mod 등) 해석 중 @ed 재진입은 getRollData 폴백(_effectiveEscalation 기본 변환)으로 종료 — 무한재귀 없음.
   */
  _escalationPipeline(raw) {
    const ed = Math.max(0, Number(raw) || 0);
    const isMasterLike = this.type === 'master' || this.type === 'npc';
    const asServant = isMasterLike && ['three', 'sorcery'].includes(this.system.details?.masterAsServant?.value);
    let servantLike = !isMasterLike || asServant;            // 기본: 역할대로(masterAsServant 동작 유지)
    const mode = this._effectOverride('ed.mode');            // ②
    if (mode === 1) servantLike = true;
    else if (mode === 2) servantLike = false;
    let eff;
    if (servantLike) {
      let cap = Math.max(0, Number(this.system.attributes?.grade?.value) || 0);
      const capOver = this._effectOverride('ed.cap');        // ②' null이면 급 유지
      if (capOver !== null) cap = Math.max(0, capOver);
      eff = Math.min(ed, cap);
    } else {
      eff = Math.floor(ed / 3);
    }
    eff += this._effectAdd('ed.bonus');                      // ③
    const finalOver = this._effectOverride('ed.value');      // ④
    if (finalOver !== null) eff = finalOver;
    if (this._effectOverride('ed.invert') === 1) eff = -eff; // ⑤
    return eff;
  }

  /** @inheritdoc */
  prepareDerivedData() {
    // Get the Actor's data object
    const actorData = this;
    const data = actorData.system;

    // Initiative
    // npc(일반인·마술사)는 마스터와 동일 취급.
    if (actorData.type === 'character' || actorData.type === 'master' || actorData.type === 'npc') {
      // 성배전쟁 이니셔티브: 1d20 + 민첩 수정치 + 영령의 급(서번트, 또는 영령 취급 마스터/npc)
      // 각 항을 숫자로 강제 캐스팅 — 문자열이 섞이면 연결("3"+4="34")로 오염되고,
      // NaN이면 formula 무효로 이니셔티브가 조용히 실패한다.
      const statInit = Number(data.abilities?.agi?.nonKey?.mod) || 0;
      const miscInit = Number(data.attributes.init.value) || 0;
      // 급은 유형·영령 취급과 무관하게 항상 이니셔티브에 가산 (룰 확정 — 마스터·npc 포함)
      const gradeInit = Number(data.attributes.grade?.value) || 0;
      data.attributes.init.mod = statInit + miscInit + gradeInit;
    }

    // Get the escalation die value. 진영(토큰 성향: 우호 A / 적대 B)별 값, 그 외는 공통 기본값.
    if (game.combats !== undefined && game.combat !== null) {
      data.attributes.escalation = {
        value: ArchmageUtility.getEscalation(game.combat, ArchmageUtility.getFaction(this, game.combat))
      };
    }
    else {
      data.attributes.escalation = { value: 0 };
    }

    this.applyActiveEffects('ed');

    // 역할별 유효 고조(굴림 가산치). AE가 escalation.value를 덮어쓸 수 있어 'ed' 적용 후 계산.
    // 캐릭터별 보정 파이프라인(기준/상한 대체·최종 증감/대체·반전)은 _escalationPipeline 참조.
    data.attributes.escalation.effective = this._escalationPipeline(data.attributes.escalation.value);

    // Must recompute this here because the e.d. might have changed.
    data.attributes.standardBonuses = {
      value: data.attributes.level.value + data.attributes.escalation.value
    };

    // AE의 판정 보정 항목(이름+값+적용 조건) 집계 → 굴림 대화상자에서 항목별 토글로 노출.
    // 값은 formula 가능(굴림 시점에 대화상자가 해석). 비활성 효과는 제외.
    // apply = 적용 조건('all'/능력치 키/'custom'/'melee'/'ranged') — 판정 태그와 매칭(v0.3.25).
    const checkBonusList = [];
    const critModList = [];
    const fumbleModList = [];
    for (const e of this.effects) {
      if (e.disabled) continue;
      const flags = e.flags?.['watersnake-grail-war'] ?? {};
      if (Array.isArray(flags.checkBonuses)) {
        for (const cb of flags.checkBonuses) {
          const val = String(cb?.value ?? '').trim();
          if (val === '') continue;
          checkBonusList.push({ label: (cb.label || e.name || '판정 보정'), value: val, apply: cb.apply || 'all' });
        }
      }
      // 대성공/대실패 범위 확장 (다중, 조건부)
      if (Array.isArray(flags.critMods)) {
        for (const cm of flags.critMods) {
          const val = String(cm?.value ?? '').trim();
          if (val === '') continue;
          critModList.push({ label: e.name, value: val, apply: cm.apply || 'all' });
        }
      }
      if (Array.isArray(flags.fumbleMods)) {
        for (const fm of flags.fumbleMods) {
          const val = String(fm?.value ?? '').trim();
          if (val === '') continue;
          fumbleModList.push({ label: e.name, value: val, apply: fm.apply || 'all' });
        }
      }
    }
    data.attributes.checkBonusList = checkBonusList;
    data.attributes.critModList = critModList;
    data.attributes.fumbleModList = fumbleModList;
    data.attributes.concealed = this.effects.some(e => !e.disabled && e.flags?.['watersnake-grail-war']?.conceal);

    this.applyActiveEffects('std')
  }

  /* -------------------------------------------- */

  /**
   * Prepare Character type specific data
   * @param data
   *
   * @return {undefined}
   */
  _prepareCharacterData(data) {
    // 경험치 최대치(마스터용): 레벨<8 = 레벨, 레벨≥8 = 단리 배화 = 레벨×(레벨-6)
    // (8레벨 8×2=16, 9레벨 9×3=27, 10레벨 10×4=40 …)
    if (data.attributes.xp) {
      const _lvl = Number(data.attributes.level?.value) || 0;
      if (data.attributes.xp.automatic) data.attributes.xp.max = _lvl < 8 ? _lvl : _lvl * (_lvl - 6);
    }

    // Ability modifiers
    // (실효 수치 = base + 상시보정 + AE는 이미 prepareData 'pre' 이전/이후에 반영됨. 여기선 수정치만 산출.)
    for (let abl of Object.values(data.abilities)) {
      abl.mod = Math.floor(abl.value / 3); // 홈브루 수정치 = floor(능력치/3): 3~5 E+1, 6~8 D+2, ... 21+ EX+7
      abl.lvl = abl.mod + data.attributes.level.value;
      abl.nonKey = {mod: foundry.utils.duplicate(abl.mod), lvlmod: foundry.utils.duplicate(abl.lvl)};
    }
    // Bonuses — 장비(equipment) 타입 제거로 아이템발 보정은 소멸. 하위 계산이 읽는 구조만 유지.
    data.attributes.attack = {
      melee: { bonus: data.attributes.attack?.melee?.bonus ?? 0 },
      ranged: { bonus: data.attributes.attack?.ranged?.bonus ?? 0 },
      divine: { bonus: data.attributes.attack?.divine?.bonus ?? 0 },
      arcane: { bonus: data.attributes.attack?.arcane?.bonus ?? 0 }
    };
    for (const k of ['str', 'agi', 'end', 'mgi', 'ins', 'lck']) data.abilities[k].bonus = 0;

    // 성배전쟁 방어 (신방=pd, 정방=md). 능력치 매핑: 근력str/내구con/민첩dex/마력int/행운cha/통찰wis
    const isMaster = this.type === 'master' || this.type === 'npc';
    // 마스터 영령 취급 옵션: 'none'(기본 마스터식) / 'three'(삼기사) / 'sorcery'(사술사)
    // → HP·MP·신방·정방을 서번트식(해당 클래스)으로 계산.
    const masterServant = isMaster ? (data.details.masterAsServant?.value || 'none') : 'none';
    const masterAsServant = masterServant === 'three' || masterServant === 'sorcery';
    const sv = (a) => Number(data.abilities[a]?.value) || 0;   // 능력치 수치
    const sm = (a) => Math.floor(sv(a) / 3);                   // 수정치 = floor(수치/3)
    const grade = Number(data.attributes.grade?.value) || 0;   // 영령의 급

    // 클래스 분류: 삼기사(three) / 사술사(sorcery)
    const threeKnights = ['saber', 'lancer', 'archer'];
    const sorceryClasses = ['rider', 'caster', 'assassin', 'berserker'];
    const classKey = data.details.servantClass?.value || '';
    const defOverride = data.details.defenseType?.value || 'auto';
    let defCategory;
    if (defOverride === 'three') defCategory = 'three';
    else if (defOverride === 'sorcery') defCategory = 'sorcery';
    else if (threeKnights.includes(classKey)) defCategory = 'three';
    else if (sorceryClasses.includes(classKey)) defCategory = 'sorcery';
    else defCategory = 'sorcery'; // 엑스트라 등 미지정 시 기본값 (방어분류 override로 조정)

    // 신방 능력치: 자동(내구·민첩 중 큰 값) 또는 선택
    const pdAblPref = data.attributes.pd.defenseAbility || 'auto';
    let pdAblMod;
    if (pdAblPref === 'end') pdAblMod = sm('end');
    else if (pdAblPref === 'agi') pdAblMod = sm('agi');
    else pdAblMod = Math.max(sm('end'), sm('agi'));
    // 다운 상태: 신체방어 한정 능력치 수정치를 E(3)=+1로 취급(능력치 자체는 안 깎음).
    // pd가 능력치 mod에서 동적 계산돼 static AE로 표현 불가 → 코드 특수처리.
    if (this.effects?.some?.(e => !e.disabled && e.statuses?.has?.('down'))) {
      pdAblMod = Math.min(pdAblMod, 1);
    }

    // 신방 (자동 시): 서번트/마스터영령취급 = (삼기사14/사술사12) + 급 + (내구·민첩) / 일반 마스터 = 10 + 급 + (내구·민첩)
    if (data.attributes.pd.automatic ?? true) {
      let pdBase;
      let pdGrade = 0;   // 급은 기반과 별개 — pd.base override 시에도 유지·가산돼야 함(기반 대체 후 강화 누적)
      if (masterAsServant) { pdBase = (masterServant === 'three' ? 14 : 12); pdGrade = grade; }
      else if (isMaster) { pdBase = 10; pdGrade = grade; }
      else { pdBase = (defCategory === 'three' ? 14 : 12); pdGrade = grade; }
      const pdBaseOv = this._effectOverride('pd.base'); if (pdBaseOv !== null) pdBase = pdBaseOv;   // 순수 기반(10/12/14)만 대체
      let pdMod = pdAblMod;
      const pdModOv = this._effectOverride('pd.mod'); if (pdModOv !== null) pdMod = pdModOv;          // 수정치 대체
      data.attributes.pd.value = pdBase + pdGrade + pdMod;
    }
    // 정방 (자동 시): 서번트/마스터영령취급 = (삼기사10/사술사12) + 통찰 / 일반 마스터 = 8 + 통찰
    if (data.attributes.md.automatic ?? true) {
      let mdBase;
      if (masterAsServant) mdBase = (masterServant === 'three' ? 10 : 12);
      else if (isMaster) mdBase = 8;
      else mdBase = (defCategory === 'three' ? 10 : 12);
      const mdBaseOv = this._effectOverride('md.base'); if (mdBaseOv !== null) mdBase = mdBaseOv;   // 기반 대체(후 강화 누적)
      let mdMod = sm('ins');
      const mdModOv = this._effectOverride('md.mod'); if (mdModOv !== null) mdMod = mdModOv;          // 수정치 대체
      data.attributes.md.value = mdBase + mdMod;
    }
    // AC는 성배전쟁에서 미사용 (호환용으로 base 유지)
    data.attributes.ac.value = Number(data.attributes.ac.base);

    // Damage Modifiers
    data.tier = 1;
    if (data.attributes.level.value >= 5) data.tier = 2;
    if (data.attributes.level.value >= 8) data.tier = 3;
    for (let prop in data.abilities) {
      data.abilities[prop].dmg = data.tierMult * data.abilities[prop].mod;
      data.abilities[prop].nonKey.dmg = data.tierMult * data.abilities[prop].nonKey.mod;
    }

    // HP (성배전쟁): 서번트/마스터영령취급 = 근력 + 내구×3 / 일반 마스터 = (근력 + 내구×3) ÷ 2
    if (data.attributes.hp.automatic) {
      let hpBaseVal = sv('str') + sv('end') * 3;
      if (isMaster && !masterAsServant) hpBaseVal = Math.floor(hpBaseVal / 2);
      const hpBaseOv = this._effectOverride('hp.base'); if (hpBaseOv !== null) hpBaseVal = hpBaseOv;  // 기반 대체(후 강화 누적)
      data.attributes.hp.max = hpBaseVal + Number(data.attributes.hp.extra);
    }

    // MP (성배전쟁): 마력<12 = 12+마력(서)/6+마력(마) / 마력≥12 = 마력×2(서)/마력×1.5(마)
    // (마스터 영령 취급 시 서번트식 적용)
    if (data.attributes.mp.automatic ?? true) {
      const mag = sv('mgi');
      const servantMp = !isMaster || masterAsServant;
      let mpMax;
      if (mag < 12) mpMax = servantMp ? 12 + mag : 6 + mag;
      else mpMax = servantMp ? mag * 2 : Math.floor(mag * 1.5);
      const mpBaseOv = this._effectOverride('mp.base'); if (mpBaseOv !== null) mpMax = mpBaseOv;  // 기반 대체(후 강화 누적)
      data.attributes.mp.max = mpMax;
    }

    // SP (성배전쟁): 서번트 전용 자동. 마스터는 수동(기본 0).
    if (!isMaster && (data.attributes.sp.automatic ?? true)) {
      const spStr = sv('str'), spDex = sv('agi'), spCon = sv('end'), spMag = sv('mgi');
      let spVal;
      switch (data.attributes.sp.formula) {
        case 'auto': spVal = Math.max((spStr + spDex) / 2, spCon); break;   // 비마술: 큰 값
        case 'automag': spVal = Math.max((spStr + spDex) / 2, spCon, (spMag + spDex) / 2,
                                         (spStr + spMag) / 2, (spMag + spCon) / 2); break;   // 마술: 마력 대체 포함 큰 값
        case 'con': spVal = spCon; break;            // 내구 (=(내구+내구)÷2)
        case 'magdex': spVal = (spMag + spDex) / 2; break; // 마술: (마력+민첩)÷2
        case 'strmag': spVal = (spStr + spMag) / 2; break; // 마술: (근력+마력)÷2
        case 'magcon': spVal = (spMag + spCon) / 2; break; // 마술: (마력+내구)÷2 (내구 한쪽 대체)
        default: spVal = (spStr + spDex) / 2;        // strdex: (근력+민첩)÷2
      }
      const spBaseOv = this._effectOverride('sp.base'); if (spBaseOv !== null) spVal = spBaseOv;  // 기반 대체(후 강화 누적)
      data.attributes.sp.max = Math.floor(spVal);
    }

  }

  /* -------------------------------------------- */

  /** @inheritdoc */
  getRollData(item, { skipPrepare = false } = {}) {
    // Use the actor by default.
    let actor = this;

    // Use the current token if possible.
    let token = canvas.tokens?.controlled?.find(t => t.actor._id == this._id);
    if (token) actor = token.actor;

    // Reapply post active effects.
    // (시트 렌더 경로에서는 직전에 prepareData가 끝나 있어 생략 — 입력 반영 지연 개선)
    if (!skipPrepare) this.prepareDerivedData();

    // Retrieve the actor data.
    const origData = super.getRollData();
    const data = foundry.utils.deepClone(origData);

    // Prepare a copy of the weapon model for old chat messages with undefined weapon attacks.
    const model = (game?.system?.model || game?.data?.model).Actor.character.attributes.weapon;

    // Re-map all attributes onto the base roll data
    let newData = foundry.utils.mergeObject(data.attributes, data.abilities);
    delete data.init;
    for (let [k, v] of Object.entries(newData)) {
      switch (k) {
        case 'escalation': {
          // 역할별 유효 고조: 서번트(및 영령 취급 마스터/npc) = min(고조, 급) / 마스터·npc = 고조÷3(내림).
          // effective는 prepareDerivedData에서 계산됨. skipPrepare 경로 대비 fallback 유지.
          data.ed = v.effective ?? actor._effectiveEscalation(v.value);
          break;
        }

        case 'init':
          data.init = v.mod;
          break;

        case 'level':
          data.lvl = v.value;
          break;

        case 'grade':
          data.grade = v.value;
          break;

        case 'weapon':
          if (actor.type != 'character' && actor.type != 'master') continue;
          // Weapon dice
          for (let wpn of ["melee", "ranged"]) {
            data.attributes.weapon[wpn].value = `${CONFIG.HOLYGRAILWAR.numDicePerLevel[data.attributes.level.value]}${data.attributes.weapon[wpn].dice}`;
          }
          data.wpn = {
            m: v?.melee ?? model.melee,
            r: v?.ranged ?? model.ranged
          };

          // Clean up weapon properties.
          let wpnTypes = ['m', 'r'];
          wpnTypes.forEach(wpn => {
            if (data.wpn[wpn].dice) {
              data.wpn[wpn].die = data.wpn[wpn].dice;
              data.wpn[wpn].dieNum = Number(data.wpn[wpn].dice.match(/d(\d+).*/)[1]);
            }
            data.wpn[wpn].dice = data.wpn[wpn].value;
            data.wpn[wpn].diceSml = data.wpn[wpn].dice.replace(/d\d+/, `d${Math.max(data.wpn[wpn].dieNum - 2, 3)}`);  // Min dice d3
            data.wpn[wpn].diceLrg = data.wpn[wpn].dice.replace(/d\d+/, `d${data.wpn[wpn].dieNum + 2}`); // TODO: handle d12->2d6? (Nothing needs it in core)
            // data.wpn[wpn].atk = data.wpn[wpn].attack;
            // data.wpn[wpn].dmg = data.wpn[wpn].dmg;
            delete data.wpn[wpn].value;
            delete data.wpn[wpn].attack;
          });

          break;

        case 'attack':
          data.atk = foundry.utils.mergeObject((data.atk || {}), {
            m: v.melee,
            r: v.ranged,
            a: v.arcane,
            d: v.divine,
          });
          break;

        case 'attackMod':
          data.atk = foundry.utils.mergeObject((data.atk || {}), {
            mod: v.value
          });
          break;

        case 'standardBonuses':
          data.std = v.value;
          break;

        default:
          if (!(k in data)) data[k] = v;
          break;
      }
    }

    // Old syntax shorthand.
    data.attr = data.attributes;
    data.abil = data.abilities;

    return data;
  }

  /**
   * 이니셔티브 공식.
   * @param {string} ability    사용할 능력치(행운 재굴림 등). '' = 능력치 없음.
   * @param {string} selection  유리/불리 단계(adv1~4, dis1~2) 또는 normal.
   * @param {?Array} mods       추가 수정치. null이면 효과(AE) 목록.
   */
  getInitiativeFormula({ ability = 'agi', selection = 'normal', mods = null } = {}) {
    // 유리/불리 n단계 = d20을 n개 추가로 굴려 높은/낮은 1개 채택 (dice.js와 같은 규칙)
    const step = /^(adv|dis)(\d)$/.exec(selection ?? '');
    let die = step ? `${Number(step[2]) + 1}d20${step[1] === 'adv' ? 'kh' : 'kl'}` : '1d20';
    if (!step && this.getFlag("watersnake-grail-war", "initiativeAdv")) die = "2d20kh";
    if (game.settings.get("watersnake-grail-war", "initiativeStaticNpc") && this.type == 'npc') die = "10";
    return game.holygrailwar.ArchmageUtility.reduceModifiers(die, [
      { value: String(this.getInitiativeBase(ability)) },
      ...(mods ?? this._initiativeEffectMods(ability)),
      { value: String(this.getInitiativeTiebreak()) }
    ]);
  }

  /** 이니셔티브 고정 수정치: init.mod(민첩 + 증감 + 급)에서 민첩만 선택 능력치로 교체. */
  getInitiativeBase(ability = 'agi') {
    // 비유한값(NaN/undefined)이 섞이면 Roll이 formula를 거부해 이니셔티브가 통째로 실패하므로 정규화.
    const num = v => { const n = Number(v); return Number.isFinite(n) ? n : 0; };
    const abilities = this.system.abilities;
    return num(this.system.attributes.init.mod) - num(abilities?.agi?.nonKey?.mod) + (ability ? num(abilities?.[ability]?.nonKey?.mod) : 0);
  }

  /** 동점 처리 값. 능력치 선택과 무관하게 민첩 기준 init.mod로 계산. */
  getInitiativeTiebreak() {
    if (!CONFIG.Combat.initiative.tiebreaker) return this.type === 'npc' ? 0.01 : 0;
    const init = Number(this.system.attributes.init.mod);
    return Number.isFinite(init) ? init / 100 : 0;
  }

  /** 효과의 적용 조건이 이니셔티브에 해당하는가 ('모든 판정'·'이니셔티브'·사용 능력치). */
  _initiativeScopeMatch(scope, ability) {
    return !scope || scope === 'all' || scope === 'init' || scope === ability;
  }

  /** 이니셔티브에 적용되는 효과(AE) 판정 보정. */
  _initiativeEffectMods(ability = 'agi') {
    const attrs = this.system.attributes;
    const mods = [];
    const checkBonus = Number(attrs.checkBonus?.value) || 0;
    if (checkBonus !== 0) mods.push({ label: '판정 보정', value: String(checkBonus) });
    for (const cb of (attrs.checkBonusList ?? [])) {
      if (this._initiativeScopeMatch(cb.apply, ability)) mods.push({ label: cb.label || '판정 보정', value: String(cb.value) });
    }
    return mods;
  }

  /** 이니셔티브에 적용되는 효과(AE) 대성공/대실패 범위 확장 합. listName = critModList | fumbleModList */
  _initiativeExpand(listName, ability = 'agi') {
    let sum = 0;
    for (const m of (this.system.attributes[listName] ?? [])) {
      if (!this._initiativeScopeMatch(m.apply, ability)) continue;
      const v = this._resolveEffectFormula(m.value);
      if (typeof v === 'number') sum += v;
    }
    return sum;
  }

  /**
   * Override default method to avoid clamping when isBar=true and not
   * using the .value property when not.
   */
  async modifyTokenAttribute(attribute, value, isDelta=false, isBar=true) {
    // Handle hps manually for compatibility with our setup
    if ( attribute === "attributes.hp" ) {
      if ( isDelta ) {
        const current = foundry.utils.getProperty(this.system, attribute);
        value = Number(current.value) + value;
        if ( current.value < 0 ) value -= current.value;
      }
      let updates = {[`system.${attribute}.value`]: value};
      const allowed = Hooks.call("modifyTokenAttribute", {attribute, value, isDelta, isBar}, updates);
      return allowed !== false ? this.update(updates) : this;
    } else {
      super.modifyTokenAttribute(attribute, value, isDelta, isBar);
    }
  }

  /**
   * Scrolling text helper method
   *
   * @return {undefined}
   */
  _showScrollingText(delta, suffix="", overrideOptions={}, ringColor = null) {
    // Show scrolling text of hp update
    const tokens = this.isToken ? [this.token?.object] : this.getActiveTokens(true);
    if (delta != 0 && tokens.length > 0) {
      let color = delta < 0 ? 0xcc0000 : 0x00cc00;
      for ( let token of tokens ) {
        let textOptions = {
          anchor: CONST.TEXT_ANCHOR_POINTS.CENTER,
          direction: CONST.TEXT_ANCHOR_POINTS.TOP,
          fontSize: 32,
          fill: color,
          stroke: 0x000000,
          strokeThickness: 4,
          duration: 3000
        };
        canvas.interface.createScrollingText(
          token.center,
          delta.signedString()+" "+suffix,
          foundry.utils.mergeObject(textOptions, overrideOptions)
        );
        // Flash dynamic token rings.
        if (token?.ring) {
          let flashColor = delta < 0 ? Color.fromString('#ff0000') : Color.fromString('#00ff00');
          if (ringColor) flashColor = Color.fromString(ringColor);
          token.ring.flashColor(flashColor, {
            duration: 600,
            easing: foundry.canvas.tokens.TokenRing.easeTwoPeaks,
          });
        }
      }
    }
  }

  // TODO@cswendrowski: refactor this for v10
  // Override default configuration by updating actor after creation
  async _onCreate(data, options, user) {
    if (!game.user.isGM) {
      return;
    }

    // For characters only, set some defaults
    if (this.type == "character") {
      await this.update({prototypeToken: {
        actorLink: true,
        disposition: 1, // friendly
        sight: {enabled: true}
      }});
    }
    else if (this.type === 'master' || this.type === 'npc') {
      await this.update({prototypeToken: {actorLink: true}});
    }
  }

  /**
   * Actor update hook
   *
   * @return {undefined}
   */

  async _preUpdate(data, options, userId) {
    await super._preUpdate(data, options, userId);
    if (!options.diff || data === undefined) return; // Nothing to do
    let changes = {};

    // Foundry v12 no longer has diffed data during _preUpdate, so we need
    // to compute it ourselves.
    // 업데이트 페이로드(부분)만 순회해 현재값과 비교 — 문서 전체 flatten(아이템·효과 포함)은
    // 매 업데이트마다 돌기엔 비싸다. 객체/배열 값은 보수적으로 '변경'으로 취급(무해).
    const newData = foundry.utils.flattenObject(data);
    const diffData = {};
    for (const [k, v] of Object.entries(newData)) {
      if (foundry.utils.getProperty(this, k) !== v) diffData[k] = v;
    }
    changes = foundry.utils.expandObject(diffData);

    // Propagate name update to prototype token and active tokens.
    if (changes.name && this.name == this.prototypeToken.name) {
      data.prototypeToken = {name: data.name};
      let tokens = this.getActiveTokens();
      tokens.forEach(token => {
        if (this.name == token.name) {
          token.document.update({name: data.name});
        }
      });
    }

    if (changes.system === undefined) return; // Nothing more to do

    // Deltas, needed for scrolling text later
    let deltaActual = 0;
    let deltaTemp = 0;
    let deltaSp = 0;
    let maxHp = data.system.attributes?.hp?.max || this.system.attributes.hp.max;

    // DamageApplicator의 SP → 임시 체력 → HP 정산 경로는 이미 계산이 끝난 값이라 이중 차감을 건너뛴다.
    if (options.grailDamage) {
      const gd = options.grailDamage;
      options.fromPreUpdate = {
        temp: gd.tempUsed ? -gd.tempUsed : 0,
        hp: gd.hpDamage ? -gd.hpDamage : 0,
        sp: gd.spBroken ? 0 : (gd.spUsed ? -gd.spUsed : 0),
        spBroken: gd.spBroken,
        breakBonus: gd.breakBonus
      };
    } else if (options.grailMaxSync) {
      // ActiveEffect 최대 자원 증감 연동 경로: 현재 체력 감소 시 임시 체력 차감·이중 클램프를 건너뛴다.
      if (changes.system.attributes?.hp?.value !== undefined) {
        deltaActual = (Number(data.system.attributes.hp.value) || 0) - (Number(this.system.attributes.hp?.value) || 0);
      }
      if (changes.system.attributes?.sp?.value !== undefined) {
        deltaSp = (Number(data.system.attributes.sp.value) || 0) - (Number(this.system.attributes.sp?.value) || 0);
      }
      options.fromPreUpdate = { temp: 0, hp: deltaActual, sp: deltaSp };
    } else {
      if (changes.system.attributes?.sp?.value !== undefined) {
        deltaSp = data.system.attributes.sp.value - (Number(this.system.attributes.sp?.value) || 0);
      }

      if (changes.system.attributes?.hp?.temp !== undefined) {
        // Store for later display
        deltaTemp = data.system.attributes.hp.temp - this.system.attributes.hp.temp;
      }

      if (changes.system.attributes?.hp?.max !== undefined) {
        // Here we received an update of the max hp
        // Check that the current value does not exceed it
        let deltaMax = maxHp - this.system.attributes.hp.max;
        let hp = data.system.attributes.hp.value || this.system.attributes.hp.value;
        data.system.attributes.hp.value = Math.min(hp + deltaMax, maxHp);
      }

      // If Extra hp have changed, reflect changes in actual hp
      let deltaExtra = 0;
      if (changes.system.attributes?.hp?.extra !== undefined) {
        deltaExtra = changes.system.attributes.hp.extra - this.system.attributes.hp.extra;
        if (deltaExtra > 0) {
          if (data.system.attributes.hp.value !== undefined) {
            data.system.attributes.hp.value += changes.system.attributes.hp.extra;
          } else {
            data.system.attributes.hp.value = this.system.attributes.hp.value + changes.system.attributes.hp.extra;
          }
        }
        maxHp += deltaExtra;
      }

      if (changes.system.attributes?.hp?.value !== undefined
        && changes.system.attributes?.hp?.temp == undefined) {
        // Here we received an update of the total hp but not the temp, check them
        let hp = foundry.utils.duplicate(this.system.attributes.hp);
        if (changes.system.attributes.hp.value === null
          || isNaN(changes.system.attributes.hp.value)) {
          //If the update is nonsensical ignore it
          data.system.attributes.hp.value = hp.value;
        }

        deltaActual = data.system.attributes.hp.value - hp.value;
        if (deltaActual < 0) {
          // Damage, check for temp hps first
          let temp = hp.temp || 0;
          if (isNaN(temp)) temp = 0; // Fallback for erroneous data
          deltaTemp = -1 * Math.min(temp, Math.abs(deltaActual));
          data.system.attributes.hp.temp = Math.max(0, temp + deltaActual);
          deltaActual = Math.min(deltaActual + temp, 0);
        }

        // healing from negative hp handled elsewhere to maintain direct sheet inputs

        // Do not exceed max hps
        deltaActual = Math.min(deltaActual, maxHp - hp.value);
        data.system.attributes.hp.value = hp.value + deltaActual;

      }

      // Record deltas to show scrolling text in onUpdate
      // Done there since it fires on all clients, letting everyone see the text
      options.fromPreUpdate = { temp: deltaTemp, hp: deltaActual, sp: deltaSp };
    }

    if (this.type == 'npc'){

      if (changes.system.attributes?.level?.value) {
        // Clamp NPC level to [0, 15]
        data.system.attributes.level.value = Math.min(15, Math.max(0, data.system.attributes.level.value));
      }

      return; // Nothing else to do
    }

    // Character-specific processing

    // Remove commas from custom resource names
    if (changes.system.resources?.spendable) {
      for (let idx of ["1", "2", "3", "4", "5", "6", "7", "8", "9", "10"]) {
        if (changes.system.resources.spendable["custom"+idx]) {
          let label = data.system.resources.spendable["custom"+idx].label;
          if (label) data.system.resources.spendable["custom"+idx].label = label.replace(",", "");
        }
      }
    }

    // Clamp PC level to [1, 10]
    if (!isNaN(changes.system.attributes?.level?.value)) {
      data.system.attributes.level.value = Math.min(10, Math.max(1, data.system.attributes.level.value));
    }

    return data;
  }

  /** @override */
  async _onUpdate(data, options, userId) {
    await super._onUpdate(data, options, userId);

    // Scrolling text for SP / SP break
    if (options?.fromPreUpdate?.spBroken) {
      const bonus = options.fromPreUpdate.breakBonus ?? 0;
      const tokens = this.isToken ? [this.token?.object] : this.getActiveTokens(true);
      const label = bonus > 0 ? `SP 파괴! (+${bonus})` : "SP 파괴!";
      for (const token of tokens) {
        canvas.interface.createScrollingText(token.center, label, {
          anchor: CONST.TEXT_ANCHOR_POINTS.TOP,
          direction: CONST.TEXT_ANCHOR_POINTS.TOP,
          fontSize: 28,
          fill: 0xf0c24b,
          stroke: 0x000000,
          strokeThickness: 4,
          duration: 3000
        });
      }
    } else if (options?.fromPreUpdate?.sp) {
      this._showScrollingText(
        options.fromPreUpdate.sp,
        "SP",
        { anchor: CONST.TEXT_ANCHOR_POINTS.TOP, fill: options.fromPreUpdate.sp < 0 ? 0xe6dfd3 : 0x66ccff }
      );
    }
    // Scrolling text for temp hps
    if (options?.fromPreUpdate?.temp) {
      this._showScrollingText(
        options.fromPreUpdate.temp,
        game.i18n.localize("ARCHMAGE.tempHp"),
        {anchor: CONST.TEXT_ANCHOR_POINTS.TOP}
      );
    }
    // Scrolling text for hps
    if (options?.fromPreUpdate?.hp) {
      this._showScrollingText(
        options.fromPreUpdate.hp,
        game.i18n.localize("ARCHMAGE.hitPoints"),
        {anchor: CONST.TEXT_ANCHOR_POINTS.CENTER}
      );
    }
  }

  /* -------------------------------------------- */
  /*  ActiveEffect Max Resource → Current Sync    */
  /* -------------------------------------------- */

  /**
   * 현재 파생된 최대 자원(HP/MP/SP) 스냅샷을 반환한다.
   */
  _snapshotMaxResources() {
    const attrs = this.system?.attributes;
    if (!attrs) return null;
    const readMax = (res) => {
      if (!res || res.max === undefined || res.max === null) return null;
      const n = Number(res.max);
      return Number.isFinite(n) ? n : null;
    };
    return {
      hp: readMax(attrs.hp),
      mp: readMax(attrs.mp),
      sp: readMax(attrs.sp),
    };
  }

  /**
   * ActiveEffect 변경 전후 최대 자원 변화량(delta)만큼 현재 자원 업데이트 페이로드를 계산한다.
   * - HP: `min(afterMax, current + delta)` (음수 허용 — 기존 최대 HP 수동 변경 규칙과 동일)
   * - MP/SP: `clamp(current + delta, 0, afterMax)` (0 미만 방지)
   */
  static computeMaxResourceSync(beforeMax, afterMax, current) {
    const updates = {};
    if (!beforeMax || !afterMax || !current) return updates;
    for (const key of ['hp', 'mp', 'sp']) {
      const prev = beforeMax[key];
      const nextMax = afterMax[key];
      if (!Number.isFinite(prev) || !Number.isFinite(nextMax)) continue;
      const delta = nextMax - prev;
      if (delta === 0) continue;
      const cur = Number(current[key]);
      if (!Number.isFinite(cur)) continue;
      let nextVal = Math.min(nextMax, cur + delta);
      if (key !== 'hp') nextVal = Math.max(0, nextVal);
      if (nextVal !== cur) {
        updates[`system.attributes.${key}.value`] = nextVal;
      }
    }
    return updates;
  }

  /** @internal ActiveEffect 변동 직전 최대 자원 스냅샷 기록 (개시 클라이언트 전용) */
  _captureEffectMaxSnapshot(collection, userId) {
    if (collection !== 'effects') return;
    if (this.pack || !this.isOwner || userId !== game.user?.id) return;
    const snap = this._snapshotMaxResources();
    if (snap) _pendingMaxSnapshots.set(this, snap);
  }

  /** @internal ActiveEffect 변동 반영 후 최대 자원 변화량만큼 현재 자원 동기화 */
  _syncResourcesAfterEffectChange(collection, userId) {
    if (collection !== 'effects') return;
    const beforeMax = _pendingMaxSnapshots.get(this);
    _pendingMaxSnapshots.delete(this);
    if (!beforeMax || this.pack || !this.isOwner || userId !== game.user?.id) return;

    const afterMax = this._snapshotMaxResources();
    const srcAttrs = this._source?.system?.attributes ?? this.system?.attributes ?? {};
    const curAttrs = this.system?.attributes ?? {};
    const current = {
      hp: srcAttrs.hp?.value ?? curAttrs.hp?.value,
      mp: srcAttrs.mp?.value ?? curAttrs.mp?.value,
      sp: srcAttrs.sp?.value ?? curAttrs.sp?.value,
    };
    const updates = ActorArchmage.computeMaxResourceSync(beforeMax, afterMax, current);
    if (Object.keys(updates).length > 0) {
      this.update(updates, { grailMaxSync: true }).catch(err => {
        console.error('watersnake-grail-war | Failed to sync current resources after ActiveEffect change', err);
      });
    }
  }

  /** @inheritDoc */
  _preCreateDescendantDocuments(parent, collection, data, options, userId) {
    super._preCreateDescendantDocuments(parent, collection, data, options, userId);
    this._captureEffectMaxSnapshot(collection, userId);
  }

  /** @inheritDoc */
  _onCreateDescendantDocuments(parent, collection, documents, data, options, userId) {
    super._onCreateDescendantDocuments(parent, collection, documents, data, options, userId);
    this._syncResourcesAfterEffectChange(collection, userId);
  }

  /** @inheritDoc */
  _preUpdateDescendantDocuments(parent, collection, changes, options, userId) {
    super._preUpdateDescendantDocuments(parent, collection, changes, options, userId);
    this._captureEffectMaxSnapshot(collection, userId);
  }

  /** @inheritDoc */
  _onUpdateDescendantDocuments(parent, collection, documents, changes, options, userId) {
    super._onUpdateDescendantDocuments(parent, collection, documents, changes, options, userId);
    this._syncResourcesAfterEffectChange(collection, userId);
  }

  /** @inheritDoc */
  _preDeleteDescendantDocuments(parent, collection, ids, options, userId) {
    super._preDeleteDescendantDocuments(parent, collection, ids, options, userId);
    this._captureEffectMaxSnapshot(collection, userId);
  }

  /** @inheritDoc */
  _onDeleteDescendantDocuments(parent, collection, documents, ids, options, userId) {
    super._onDeleteDescendantDocuments(parent, collection, documents, ids, options, userId);
    this._syncResourcesAfterEffectChange(collection, userId);
  }
}
