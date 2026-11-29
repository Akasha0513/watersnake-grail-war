<template>
  <section class="section section--features flexcol">
    <section v-for="cat in visibleCategories" :key="cat.key" class="feature-group">
      <div class="feature-group-header flexrow">
        <h2 class="unit-title">{{cat.label}}</h2>
        <a class="item-control item-create" data-item-type="feature" :data-category="cat.key">
          <i class="fas fa-plus"></i> 추가
        </a>
      </div>
      <ul class="list list--features flexcol">
        <li v-for="item in featuresByCategory(cat.key)" :key="item._id"
            class="list-item feature-item flexcol" :data-item-id="item._id">
          <div class="feature-header flexrow">
            <a class="feature-chat feature-chat-icon" :data-item-id="item._id" title="채팅에 전송"><i class="far fa-comment-alt"></i></a>
            <a class="feature-chat-private feature-chat-icon" :data-item-id="item._id" title="선언 배너로 전송"><i class="fas fa-user-secret"></i></a>
            <a class="feature-name feature-expand" @click="toggle(item._id)">
              <ruby v-if="item.system.ruby && item.system.ruby.value">{{item.name}}<rt>{{item.system.ruby.value}}</rt></ruby><template v-else>{{item.name}}</template>
              <span v-if="item.system.rank && item.system.rank.value" class="feature-rank">{{item.system.rank.value}}</span>
            </a>
            <span v-if="item.system.kind && item.system.kind.value" class="feature-kind-mid">{{item.system.kind.value}}</span>
            <span class="item-controls flexrow flexshrink">
              <a class="item-control item-edit" :data-item-id="item._id"><i class="fas fa-edit"></i></a>
              <a class="item-control item-delete" :data-item-id="item._id"><i class="fas fa-trash"></i></a>
            </span>
          </div>
          <div v-if="expanded[item._id] && item.system.description && item.system.description.value"
               class="feature-summary" v-html="item.system.description.value"></div>
        </li>
      </ul>
    </section>
  </section>
</template>

<script>
import { localize } from '@/methods/Helpers';
export default {
  name: 'CharFeatures',
  props: ['actor', 'group', 'forType', 'isOpposite'],
  setup() {
    return { localize };
  },
  data() {
    return {
      expanded: {},
      categories: [
        { key: 'system', label: '체계', types: ['master', 'npc'], group: 'powers' },
        { key: 'action', label: '고급 액션', types: ['master', 'npc'], group: 'powers' },
        { key: 'actionHigh', label: '최고급 액션', types: ['master', 'npc'], group: 'powers' },
        { key: 'equipInit', label: '초기 예장', types: ['master', 'character', 'npc'], group: 'inventory' },
        { key: 'equip', label: '예장', types: ['master', 'character', 'npc'], group: 'inventory' },
        { key: 'classSkill', label: '클래스 스킬', types: ['character'], group: 'powers' },
        { key: 'skill', label: '스킬', types: ['character'], group: 'powers' },
        { key: 'variable', label: '가변 기능', types: ['character'], group: 'powers' },
        { key: 'np', label: '보구', types: ['master', 'character', 'npc'], group: 'inventory' },
        { key: 'etc', label: '기타 기능', types: ['master', 'character', 'npc'], group: 'powers' }
      ]
    };
  },
  computed: {
    visibleCategories() {
      const grp = this.group || 'powers';
      // forType가 지정되면 그 타입의 카테고리를 렌더(스킬/체계 메인 전환 및 보조 탭 공용).
      const type = this.forType || this.actor.type;
      const isOpp = this.isOpposite ?? Boolean(this.forType && this.forType !== this.actor.type);
      return this.categories.filter(c => {
        if (c.group !== grp || !c.types.includes(type)) return false;
        // 기타 기능(etc)은 메인 탭(앞쪽)에만 표시 — 보조 탭에선 제외
        if (isOpp && c.key === 'etc') return false;
        return true;
      });
    }
  },
  methods: {
    toggle(id) {
      this.expanded[id] = !this.expanded[id];
    },
    featuresByCategory(catKey) {
      const items = this.actor.items || [];
      return items.filter(i => i.type === 'feature' && (i.system.category?.value || '') === catKey);
    }
  }
}
</script>
