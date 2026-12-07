/* Homepage: contact links, the copy button, the current-section highlight and liquid glass. */

import { enableRefraction } from '/app/glass.js';

const email = window.SITE_CONFIG?.contactEmail;
const subject = 'A trek map for our tour';
const body = "Hello,\n\nWe'd like an interactive map for one of our treks.\n\nTour name:\nTour page:\nItinerary (a link, or attach it):\n\nThanks,";

if (email) {
  const href = `mailto:${email}?subject=${encodeURIComponent(subject)}&body=${encodeURIComponent(body)}`;
  for (const link of document.querySelectorAll('[data-contact]')) link.href = href;
  for (const node of document.querySelectorAll('[data-email]')) node.textContent = email;
}

let toastTimer = 0;
function toast(message) {
  const node = document.getElementById('toast');
  node.textContent = message;
  node.classList.add('is-on');
  clearTimeout(toastTimer);
  toastTimer = setTimeout(() => node.classList.remove('is-on'), 2200);
}

document.querySelector('[data-copy-email]')?.addEventListener('click', async () => {
  const address = document.querySelector('[data-email]').textContent.trim();
  try {
    await navigator.clipboard.writeText(address);
    toast('Address copied');
  } catch {
    getSelection().selectAllChildren(document.querySelector('[data-email]'));
    toast('Press ⌘C or Ctrl+C to copy');
  }
});

for (const node of document.querySelectorAll('[data-year]')) node.textContent = new Date().getFullYear();

// Highlight the section being read in the navigation.
const links = new Map([...document.querySelectorAll('.nav-links a')].map(a => [a.hash.slice(1), a]));
const sections = [...links.keys()].map(id => document.getElementById(id)).filter(Boolean);
const visible = new Set();
const observer = new IntersectionObserver(entries => {
  for (const entry of entries) {
    if (entry.isIntersecting) visible.add(entry.target.id);
    else visible.delete(entry.target.id);
  }
  const current = sections.find(section => visible.has(section.id))?.id;
  for (const [id, link] of links) link.classList.toggle('is-current', id === current);
}, { rootMargin: '-45% 0px -50% 0px' });
sections.forEach(section => observer.observe(section));

enableRefraction([...document.querySelectorAll('.lg-refract')]);
