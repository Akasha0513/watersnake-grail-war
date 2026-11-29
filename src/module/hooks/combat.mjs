export async function combatStart(updateData) {
    // 라운드 시작 알림을 먼저 출력 — combatStart는 combatTurnChange(모듈 턴 알림)보다 먼저 발생하므로
    // 여기서 메시지를 먼저 만들면 턴 알림보다 앞선다. 이 시점엔 combat.current.round가 아직 1로
    // 갱신되기 전이라 라운드1과 Foundry 라운드 1 기준 진영별 고조를 명시적으로 전달한다.
    await handleRoundNotice(updateData, { round: 1, escalation: game.holygrailwar?.ArchmageUtility?.getEscalationPair(updateData, 1), cycle: 1 });

    // Ensure the start-of-turn hook fires for the first combatant, combatTurn doesn't fire here
    const firstCombatant = updateData.turns[0];
    if (firstCombatant) {
        await executeLifecycleMacro(firstCombatant, "startOfTurn");
    }
}

const CYCLE_ONES = ['', '한', '두', '세', '네', '다섯', '여섯', '일곱', '여덟', '아홉'];
const CYCLE_TENS = ['', '열', '스물', '서른', '마흔', '쉰', '예순', '일흔', '여든', '아흔'];

/** 순환 번호(Foundry 라운드) → "첫번째 턴", "열한번째 턴", "스무번째 턴" … 100 이상은 숫자 표기. */
function cycleLabel(n) {
    if (n === 1) return '첫번째 턴';
    if (n === 20) return '스무번째 턴';
    if (n >= 100) return `${n}번째 턴`;
    return `${CYCLE_TENS[Math.floor(n / 10)]}${CYCLE_ONES[n % 10]}번째 턴`;
}

/** 알림 메시지 데이터. roundNotice 플래그 → 렌더 훅에서 헤더/포트레이트 숨김. */
function noticeData(content) {
    return {
        content,
        flags: {
            'watersnake-grail-war': { roundNotice: true },
            // fvtt-grail-ui: 앞뒤 어느 쪽과도 병합하지 않는 독립 블록으로 표시
            'fvtt-grail-ui': { standalone: true },
            'mrkb-chat-enhancements': { standalone: true }
        }
    };
}

function renderRoundBanner(round, escalation) {
    return foundry.applications.handlebars.renderTemplate(
        'systems/watersnake-grail-war/templates/chat/round-notice-card.html',
        { round, escalation }
    );
}

/**
 * 순환(Foundry 라운드) 시작 시 첫 차례 전에 채팅 알림 출력.
 * 자작룰 라운드(=3순환)가 바뀌면 "라운드 N / 전투고조 N" 배너, 매 순환 "N번째 턴".
 * 활성 GM만 생성(중복 방지). 전투 플래그로 증가할 때만 1회 알림(되감기 후 재진행 중복 방지).
 * @param {Combat} combat
 * @param {?{round:number, escalation:number, cycle:number}} override  값을 직접 지정(훅 시점엔 combat.current가 아직 갱신 전).
 */
async function handleRoundNotice(combat, override = null) {
    if (!combat || !game.user?.isActiveGM) return;
    if (!game.settings.get('watersnake-grail-war', 'roundNotice')) return;
    const Util = game.holygrailwar?.ArchmageUtility;
    if (!Util) return;

    const round = override ? override.round : Util.getGameRound(combat);
    if (round < 1) return;

    const cycle = override?.cycle ?? combat.round;
    const lastRound = combat.getFlag('watersnake-grail-war', 'lastRoundNotice');
    const lastCycle = combat.getFlag('watersnake-grail-war', 'lastCycleNotice');
    const messages = [];
    const flags = {};
    if (lastRound == null || round > lastRound) {
        const escalation = override ? override.escalation : Util.getEscalationPair(combat);
        messages.push(noticeData(await renderRoundBanner(round, escalation)));
        flags['flags.watersnake-grail-war.lastRoundNotice'] = round;
    }
    if (cycle >= 1 && (lastCycle == null || cycle > lastCycle)) {
        messages.push(noticeData(`<div class="grail-round-notice"><span class="grn-round">${cycleLabel(cycle)}</span></div>`));
        flags['flags.watersnake-grail-war.lastCycleNotice'] = cycle;
    }
    if (!messages.length) return;
    // 일괄 생성 — 차례대로 await하면 두 번째 메시지가 모듈의 턴 알림과 경쟁해 순서가 꼬일 수 있다.
    await ChatMessage.implementation.createDocuments(messages);
    await combat.update(flags);
}

/** "라운드 N / 전투고조 A | B" 배너 메시지 생성. escalation = { A, B } */
export async function postRoundNotice(round, escalation) {
    await ChatMessage.create(noticeData(await renderRoundBanner(round, escalation)));
}

/** 전투고조가 수동으로 바뀌었을 때 현재 값 배너를 즉시 출력(라운드 알림 설정을 따름, 전투 시작 전 제외). */
export async function postEscalationNotice(combat) {
    if (!game.settings.get('watersnake-grail-war', 'roundNotice')) return;
    const Util = game.holygrailwar?.ArchmageUtility;
    const round = (combat && Util) ? Util.getGameRound(combat) : 0;
    if (round < 1) return;
    await postRoundNotice(round, Util.getEscalationPair(combat));
}

/**
 * /round 명령: 현재 전투의 라운드 배너를 다시 출력. lastRoundNotice는 건드리지 않음(자동 알림 불변).
 */
export async function postCurrentRound() {
    const combat = game.combat;
    const Util = game.holygrailwar?.ArchmageUtility;
    const round = (combat && Util) ? Util.getGameRound(combat) : 0;
    if (round < 1) return ui.notifications.warn("진행 중인 전투가 없습니다.");
    await postRoundNotice(round, Util.getEscalationPair(combat));
}

export async function combatTurn(combat, context, options) {
    const endCombatant = combat.combatant;
    const startCombatant = combat.nextCombatant;

    // Execute start/end of turn macros
    await executeLifecycleMacro(endCombatant, "endOfTurn");
    await executeLifecycleMacro(startCombatant, "startOfTurn");

    // 13th Age의 "지속효과 턴 알림" 카드(handleTurnEffects/handleRoundEffects)는 제거됨.
    // 성배전쟁 상태이상 AE는 duration/save-ends 플래그를 쓰지 않아, 매 턴 "unknown duration"
    // 카드가 반복 출력되던 노이즈를 없애기 위함.
}

export async function combatRound(combat, context, options) {
    await combatTurn(combat, context, options);
    // context.round = 새 Foundry 라운드. (combat.current.round는 이 훅 시점에 아직 이전 값이라 사용 금지 —
    //  그대로 쓰면 자작룰 라운드가 한 사이클씩 밀림.) 라운드를 직접 넘겨 진영별 고조를 계산.
    const fr = Number(context?.round) || 0;
    if (fr < 1) return;
    const Util = game.holygrailwar?.ArchmageUtility;
    await handleRoundNotice(combat, { round: Math.floor((fr - 1) / 3) + 1, escalation: Util?.getEscalationPair(combat, fr), cycle: fr });
}

export async function preDeleteCombat(combat, context, options) {
    $('.archmage-escalation-display').addClass('hide');
    // 전투 종료 시 상태이상(AE) 자동삭제 및 "End of Battle Effects" 카드는 제거됨.
    // (사용자 요청: 전투가 끝나도 상태이상을 유지한다.)
}

/* -------------------------------------------- */

async function executeLifecycleMacro(combatant, hookName) {
    const combatantActor = combatant?.actor;
    if (!combatantActor) return;
    const hookBody = combatantActor.system?.lifecycleHooks?.[hookName]?.trim();
    if (!hookBody) return;

    // If this isn't the actor's player, emit a socket request for that player to execute the hook
    if (game.user?.character?.id !== combatantActor.id) {
        return game.socket.emit('system.watersnake-grail-war', {
            type: 'actorLifecycleHook',
            actorId: combatantActor.id,
            hookName
        });
    }

    const speaker = ChatMessage.implementation.getSpeaker();
    const actor = game.user.character;
    const macroData = {};

    // Can't run if you can't run
    if (!game.user.hasPermission("MACRO_SCRIPT")) return;

    // Run our own function to bypass macro parameters limitations - based on Foundry's _executeScript
    const AsyncFunction = async function () {}.constructor;
    try {
        const fn = new AsyncFunction("speaker", "actor", "archmage", hookBody);
        await fn.call(this, speaker, actor, macroData);
    } catch (ex) {
        ui.notifications.error(game.i18n.localize('ARCHMAGE.UI.errMacroSyntax'));
        console.error(`Lifecycle hook '${combatantActor.name}' / ${hookName} failed with: ${ex}`, ex);
    }
}

