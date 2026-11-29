(() => {
  const isZh = (document.documentElement.lang || '').toLowerCase().startsWith('zh');

  // 1. Live 9-Harness Working Indicator Widget
  const widget = document.getElementById('work-widget');
  if (widget) {
    const markEl = document.getElementById('work-mark');
    const statusEl = document.getElementById('work-status');
    const timerEl = document.getElementById('work-timer');
    const dockEl = document.getElementById('work-dock');
    const motionBtns = [...widget.querySelectorAll('.motion-btn[data-motion]')];

    const HARNESSES = [
      { id: 'dsh', label: 'DSH', icon: './icons/dsh.svg', color: '#6E8BFF', glow: 'rgba(110,139,255,0.34)', zh: '深度求索中', en: 'DeepSeek reasoning', motion: 'bounce', baseSec: 8 },
      { id: 'codex', label: 'Codex', icon: './icons/codex.svg', color: '#E5E7EB', glow: 'rgba(229,231,235,0.24)', zh: 'Codex 编码执行中', en: 'Codex editing & testing', motion: 'spin', baseSec: 12 },
      { id: 'claude', label: 'Claude', icon: './icons/claude-color.svg', color: '#E08261', glow: 'rgba(224,130,97,0.34)', zh: 'Claude Code 深度思考中', en: 'Claude Code reviewing', motion: 'breathe', baseSec: 15 },
      { id: 'zcode', label: 'ZCode', icon: './icons/zcode.svg', color: '#F8FAFC', glow: 'rgba(248,250,252,0.22)', zh: 'ZCode 协同分析中', en: 'ZCode analyzing', motion: 'bounce', baseSec: 6 },
      { id: 'copilot', label: 'Copilot', icon: './icons/copilot.svg', color: '#A5B4FC', glow: 'rgba(165,180,252,0.32)', zh: 'Copilot 代码生成中', en: 'Copilot generating', motion: 'spin', baseSec: 9 },
      { id: 'opencode', label: 'OpenCode', icon: './icons/opencode.svg', color: '#E2E8F0', glow: 'rgba(226,232,240,0.24)', zh: 'OpenCode 工具调用中', en: 'OpenCode running tools', motion: 'breathe', baseSec: 11 },
      { id: 'antigravity', label: 'Antigravity', icon: './icons/antigravity.svg', color: '#93C5FD', glow: 'rgba(147,197,253,0.34)', zh: 'Antigravity 多步推理中', en: 'Antigravity planning', motion: 'bounce', baseSec: 14 },
      { id: 'cursor', label: 'Cursor', icon: './icons/cursor.svg', color: '#F1F5F9', glow: 'rgba(241,245,249,0.24)', zh: 'Cursor 上下文编辑中', en: 'Cursor applying edits', motion: 'spin', baseSec: 7 },
      { id: 'grok', label: 'Grok', icon: './icons/grok.svg', color: '#CBD5E1', glow: 'rgba(203,213,225,0.24)', zh: 'Grok CLI 实时检索中', en: 'Grok CLI researching', motion: 'breathe', baseSec: 5 },
    ];

    const svgCache = new Map();
    let idx = 0;
    let lockedMotion = null;
    let elapsedOffset = 0;
    let rotateTimer = null;

    Promise.all(
      HARNESSES.map((h) =>
        fetch(h.icon)
          .then((r) => r.text())
          .then((txt) => svgCache.set(h.id, txt))
          .catch(() => svgCache.set(h.id, '')),
      ),
    ).then(() => {
      dockEl.innerHTML = HARNESSES.map(
        (h, i) =>
          `<button type="button" class="dock-btn" data-idx="${i}" aria-pressed="${i === 0}"><span class="di">${svgCache.get(h.id) || ''}</span><span>${h.label}</span></button>`,
      ).join('');

      const dockBtns = [...dockEl.querySelectorAll('.dock-btn')];
      function render(nextIdx) {
        idx = nextIdx;
        elapsedOffset = 0;
        const h = HARNESSES[idx];
        const motion = lockedMotion || h.motion;
        widget.style.setProperty('--w-glow', h.glow);
        widget.style.setProperty('--w-accent', h.color);
        markEl.setAttribute('data-motion', motion);
        markEl.innerHTML = svgCache.get(h.id) || '';
        statusEl.textContent = isZh ? h.zh : h.en;
        timerEl.textContent = isZh ? `${h.baseSec} 秒` : `${h.baseSec}s`;
        dockBtns.forEach((b, i) => b.setAttribute('aria-pressed', String(i === idx)));
        motionBtns.forEach((b) => b.setAttribute('aria-pressed', String(b.dataset.motion === motion)));
      }

      function startAuto() {
        clearInterval(rotateTimer);
        widget.classList.remove('is-paused');
        rotateTimer = setInterval(() => render((idx + 1) % HARNESSES.length), 2400);
      }

      dockBtns.forEach((btn) => {
        btn.addEventListener('click', () => {
          render(Number(btn.dataset.idx));
          startAuto();
        });
      });

      motionBtns.forEach((btn) => {
        btn.addEventListener('click', () => {
          lockedMotion = btn.dataset.motion;
          render(idx);
        });
      });

      setInterval(() => {
        elapsedOffset += 1;
        const sec = HARNESSES[idx].baseSec + elapsedOffset;
        timerEl.textContent = isZh ? `${sec} 秒` : `${sec}s`;
      }, 1000);

      render(0);
      startAuto();
    });
  }

  // 2. Interactive Showcase Tabs
  const tabs = [...document.querySelectorAll('.stage-tab[aria-controls]')];
  const panels = new Map(
    tabs.map((tab) => [tab, document.getElementById(tab.getAttribute('aria-controls'))]),
  );
  const caption = document.getElementById('stage-caption');

  function activate(target) {
    for (const [tab, panel] of panels) {
      const active = tab === target;
      tab.setAttribute('aria-selected', String(active));
      if (panel) panel.hidden = !active;
      const vid = panel?.querySelector('video');
      if (vid) {
        if (active) vid.play().catch(() => {});
        else vid.pause();
      }
    }
    if (caption && target.dataset.caption) caption.textContent = target.dataset.caption;
  }

  for (const tab of tabs) tab.addEventListener('click', () => activate(tab));

  // 3. Video Play/Pause (supports multiple showcase video panels)
  document.querySelectorAll('.video-ctrl').forEach((toggleBtn) => {
    const panel = toggleBtn.closest('.stage-panel');
    const video = panel?.querySelector('video');
    if (!video) return;
    const lp = toggleBtn.dataset.play || 'Play';
    const ls = toggleBtn.dataset.pause || 'Pause';
    const sync = () => { toggleBtn.textContent = video.paused ? lp : ls; };
    toggleBtn.addEventListener('click', () => {
      if (video.paused) video.play().catch(() => {});
      else video.pause();
      sync();
    });
    video.addEventListener('play', sync);
    video.addEventListener('pause', sync);
    sync();
  });

  // 4. Native Interactive Click-Star CTA Animation Loop
  const starScene = document.getElementById('star-anim-scene');
  if (starScene) {
    const starBtn = starScene.querySelector('.star-btn-live');
    const countEl = starScene.querySelector('.star-count-pill');
    const reduced = window.matchMedia('(prefers-reduced-motion: reduce)').matches;
    let timers = [];
    let loopTimer = null;

    const triggerBurst = () => {
      starScene.classList.remove('is-bursting');
      void starScene.offsetWidth;
      starScene.classList.add('is-bursting');
    };

    const setPhase = (phase) => {
      starScene.setAttribute('data-phase', phase);
      if (countEl) countEl.textContent = phase === 'starred' ? '★ +1' : '★';
    };

    const runCycle = () => {
      timers.forEach(clearTimeout);
      timers = [];
      setPhase('idle');
      starScene.classList.remove('is-bursting');
      timers.push(setTimeout(() => setPhase('aim'), 450));
      timers.push(setTimeout(() => setPhase('press'), 1120));
      timers.push(
        setTimeout(() => {
          setPhase('starred');
          triggerBurst();
        }, 1300),
      );
      timers.push(setTimeout(() => setPhase('idle'), 3650));
    };

    if (reduced) {
      setPhase('starred');
    } else {
      runCycle();
      loopTimer = setInterval(runCycle, 4300);
    }

    if (starBtn) {
      starBtn.addEventListener('mouseenter', () => {
        clearInterval(loopTimer);
        timers.forEach(clearTimeout);
        setPhase('starred');
        triggerBurst();
      });
      starBtn.addEventListener('mouseleave', () => {
        if (!reduced) {
          loopTimer = setInterval(runCycle, 4300);
        }
      });
      starBtn.addEventListener('click', () => {
        setPhase('starred');
        triggerBurst();
      });
    }
  }

  // 5. Lightbox Zoom
  const lightbox = document.getElementById('lightbox');
  const lightboxImg = lightbox?.querySelector('img');
  if (lightbox && lightboxImg) {
    document.querySelectorAll('[data-zoomable]').forEach((img) => {
      img.addEventListener('click', () => {
        lightboxImg.src = img.currentSrc || img.src;
        lightboxImg.alt = img.alt || '';
        lightbox.hidden = false;
      });
    });
    const close = () => { lightbox.hidden = true; };
    lightbox.addEventListener('click', close);
    window.addEventListener('keydown', (e) => {
      if (e.key === 'Escape' && !lightbox.hidden) close();
    });
  }
})();
