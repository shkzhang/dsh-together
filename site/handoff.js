(() => {
  // Interactive Showcase Tabs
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
    if (caption && target.dataset.caption) {
      caption.textContent = target.dataset.caption;
    }
  }

  for (const tab of tabs) {
    tab.addEventListener('click', () => activate(tab));
  }

  // Video play/pause toggle
  const video = document.getElementById('hero-video');
  const toggleBtn = document.getElementById('video-toggle');
  if (video && toggleBtn) {
    const labelPlay = toggleBtn.dataset.play || 'Play';
    const labelPause = toggleBtn.dataset.pause || 'Pause';
    const sync = () => {
      toggleBtn.textContent = video.paused ? labelPlay : labelPause;
    };
    toggleBtn.addEventListener('click', () => {
      if (video.paused) video.play().catch(() => {});
      else video.pause();
      sync();
    });
    video.addEventListener('play', sync);
    video.addEventListener('pause', sync);
    sync();
  }

  // Lightbox zoom for screenshots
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
    const close = () => {
      lightbox.hidden = true;
    };
    lightbox.addEventListener('click', close);
    window.addEventListener('keydown', (e) => {
      if (e.key === 'Escape' && !lightbox.hidden) close();
    });
  }
})();
