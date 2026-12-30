(function () {
  var out = document.getElementById('dl'), done = document.getElementById('done');
  var t = location.hash.slice(1);
  if (t) { try { history.replaceState(null, '', location.pathname); } catch (e) {} } else { try { t = sessionStorage.getItem('dl') || ''; } catch (e) {} }
  function say(m, ok) { out.textContent = m; if (ok) done.hidden = false; }
  if (!t) return say('This link is not complete. Open it again from AuthBahn.');
  fetch('/device-link/confirm', { method: 'POST', credentials: 'same-origin', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ ticket: t }) })
    .then(function (r) { return r.json().then(function (j) { return { s: r.status, j: j }; }); })
    .then(function (x) {
      if (x.s === 401) { try { sessionStorage.setItem('dl', t); } catch (e) {} location.href = '/auth/start?next=/device-link'; return; }
      try { sessionStorage.removeItem('dl'); } catch (e) {}
      say(x.j.message || 'Done.', x.s === 200);
    })
    .catch(function () { say('Something went wrong. Open the link again from AuthBahn.'); });
})();
