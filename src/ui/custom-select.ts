import { Check, ChevronDown, createElement } from 'lucide';

interface CustomSelectHandle {
  sync: () => void;
  close: () => void;
}

const instances = new Map<HTMLSelectElement, CustomSelectHandle>();
let globalListenersAttached = false;

function closeAllExcept(exceptSelect?: HTMLSelectElement) {
  for (const [el, handle] of instances) {
    if (!el.isConnected) {
      instances.delete(el);
      continue;
    }
    if (el !== exceptSelect) handle.close();
  }
}

function attachGlobalListeners() {
  if (globalListenersAttached) return;
  globalListenersAttached = true;

  document.addEventListener('click', (e) => {
    const target = e.target as HTMLElement | null;
    if (!target?.closest('.pt-select')) {
      closeAllExcept();
    }
  });

  document.addEventListener('keydown', (e) => {
    if (e.key === 'Escape') {
      closeAllExcept();
    }
  });
}

function makeIcon(iconNode: typeof Check, cls: string): SVGElement {
  const svg = createElement(iconNode);
  svg.setAttribute('class', cls);
  svg.setAttribute('stroke-width', '2');
  return svg;
}

export function enhanceSelect(selectEl: HTMLSelectElement): CustomSelectHandle {
  const existing = instances.get(selectEl);
  if (existing) return existing;

  attachGlobalListeners();

  selectEl.classList.add('pt-native-select-hidden');
  selectEl.tabIndex = -1;

  const wrapper = document.createElement('div');
  wrapper.className = 'pt-select';
  if (selectEl.dataset.variant) {
    wrapper.dataset.variant = selectEl.dataset.variant;
  }

  const trigger = document.createElement('button');
  trigger.type = 'button';
  trigger.className = 'pt-select-trigger';
  trigger.setAttribute('aria-haspopup', 'listbox');
  trigger.setAttribute('aria-expanded', 'false');

  const prefixText = selectEl.dataset.prefix;
  if (prefixText) {
    const prefix = document.createElement('span');
    prefix.className = 'pt-field-prefix';
    prefix.textContent = prefixText;
    trigger.appendChild(prefix);
  }

  const valueSpan = document.createElement('span');
  valueSpan.className = 'pt-select-value truncate';
  trigger.appendChild(valueSpan);
  trigger.appendChild(makeIcon(ChevronDown, 'pt-select-chevron'));

  const menu = document.createElement('div');
  menu.className = 'pt-select-menu hidden';
  menu.setAttribute('role', 'listbox');

  selectEl.parentNode?.insertBefore(wrapper, selectEl);
  wrapper.appendChild(selectEl);
  wrapper.appendChild(trigger);
  wrapper.appendChild(menu);

  let isOpen = false;
  const isSearchable = selectEl.dataset.searchable === 'true';
  let searchQuery = '';

  let searchInput: HTMLInputElement | null = null;
  let optionsContainer: HTMLElement = menu;

  if (isSearchable) {
    menu.dataset.searchable = 'true';
    const searchWrap = document.createElement('div');
    searchWrap.className = 'pt-select-search';
    searchWrap.onclick = (e) => e.stopPropagation();

    searchInput = document.createElement('input');
    searchInput.type = 'text';
    searchInput.className = 'pt-select-search-input';
    searchInput.placeholder = '搜索关键词...';
    searchInput.onclick = (e) => e.stopPropagation();
    searchWrap.appendChild(searchInput);

    optionsContainer = document.createElement('div');
    optionsContainer.className = 'pt-select-options';

    menu.appendChild(searchWrap);
    menu.appendChild(optionsContainer);
  }

  const close = () => {
    if (!isOpen) return;
    isOpen = false;
    trigger.setAttribute('aria-expanded', 'false');
    menu.classList.add('hidden');
    if (searchInput && searchQuery) {
      searchQuery = '';
      searchInput.value = '';
    }
  };

  const renderOptions = () => {
    const allOptions = Array.from(selectEl.options);
    const selectedOpt = allOptions[selectEl.selectedIndex] ?? allOptions[0];
    valueSpan.textContent = selectedOpt ? selectedOpt.textContent || '' : '请选择';

    optionsContainer.innerHTML = '';
    const q = searchQuery.trim().toLowerCase();
    const filtered = q
      ? allOptions.filter(
          (o) =>
            (o.textContent || '').toLowerCase().includes(q) ||
            o.value.toLowerCase().includes(q),
        )
      : allOptions;

    if (filtered.length === 0) {
      const empty = document.createElement('div');
      empty.className = 'pt-select-empty';
      empty.textContent = q ? '未找到匹配项' : '暂无可选项';
      optionsContainer.appendChild(empty);
      return;
    }

    const cap = isSearchable ? 80 : filtered.length;
    const visible = filtered.slice(0, cap);

    for (const opt of visible) {
      const item = document.createElement('button');
      item.type = 'button';
      item.className = 'pt-select-option';
      item.setAttribute('role', 'option');
      const isSelected = opt.value === selectEl.value && Boolean(selectedOpt === opt);
      item.setAttribute('aria-selected', isSelected ? 'true' : 'false');
      if (opt.disabled) item.disabled = true;

      const left = document.createElement('div');
      left.className = 'pt-select-option-main min-w-0';

      const label = document.createElement('span');
      label.className = 'pt-select-option-label truncate';
      label.textContent = opt.textContent || '';
      left.appendChild(label);

      const sub = opt.dataset.sub;
      if (sub) {
        const subEl = document.createElement('span');
        subEl.className = 'pt-select-option-sub mono truncate';
        subEl.textContent = sub;
        left.appendChild(subEl);
      }

      item.appendChild(left);
      if (isSelected) {
        item.appendChild(makeIcon(Check, 'pt-select-check'));
      }

      item.onclick = (e) => {
        e.stopPropagation();
        const prev = selectEl.value;
        selectEl.value = opt.value;
        close();
        sync();
        if (prev !== opt.value) {
          selectEl.dispatchEvent(new Event('change', { bubbles: true }));
        }
      };

      optionsContainer.appendChild(item);
    }

    if (isSearchable && filtered.length > cap) {
      const hint = document.createElement('div');
      hint.className = 'pt-select-empty';
      hint.textContent = `仅展示前 ${cap} / ${filtered.length} 项，输入关键词可继续筛选`;
      optionsContainer.appendChild(hint);
    }
  };

  if (searchInput) {
    searchInput.oninput = () => {
      searchQuery = searchInput!.value;
      renderOptions();
    };
  }

  const syncLabel = () => {
    trigger.disabled = selectEl.disabled;
    const allOptions = Array.from(selectEl.options);
    const selectedOpt = allOptions[selectEl.selectedIndex] ?? allOptions[0];
    valueSpan.textContent = selectedOpt ? selectedOpt.textContent || '' : '请选择';
  };

  const sync = () => {
    syncLabel();
    if (isOpen) {
      renderOptions();
    }
  };

  const open = () => {
    if (selectEl.disabled) return;
    closeAllExcept(selectEl);
    if (searchInput) {
      searchQuery = '';
      searchInput.value = '';
    }
    syncLabel();
    renderOptions();
    isOpen = true;
    trigger.setAttribute('aria-expanded', 'true');
    menu.classList.remove('hidden');

    // Keep menu inside viewport horizontally or respect explicit right alignment
    menu.removeAttribute('data-align');
    const rect = menu.getBoundingClientRect();
    if (selectEl.dataset.menuAlign === 'right' || rect.right > window.innerWidth - 12) {
      menu.dataset.align = 'right';
    }
    if (searchInput) {
      requestAnimationFrame(() => searchInput?.focus());
    }
  };

  trigger.onclick = (e) => {
    e.stopPropagation();
    if (isOpen) close();
    else open();
  };

  const observer = new MutationObserver(() => sync());
  observer.observe(selectEl, { childList: true, attributes: true, attributeFilter: ['disabled'] });

  selectEl.addEventListener('change', () => sync());
  sync();

  const handle = { sync, close };
  instances.set(selectEl, handle);
  return handle;
}

export function enhanceAllSelects(root: ParentNode = document) {
  root.querySelectorAll<HTMLSelectElement>('select').forEach((sel) => enhanceSelect(sel));
}

export function syncSelect(selectEl: HTMLSelectElement) {
  instances.get(selectEl)?.sync();
}
