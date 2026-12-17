/* view-toggle.js — Terminal / WinBox view switcher for MikroTik writeups.
   Toggles html[data-view] between "terminal" and "winbox"; CSS in each post
   hides .term-wrap in winbox mode and .ui-shot in terminal mode. The choice
   persists in localStorage so it carries across posts. Loaded non-defer in
   <head> (after theme.js) so the saved mode applies before first paint. */
(function () {
  var KEY = 'mt-view';
  var root = document.documentElement;

  function norm(v) { return v === 'winbox' ? 'winbox' : 'terminal'; }

  function apply(v) {
    v = norm(v);
    root.setAttribute('data-view', v);
    var btns = document.querySelectorAll('.view-toggle .vt-btn');
    for (var i = 0; i < btns.length; i++) {
      var active = btns[i].getAttribute('data-view') === v;
      btns[i].classList.toggle('is-active', active);
      btns[i].setAttribute('aria-selected', active ? 'true' : 'false');
    }
  }

  // Apply the saved preference as early as possible (html element already exists).
  var saved = null;
  try { saved = localStorage.getItem(KEY); } catch (e) {}
  if (saved) { root.setAttribute('data-view', norm(saved)); }

  function wire() {
    var tog = document.querySelector('.view-toggle');
    if (!tog) return;
    apply(root.getAttribute('data-view') || 'terminal');
    tog.addEventListener('click', function (e) {
      var b = e.target.closest ? e.target.closest('.vt-btn') : null;
      if (!b) return;
      var v = norm(b.getAttribute('data-view'));
      apply(v);
      try { localStorage.setItem(KEY, v); } catch (e) {}
    });
  }

  if (document.readyState !== 'loading') wire();
  else document.addEventListener('DOMContentLoaded', wire);
})();
