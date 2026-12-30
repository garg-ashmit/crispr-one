document.addEventListener('keydown', function (e) { if (e.key === 'Escape' && location.hash === '#menu') { location.hash = ''; } });

// Buttons made from a label: Enter and Space open the file box, and the chosen files are listed below.
document.addEventListener('keydown', function (e) {
  var t = e.target;
  if ((e.key === 'Enter' || e.key === ' ') && t && t.tagName === 'LABEL' && t.htmlFor) { var i = document.getElementById(t.htmlFor); if (i) { e.preventDefault(); i.click(); } }
});
document.addEventListener('change', function (e) {
  var i = e.target;
  if (!i || !i.dataset || !i.dataset.list) return;
  var ul = document.getElementById(i.dataset.list);
  if (!ul) return;
  ul.textContent = '';
  Array.prototype.forEach.call(i.files, function (f) {
    var li = document.createElement('li');
    li.textContent = f.name + ' · ' + (f.size >= 1048576 ? (f.size / 1048576).toFixed(1) + ' MB' : Math.max(1, Math.round(f.size / 1024)) + ' KB');
    ul.appendChild(li);
  });
});
