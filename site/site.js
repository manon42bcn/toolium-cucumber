const demoList = document.querySelector('.demo-list');
const preview = document.querySelector('.demo-preview');
const title = document.querySelector('.demo-title');
const description = document.querySelector('.demo-description');
const player = document.querySelector('.player');
const playerTitle = document.querySelector('#player-title');
const playerMedia = document.querySelector('.player-media');
const direct = document.querySelector('.player-direct');

const stage = document.querySelector('.stage');
const motion = document.querySelector('.demo-motion');
const expand = document.querySelector('.demo-expand');
let selected = demoList.querySelector('[aria-current]');

function updateMedia() {
  preview.src = motion.checked ? selected.href : selected.dataset.preview;
}

motion.checked = !window.matchMedia('(prefers-reduced-motion: reduce)').matches;
motion.addEventListener('change', updateMedia);
document.querySelector('.demo-controls').hidden = false;
expand.hidden = typeof player.showModal !== 'function';
updateMedia();

function isPlainClick(event) {
  return event.button === 0 && !event.altKey && !event.ctrlKey && !event.metaKey && !event.shiftKey;
}

demoList.addEventListener('click', (event) => {
  const link = event.target.closest('.demo-link');
  if (!link || !isPlainClick(event)) return;

  event.preventDefault();
  selected.removeAttribute('aria-current');
  selected = link;
  link.setAttribute('aria-current', 'true');
  updateMedia();
  preview.alt = link.dataset.title;
  title.textContent = link.dataset.title;
  description.textContent = link.dataset.description;
  if (window.matchMedia('(max-width: 45rem)').matches) {
    stage.scrollIntoView({ block: 'nearest' });
  }
});

expand.addEventListener('click', () => {
  const link = selected;
  playerTitle.textContent = link.dataset.title;
  direct.href = link.href;

  const gif = new Image();
  gif.width = 1280;
  gif.height = 922;
  gif.alt = link.dataset.title;
  gif.src = link.href;
  playerMedia.replaceChildren(gif);
  player.showModal();
});

player.addEventListener('close', () => {
  playerMedia.replaceChildren();
});

const copyClone = document.querySelector('.copy-clone');

if (navigator.clipboard?.writeText) {
  const cloneCommand = document.querySelector('.clone-command');
  const cloneStatus = document.querySelector('.clone-status');

  copyClone.hidden = false;
  copyClone.addEventListener('click', async () => {
    try {
      await navigator.clipboard.writeText(cloneCommand.textContent);
      cloneStatus.textContent = copyClone.dataset.success;
    } catch {
      cloneStatus.textContent = copyClone.dataset.failure;
    }
  });
}
