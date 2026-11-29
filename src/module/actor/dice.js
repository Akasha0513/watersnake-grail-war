export class DiceArchmage {

  static async BackgroundRoll (
    actor,
    { defaultAbility = null, fixedBonus = null, title = null, extraTags = [], abilitySelect = true }
  ) {
    const formatBonus = bonus => (bonus >= 0 ? `+${bonus}` : `${bonus}`)
    const abilities = Object.entries(actor.system.abilities).map(([key, ability]) => ({
      key,
      label: game.i18n.localize(`ARCHMAGE.${key}.label`),
      bonus: formatBonus(ability.mod)
    }))
    const backgrounds = Object.entries(actor.system.backgrounds)
      .filter(([_, bg]) => bg.bonus.value || bg.name.value)
      .map(([key, bg]) => ({ key, label: bg.name.value, bonus: formatBonus(bg.bonus.value) }))

    // 통합 RollDialog(Phase 2)로 위임. 실제 굴림·카드는 _completeBackgroundRoll 재사용.
    const { GrailRollDialog } = await import('./grail-roll-dialog.js')
    return GrailRollDialog.asPromise({
      actor,
      abilities,
      backgrounds,
      defaultAbility,
      fixedBonus,
      extraTags,
      abilitySelect,
      title: title ?? game.i18n.localize('ARCHMAGE.checkBackground')
    })
  }

  /** 이니셔티브 대화상자. 굴리지 않고 선택값을 돌려준다(취소 시 null). 굴림은 Combat.rollInitiative. */
  static async InitiativeDialog (actor, { title, rollMode }) {
    const formatBonus = bonus => (bonus >= 0 ? `+${bonus}` : `${bonus}`)
    const abilities = Object.entries(actor.system.abilities).map(([key, ability]) => ({
      key,
      label: game.i18n.localize(`ARCHMAGE.${key}.label`),
      bonus: formatBonus(ability.mod)
    }))
    const { GrailRollDialog } = await import('./grail-roll-dialog.js')
    return GrailRollDialog.asPromise({
      actor,
      abilities,
      backgrounds: [],
      defaultAbility: 'agi',
      extraTags: ['init'],
      abilitySelect: true,
      initiative: true,
      rollMode,
      title
    })
  }

  static async _completeBackgroundRoll ({
    actor,
    selection,
    situationalBonus,
    abilityKey,
    backgrounds = [],
    rollMode,
    fixedBonus = null,
    critExpand = 0,
    fumbleExpand = 0,
    critExpandBonus = 0,
    fumbleExpandBonus = 0,
    extraMods = []
  }) {
    // 수정치 배열로 조립 (통합 RollDialog 모델 §3). base = d20(유리/불리 단계), 나머지는 modifier.
    // 유리/불리 n단계 = d20을 n개 추가로 굴려 높은/낮은 1개 채택 (adv4 = 5d20kh, EX랭크 판정용)
    const step = /^(adv|dis)(\d)$/.exec(selection ?? '')
    const base = step ? `${Number(step[2]) + 1}d20${step[1] === 'adv' ? 'kh' : 'kl'}` : '1d20'

    const mods = []
    // feature '판정 직접'(rollCustom) 고정 보정. '0'(시트 순수값 판정 진입점)은 노이즈라 행 생략.
    if (fixedBonus && String(fixedBonus).trim() !== '0') mods.push({ label: '직접', value: String(fixedBonus), source: 'custom' })
    // 능력치 수정치
    const ability = actor.system.abilities[abilityKey]
    if (ability) mods.push({ label: game.i18n.localize(`ARCHMAGE.${abilityKey}.label`), value: `@${abilityKey}.mod`, source: 'ability' })
    // 영령의 급(@grade)은 대화상자의 토글 수정치로 이동 → extraMods로 들어옴(아래).
    // 고조(유효치≠0일 때 — 음수 보정·반전도 행 표시). 라벨에 전장 원값 병기, 실제 굴림 값은 @ed(굴림 시점 해석).
    // 커스텀 판정(fixedBonus)은 미가산(필요 시 판정 직접 칸에 @ed 직접 입력).
    const edEff = Number(actor.system.attributes?.escalation?.effective ?? 0)
    if (!fixedBonus && edEff !== 0) mods.push({ label: `고조 (전장 ${Number(actor.system.attributes?.escalation?.value) || 0})`, value: '@ed', source: 'ed' })
    // 배경(여러 개 합산, 배경마다 난수 가능)
    const bgLabels = []
    for (const bg of (backgrounds || [])) {
      const b = actor.system.backgrounds?.[bg.key]
      if (!b) continue
      const val = Number(b.bonus?.value) || 0
      if (val < 1) continue
      if (bg.random) {
        mods.push({ label: b.name?.value || '배경', value: `1d${val}`, source: 'background' })
        bgLabels.push(`${b.name?.value || '배경'}(1d${val})`)
      } else {
        mods.push({ label: b.name?.value || '배경', value: `${val}`, source: 'background' })
        bgLabels.push(`${b.name?.value || '배경'} +${val}`)
      }
    }
    const backgroundLabel = bgLabels.join(', ')
    // 아이템 능력치 보너스
    if (ability && ability.bonus) mods.push({ label: '아이템', value: `@${abilityKey}.bonus`, source: 'item' })
    // 추가 수정치(통합 대화상자의 커스텀/프리셋/자동주입)
    for (const m of (extraMods || [])) {
      if (m && m.active !== false && m.value !== undefined && String(m.value) !== '') {
        mods.push({ label: m.label || '보정', value: String(m.value), source: m.source || 'custom' })
      }
    }
    // 상황 보정
    if (situationalBonus) mods.push({ label: '상황 보정', value: String(situationalBonus), source: 'situational' })

    // 수정치 접기 표시용(라벨 + 표시값). @-참조는 rollData로 해석.
    const rd = actor.getRollData()
    const signed = n => (Number(n) >= 0 ? `+${Number(n)}` : `${Number(n)}`)
    const dispOf = (val) => {
      const s = String(val).trim()
      if (/^[+-]?\d+(\.\d+)?$/.test(s)) return signed(s)
      if (s.startsWith('@')) {
        const v = foundry.utils.getProperty(rd, s.slice(1))
        return (v !== undefined && v !== null && !isNaN(Number(v))) ? signed(v) : s
      }
      return s
    }
    const modList = mods.map(m => ({ label: m.label, disp: dispOf(m.value) }))

    // 공식 합성(항목별 flavor 라벨 → SWADE식 네이티브 툴팁) → 굴림
    const formula = game.holygrailwar.ArchmageUtility.reduceModifiers(base, mods, { flavor: true })
    const roll = new Roll(formula, rd)
    await roll.roll()

    // 대성공/대실패 범위 확장: 자연 d20(유리/불리 시 채택된 주사위) 기준.
    // 유효 확장 = 대화상자 입력값 + AE 확장 합산(스코프 일치분 — v0.3.25). 음수 AE로 축소도 가능, 하한 0.
    const natD20 = roll.dice?.[0]?.total ?? null
    const expand = Math.max(0, (Number(critExpand) || 0) + (Number(critExpandBonus) || 0))
    const fExpand = Math.max(0, (Number(fumbleExpand) || 0) + (Number(fumbleExpandBonus) || 0))
    const isCrit = natD20 != null && natD20 >= (20 - expand)
    const isFumble = natD20 != null && natD20 <= (1 + fExpand)

    // SWADE식 항목 박스(formula-list)로 분해
    const formulaParts = game.holygrailwar.ArchmageUtility.rollFormulaParts(roll)

    // 플레이버(판정명): 커스텀=순수값 판정 / 능력치=「{능력치} 판정」 / 그 외=판정
    const flavorText = fixedBonus
      ? '특수 판정'
      : (abilityKey && ability ? `${game.i18n.localize(`ARCHMAGE.${abilityKey}.label`)} 판정` : '판정')

    // Render the chat content template
    const chatData = {
      user: game.user.id,
      roll: roll, // this is here for the content template, but deprecated
      rolls: [roll],
      speaker: game.holygrailwar.ArchmageUtility.getSpeaker(actor),
      flags: { 'fvtt-grail-ui': { standalone: true }, 'mrkb-chat-enhancements': { standalone: true } }
    }

    chatData.content = await foundry.applications.handlebars.renderTemplate(
      'systems/watersnake-grail-war/templates/chat/skill-check-card.html',
      {
        actor: actor,
        tokenId: actor.token?.id ?? null,
        ability: {
          name: abilityKey ? game.i18n.localize(`ARCHMAGE.${abilityKey}.label`) : null,
          bonus: ability?.mod ?? 0,
          rank: (() => {
            const m = Number(ability?.mod) || 0;
            // EX는 기본 수치(상시 보정·효과 제외)가 21 이상일 때만, 아니면 A
            const srcVal = Number(actor._source?.system?.abilities?.[abilityKey]?.value) || 0;
            const base = m >= 7 ? (srcVal >= 21 ? 'EX' : 'A') : m >= 5 ? 'A' : m >= 4 ? 'B' : m >= 3 ? 'C' : m >= 2 ? 'D' : m >= 1 ? 'E' : '-';
            const rp = Number(ability?.rerollPlus) || 0;  // 시트에서 정한 ＋/－ 표기
            return base + (rp > 0 ? '＋'.repeat(rp) : rp < 0 ? '－'.repeat(-rp) : '');
          })()
        },
        background: {
          name: backgroundLabel
        },
        modifiers: modList,
        flavor: flavorText,
        crit: isCrit,
        fumble: isFumble,
        formulaParts: formulaParts,
        total: roll.total,
        data: chatData
      }
    )

    // Send it to chat
    game.holygrailwar.ArchmageUtility.createChatMessage(chatData, { rollMode })
  }
}
