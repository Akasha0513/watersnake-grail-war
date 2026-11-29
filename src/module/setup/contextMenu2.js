export class ContextMenu2 {
    constructor(element, selector, menuItems, {eventName="contextmenu"}={}) {
  
      /**
       * The target HTMLElement being selected
       * @type {HTMLElement}
       */
      this.element = element;
  
      /**
       * The target CSS selector which activates the menu
       * @type {String}
       */
      this.selector = selector || element.attr("id");
  
      /**
       * An interaction event name which activates the menu
       * @type {String}
       */
      this.eventName = eventName;
  
      /**
       * The array of menu items being rendered
       * @type {Array}
       */
      this.menuItems = menuItems;
  
      /**
       * Track which direction the menu is expanded in
       * @type {Boolean}
       */
      this._expandUp = false;
  
      // Bind to the current element
      this.bind();
    }
  
    /* -------------------------------------------- */
  
    /**
     * A convenience accessor to the context menu HTML object
     * @return {*|jQuery.fn.init|jQuery|HTMLElement}
     */
    get menu() {
      return $("#context-menu2");
    }
  
    /* -------------------------------------------- */
  
    /**
     * Attach a ContextMenu instance to an HTML selector
     */
    bind() {
      // 캡처 단계(capture: true)에서 가로채 #chat-log 코어 채팅 우클릭 메뉴(수정/삭제)보다 먼저 실행한다.
      // [data-grail-menu] 바깥 영역은 그대로 통과시켜 일반 채팅 컨텍스트 메뉴를 유지한다.
      const root = this.element[0];
      if (!root) return;
      root.addEventListener(this.eventName, event => {
        if (this.selector == ".message") return;
        const matched = event.target?.closest?.(this.selector);
        if (!matched) return;

        event.preventDefault();
        event.stopPropagation();
        const parent = $(matched);
        const menu = this.menu;

        // 열려 있는 코어 채팅 컨텍스트 메뉴가 있으면 닫는다.
        if (ui.context && ui.context !== this) {
          ui.context.close?.();
        }
        document.querySelector("#context-menu")?.remove();

        // Remove existing context UI
        $('.context').removeClass("context");

        // Close the current context
        if ( menu.length && $.contains(parent[0], menu[0]) ) this.close();

        // If the new target element is different
        else {
          this.render(parent);
          ui.context = this;
        }
      }, true);

      // 메뉴 바깥 클릭 시 닫기
      document.addEventListener("mousedown", event => {
        const menuEl = document.getElementById("context-menu2");
        if (!menuEl) return;
        if (menuEl.contains(event.target)) return;
        this.close();
      }, true);
    }
  
    /* -------------------------------------------- */
  
    /**
     * Animate closing the menu by sliding up and removing from the DOM
     */
    async close() {
      let menu = this.menu;
      await this._animateClose(menu);
      menu.remove();
      $('.context').removeClass("context");
      delete ui.context;
    }
  
    /* -------------------------------------------- */
  
    async _animateOpen(menu) {
      menu.hide();
      return new Promise(resolve => menu.slideDown(200, resolve));
    }
  
    /* -------------------------------------------- */
  
    async _animateClose(menu) {
      return new Promise(resolve => menu.slideUp(200, resolve));
    }
  
    /* -------------------------------------------- */
  
    /**
     * Render the Context Menu by iterating over the menuItems it contains
     * Check the visibility of each menu item, and only render ones which are allowed by the item's logical condition
     * Attach a click handler to each item which is rendered
     * @param target
     */
    render(target) {
      // 다른 롤에서 다시 열 때 이전 항목이 누적되지 않도록 비우고 배율 초기화
      let html = $("#context-menu2").length ? $("#context-menu2").empty() : $('<nav id="context-menu2" data-mod="1"></nav>');
      html[0].dataset.mod = "1";
      let ol = $('<ol class="context-items"></ol>');
      html.append($(`<h2>${game.i18n.localize('ARCHMAGE.UI.applyChanges')}</h2>`));
      html.append(ol);

      // Determine if user-selected targets are allowed.
      const allowTargeting = game.settings.get('watersnake-grail-war', 'allowTargetDamageApplication');
      let targetType = game.settings.get('watersnake-grail-war', 'userTargetDamageApplicationType');
      if (!allowTargeting && targetType !== 'selected') {
        game.settings.set('watersnake-grail-war', 'userTargetDamageApplicationType', 'selected');
        targetType = 'selected';
      }

      // Add default target type.
      html[0].dataset.target = targetType;
  
      // Build menu items
      for (let item of this.menuItems) {
        
        // Determine menu item visibility (display unless false)
        let display = true;
        if ( item.condition !== undefined ) {
          display = ( item.condition instanceof Function ) ? item.condition(target) : item.condition;
        }
        if ( !display ) continue;
  
        // Construct and add the menu item
        let name = game.i18n.localize(item.name);
        let li = $(`<li class="context-item ${item?.id ?? ''}">${item.icon}${name}</li>`);
        // If this is the target buttons option, set one of them to active.
        if (name.includes('data-target="targeted"')) {
          const button = li.find(`[data-target="${targetType}"]`);
          button.addClass('active');
        }
        li.children("i").addClass("fa-fw");
        li.click(e => {
          e.preventDefault();
          e.stopPropagation();
          item.callback(target, e);
          // If this was a target button, prevent closing the context menu.
          if (!item?.preventClose) {
            this.close();
          }
        });
        ol.append(li);
      }
  
      // Bail out if there are no children
      if ( ol.children().length === 0 ) return;
  
      // Append to target
      this._setPosition(html, target);

      // Deactivate global tooltip
      game.tooltip.deactivate();
  
      // Animate open the menu
      return this._animateOpen(html);
    }
  
    /* -------------------------------------------- */
  
    /**
     * Set the position of the context menu, taking into consideration whether the menu should expand upward or downward
     * @private
     */
    _setPosition(html, target) {
      const targetRect = target[0].getBoundingClientRect();
      const parentRect = target[0].parentElement.getBoundingClientRect();
  
      // Append to target and get the context bounds
      target.css('position', 'relative');
      html.css("visibility", "hidden");
      target.append(html);
      const contextRect = html[0].getBoundingClientRect();
  
      // Determine whether to expand down or expand up
      const bottomHalf = targetRect.bottom > (window.innerHeight / 2);
      this._expandUp = bottomHalf && ((parentRect.bottom - targetRect.bottom) < contextRect.height);

      // Shift left if needed to avoid overflowing
      const horizontalOverflow = parentRect.right - contextRect.right;
      if (horizontalOverflow < 0) {
        html.css("left", Math.floor(horizontalOverflow));
      }
  
      // Display the menu
      html.addClass(this._expandUp ? "expand-up" : "expand-down");
      html.css("visibility", "");
      target.addClass("context");
    }
  }
