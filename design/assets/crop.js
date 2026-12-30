(function () {
  var input = document.getElementById('photo'), box = document.getElementById('cropBox'), cv = document.getElementById('cv'), zoom = document.getElementById('zoom'), send = document.getElementById('send'), form = document.getElementById('photoForm');
  if (!input || !cv || !window.FileReader) return;
  var img = new Image(), ox = 0, oy = 0, base = 1, drag = null, ready = false;
  function draw() {
    var s = base * Number(zoom.value), c = cv.getContext('2d');
    var w = img.width * s, h = img.height * s;
    ox = Math.min(0, Math.max(cv.width - w, ox)); oy = Math.min(0, Math.max(cv.height - h, oy));
    c.fillStyle = '#fff'; c.fillRect(0, 0, cv.width, cv.height); c.drawImage(img, ox, oy, w, h);
  }
  input.addEventListener('change', function () {
    var f = input.files && input.files[0]; if (!f) return;
    img = new Image();
    img.onload = function () { base = Math.max(cv.width / img.width, cv.height / img.height); zoom.value = 1; ox = (cv.width - img.width * base) / 2; oy = (cv.height - img.height * base) / 2; ready = true; box.hidden = false; send.hidden = false; draw(); };
    img.src = URL.createObjectURL(f);
  });
  zoom.addEventListener('input', draw);
  function pos(e) { var b = cv.getBoundingClientRect(), t = e.touches ? e.touches[0] : e; return { x: (t.clientX - b.left) * cv.width / b.width, y: (t.clientY - b.top) * cv.height / b.height }; }
  function down(e) { drag = pos(e); e.preventDefault(); }
  function move(e) { if (!drag) return; var p = pos(e); ox += p.x - drag.x; oy += p.y - drag.y; drag = p; draw(); e.preventDefault(); }
  function up() { drag = null; }
  cv.addEventListener('mousedown', down); window.addEventListener('mousemove', move); window.addEventListener('mouseup', up);
  cv.addEventListener('touchstart', down, { passive: false }); cv.addEventListener('touchmove', move, { passive: false }); cv.addEventListener('touchend', up);
  // The chosen square is sent instead of the original file; the server still decodes and re-encodes it.
  form.addEventListener('submit', function (e) {
    if (!ready || !cv.toBlob) return;
    e.preventDefault();
    cv.toBlob(function (blob) {
      var d = new DataTransfer(); d.items.add(new File([blob], 'photo.png', { type: 'image/png' })); input.files = d.files; form.submit();
    }, 'image/png');
  });
})();
