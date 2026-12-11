const demoList = document.querySelector('.demo-list');
const preview = document.querySelector('.demo-preview');
const title = document.querySelector('.demo-title');
const description = document.querySelector('.demo-description');
const play = document.querySelector('.demo-play');
const player = document.querySelector('.player');
const playerTitle = document.querySelector('#player-title');
const playerMedia = document.querySelector('.player-media');
const direct = document.querySelector('.player-direct');

function isPlainClick(event) {
  return event.button === 0 && !event.altKey && !event.ctrlKey && !event.metaKey && !event.shiftKey;
}

demoList.addEventListener('click', (event) => {
  const link = event.target.closest('.demo-link');
  if (!link || !isPlainClick(event)) return;

  event.preventDefault();
  demoList.querySelector('[aria-current]')?.removeAttribute('aria-current');
  link.setAttribute('aria-current', 'true');
  preview.src = link.dataset.preview;
  preview.alt = link.dataset.title;
  title.textContent = link.dataset.title;
  description.textContent = link.dataset.description;
  play.href = link.href;

  if (matchMedia('(max-width: 45rem)').matches) {
    play.focus({ preventScroll: true });
    play.closest('.stage').scrollIntoView({ block: 'nearest' });
  }
});

play.addEventListener('click', (event) => {
  if (!isPlainClick(event) || typeof player.showModal !== 'function') return;

  event.preventDefault();
  playerTitle.textContent = title.textContent;
  direct.href = play.href;

  const gif = new Image();
  gif.width = 1280;
  gif.height = 922;
  gif.alt = title.textContent;
  gif.src = play.href;
  playerMedia.replaceChildren(gif);
  player.showModal();
});

player.addEventListener('close', () => {
  playerMedia.replaceChildren();
  play.focus({ preventScroll: true });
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
