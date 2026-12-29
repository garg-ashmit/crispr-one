#!/usr/bin/env python3
"""Turn the design export ("Crisper One Design.html", a bundle of bundles) into server-side templates.

Output: design/templates/*.html (the design's own markup, with data holes) and design/assets/* (Montserrat, logos).
Re-run after refining the design:  python3 tools/import-design.py "Crisper One Design.html"
The hand-made changes are the REPLACEMENTS below, so they survive a re-import. Nothing here is generated at runtime.
"""
import base64, gzip, hashlib, json, os, re, sys

SRC = sys.argv[1] if len(sys.argv) > 1 else 'Crisper One Design.html'
OUT = os.path.join(os.path.dirname(os.path.abspath(__file__)), '..', 'design')
PAGES = {'Sign in': 'signin', 'Home': 'home', 'Token activity': 'tokens', 'Account': 'account', 'About and docs': 'about', 'First launch': 'welcome'}
ROUTES = {'Home.dc.html': '/', 'Activity.dc.html': '/tokens', 'Account.dc.html': '/account', 'About.dc.html': '/about'}


def bundle(html):
    blk = lambda t: re.search(r'<script type="__bundler/%s">(.*?)</script>' % t, html, re.S).group(1)
    man = json.loads(blk('manifest'))
    files = {}
    for k, v in man.items():
        raw = base64.b64decode(v['data'])
        files[k] = (v['mime'], gzip.decompress(raw) if v.get('compressed') else raw)
    return files, json.loads(blk('template')), json.loads(blk('page_order') or '[]')


def must(text, old, new, page, count=None):
    n = text.count(old)
    if n == 0 or (count and n != count):
        print(f'  WARNING {page}: expected {count or ">=1"} of {old[:50]!r}, found {n}')
    return text.replace(old, new)


outer, _, order = bundle(open(SRC, encoding='utf-8').read())
os.makedirs(f'{OUT}/templates', exist_ok=True)
os.makedirs(f'{OUT}/assets', exist_ok=True)
logos = {}
for uid in order:
    mime, data = outer[uid]
    inner, tpl, _ = bundle(data.decode('utf-8'))
    title = re.search(r'<title>(.*?)</title>', tpl).group(1)
    name = PAGES.get(title)
    if not name:
        print('skip', title); continue
    # assets: map every embedded uuid to a stable file name by content
    asset = {}
    for k, (m, d) in inner.items():
        if m == 'font/woff2':
            asset[k] = '/assets/montserrat.woff2'; open(f'{OUT}/assets/montserrat.woff2', 'wb').write(d)
        elif m == 'image/png':
            h = hashlib.sha1(d).hexdigest()[:8]
            nm = {'6971f541': 'logo-on-dark.png', '786f0411': 'logo-on-light.png'}.get(h, f'logo-{h}.png')
            logos.setdefault(nm, d); asset[k] = f'/assets/{nm}'
    helmet = re.search(r'<helmet>(.*?)</helmet>', tpl, re.S).group(1)
    styles = '\n'.join(re.findall(r'<style>(.*?)</style>', helmet, re.S))
    styles = re.sub(r'/\*[^*]*\*/\s*@font-face\s*\{[^}]*gstatic[^}]*\}', '', styles)  # no third-party font requests
    body = re.search(r'</helmet>(.*)</x-dc>', tpl, re.S).group(1)
    for k, v in asset.items():
        styles, body = styles.replace(k, v), body.replace(k, v)
    body = re.sub(r'\ssc-camel-on-[\w-]+="[^"]*"', '', body)
    body = body.replace('sc-camel-view-box', 'viewBox')
    body = re.sub(r'\shint-placeholder-[\w-]+="[^"]*"', '', body)
    for old, new in ROUTES.items():
        body = body.replace(f'href="{old}"', f'href="{new}"')
    p = name
    if name in ('home', 'tokens', 'account', 'about'):
        body = must(body, '>AB</div>', '>{{{avatar}}}</div>', p)
        # ONE shared top bar and footer for every signed-in page (the design's pages each carried their own copy, which drifted)
        root = re.match(r'\s*(<div style="[^"]*)min-height: \d+px;([^"]*">)', body)
        rootend = root.end()
        pg = body.rfind('<div', 0, body.index('class="pg"'))
        topbar = body[rootend:pg]
        if name == 'home':
            chip = re.search(r'(<div style="[^"]*">)student(</div>)', topbar)
            topbar = topbar.replace(chip.group(0), chip.group(1) + '{{role}}' + chip.group(2) +
                '<form method="post" action="/logout" style="margin:0"><input type="hidden" name="csrf" value="{{csrf}}">'
                '<button type="submit" style="font-family:inherit;font-size:12px;font-weight:600;color:#5B6363;background:none;border:0;cursor:pointer;text-decoration:underline;text-underline-offset:4px;padding:0 4px;min-height:36px">Sign out</button></form>')
            for href, key in (('/about', 'about'), ('/', 'home'), ('/tokens', 'tokens'), ('/account', 'account')):
                topbar = re.sub(r'(<a href="%s" style="[^"]*border-bottom: 3px solid )(?:transparent|#1FAE98)' % re.escape(href), r'\g<1>{{b_%s}}' % key, topbar)
            t = re.search(r'<a href="/tokens"[^>]*>Tokens</a>', topbar)
            topbar = topbar.replace(t.group(0), '<sc-if value="{{showTokens}}">' + t.group(0) + '</sc-if>')
            about = re.search(r'<a href="/about" style="([^"]*)">', topbar)
            navloop = '<sc-for list="{{navTiles}}" as="n"><a href="{{n.href}}" rel="noopener" style="' + about.group(1).replace('{{b_about}}', 'transparent') + '">{{n.name}}</a></sc-for>'
            topbar = topbar.replace(about.group(0), navloop + about.group(0), 1)
            os.makedirs(f'{OUT}/partials', exist_ok=True)
            open(f'{OUT}/partials/topbar.html', 'w').write(topbar)
        body = '<div class="shell">' + root.group(1) + 'flex: 1;' + root.group(2) + '{{{topbar}}}' + body[pg:] + '{{{footer}}}</div>'
        styles += '\n.shell{min-height:100vh;display:flex;flex-direction:column}\na[aria-disabled="true"]{pointer-events:none;cursor:default}'
    if name == 'home':
        body = must(body, 'Welcome back, [YOUR NAME]', 'Welcome back, {{name}}', p)
        # tiles: one loop over the service_tiles table, so apps can be added without touching the design
        i = body.index('>Content portal<'); a0 = body.rfind('<a ', 0, i); first_end = body.index('</a>', i) + 4
        j = body.index('>Hosting<'); last_end = body.index('</a>', j) + 4
        tile = body[a0:first_end]
        icons = {}
        for nm, slug in (('Content portal', 'content-portal'), ('Moderation', 'moderation'), ('AuthBahn', 'authbahn'), ('Files', 'files'), ('Git', 'git'), ('Hosting', 'hosting')):
            k = body.index('>%s<' % nm); sa = body.rfind('<svg', 0, k); icons[slug] = re.sub(r'^<svg[^>]*>|</svg>$', '', body[sa:body.index('</svg>', sa) + 6])
        json.dump(icons, open(f'{OUT}/icons.json', 'w'), indent=1)
        tile = re.sub(r'<svg.*?</svg>', '{{{t.icon}}}', tile, flags=re.S)
        tile = tile.replace('href="#"', 'href="{{t.href}}"{{{t.attrs}}}', 1)
        tile = re.sub(r'(<span style="[^"]*">)Coming soon(</span>)', r'<sc-if value="{{t.soon}}">\1Coming soon\2</sc-if>', tile)
        tile = tile.replace('>Content portal<', '>{{t.name}}<').replace('>Upload, browse and download study material.<', '>{{t.description}}<')
        body = body[:a0] + '<sc-for list="{{tiles}}" as="t">' + tile + '</sc-for>' + body[last_end:]
        # token card: teachers are outside the token system
        body = must(body, '>Your tokens<', '>{{tokensTitle}}<', p)
        body = must(body, '>{{balance}}<', '>{{balanceText}}<', p) if '>{{balance}}<' in body else must(body, '>240<', '>{{balanceText}}<', p)
        k = body.index('>Recent activity<'); k = body.index('</div>', k) + 6
        body = body[:k] + '<sc-if value="{{noRecent}}"><div style="font-size: 14px; line-height: 22px; color: #5B6363">{{noRecentText}}</div></sc-if>' + body[k:]
        k = body.index('View full history'); ka = body.rfind('<a ', 0, k); kb = body.index('</a>', k) + 4
        body = body[:ka] + '<sc-if value="{{showTokens}}">' + body[ka:kb] + '</sc-if>' + body[kb:]
    if name == 'tokens':
        body = must(body, '>240<', '>{{balance}}<', p)
        i = body.index('Load older activity'); a = max(body.rfind('<a ', 0, i), body.rfind('<button', 0, i))
        end = body.index('</', i); end = body.index('>', end) + 1
        el = body[a:end]
        el = re.sub(r'^<(a|button)\b', '<a', el); el = re.sub(r'</(a|button)>$', '</a>', el)
        el = re.sub(r'\shref="[^"]*"', '', el, count=1).replace('<a', '<a href="{{nextHref}}"', 1)
        body = body[:a] + '<sc-if value="{{hasNext}}">' + el + '</sc-if>' + body[end:]
    if name == 'account':
        body = must(body, '[YOUR NAME]', '{{name}}', p)
        body = must(body, '>name@example.edu<', '>{{email}}<', p)
        body = must(body, '>Student<', '>{{roleLabel}}<', p)
        body = must(body, '>college account<', '>{{method}}<', p)
        body = must(body, '{{balance}} tokens', '{{balanceText}}', p) if '{{balance}} tokens' in body else must(body, '240 tokens', '{{balanceText}}', p)
        # Edit profile is a real link now
        body = re.sub(r'<button type="button"( style="[^"]*")>Edit profile</button>', lambda m: '<a href="/account/edit"' + m.group(1)[:-1] + '; display: inline-flex; align-items: center; justify-content: center; text-decoration: none">Edit profile</a>', body)
        # not built yet: shown, but visibly disabled instead of silently dead
        body = re.sub(r'<button type="button"( style="[^"]*")>Change</button>', lambda m: '<a href="/account/password"' + m.group(1)[:-1] + '; display: inline-flex; align-items: center; justify-content: center; text-decoration: none">{{passwordLabel}}</a>', body)
        for label, why in (('Add key', 'SSH keys arrive with campus git'),):
            body = re.sub(r'<button type="button"( style="[^"]*")>%s</button>' % label, lambda m: f'<button type="button" disabled title="{why}"' + m.group(1)[:-1] + f'; opacity: .5; cursor: not-allowed">{label}</button>', body)
        k0 = body.index('<button type="button" role="switch" aria-checked="{{mfa.on}}"'); k1 = body.index('</button>', k0) + 9
        body = body[:k0] + '<a href="/account/security" style="font-family: inherit; font-weight: 600; font-size: 14px; border-radius: 8px; cursor: pointer; box-sizing: border-box; padding: 0 20px; min-height: 44px; background: #FFFFFF; color: #4A4A4A; border: 1.5px solid #4A4A4A; display: inline-flex; align-items: center; justify-content: center; text-decoration: none">{{mfaState}} · {{mfaLabel}}</a>' + body[k1:]
        body = body.replace('Authenticator or security key. Required for moderators and admins.', 'An authenticator app on your phone. Optional for students and teachers; required for moderators and admins.')
        for key, lab in (('n1', 'Token changes'), ('n2', 'Upload reviews'), ('n3', 'New sign-ins')):
            start = body.index('<button type="button" role="switch" aria-checked="{{%s.on}}"' % key); stop = body.index('</button>', start) + 9
            btn = body[start:stop].replace('type="button"', 'type="submit"', 1)
            body = body[:start] + '<form method="post" action="/account/prefs" style="margin:0"><input type="hidden" name="csrf" value="{{csrf}}"><input type="hidden" name="key" value="%s">' % key + btn + '</form>' + body[stop:]
        # "Your data": one row per app that offers a data download (data_label / data_url on the tile)
        k = body.index('>Notifications<'); card = body.rfind('<div style="box-sizing: border-box; display: flex; flex-direction: column;', 0, k)
        DATA = (
            '<sc-if value="{{hasData}}"><div style="box-sizing: border-box; display: flex; flex-direction: column; gap: 16px; padding: 24px; background: #FFFFFF; border: 1px solid #E3E6E6; border-radius: 12px">'
            '<h2 style="margin: 0; font-size: 18px; line-height: 26px; font-weight: 700; color: #4A4A4A">Your data</h2>'
            '<sc-for list="{{dataRows}}" as="d"><div style="display: flex; align-items: center; justify-content: space-between; gap: 16px">'
            '<div style="display: flex; flex-direction: column; gap: 2px"><div style="font-size: 14px; font-weight: 600">{{d.label}}</div><div style="font-size: 12px; line-height: 1.55; color: #5B6363">{{d.description}}</div></div>'
            '<sc-if value="{{d.soon}}"><span style="font-size: 12px; font-weight: 600; padding: 4px 12px; border-radius: 999px; border: 1px solid #E3E6E6; color: #5B6363; white-space: nowrap">Coming soon</span></sc-if>'
            '<sc-if value="{{d.live}}"><a href="{{d.href}}" rel="noopener" style="font-family: inherit; font-weight: 600; font-size: 14px; border-radius: 8px; padding: 0 20px; min-height: 44px; display: inline-flex; align-items: center; text-decoration: none; border: 1.5px solid #4A4A4A; color: #4A4A4A; box-sizing: border-box">Open</a></sc-if>'
            '</div></sc-for></div></sc-if>')
        body = body[:card] + DATA + body[card:]
        # services list: same data as the home tiles
        i = body.index('>Content portal<'); ra = body.rfind('<div style="display: flex; align-items: center; gap: 12px">', 0, i)
        rb = body.index('</div> </div>', i) if False else None
        j = body.index('>Hosting<'); rb = body.index('Linked', j); rb = body.index('</div>', rb) + 6; rb = body.index('</div>', rb) + 6
        k = body.index('Coming soon', i); first_end = body.index('</div>', k) + 6   # the first row only: it is the loop's pattern
        row = body[ra:first_end]
        row = re.sub(r'<svg.*?</svg>', '{{{t.icon20}}}', row, flags=re.S)
        row = re.sub(r'>Content portal<', '>{{t.name}}<', row); row = re.sub(r'>(Coming soon|Linked)<', '>{{t.status}}<', row)
        body = body[:ra] + '<sc-for list="{{tiles}}" as="t">' + row + '</sc-for>' + body[rb:]
    if name == 'edit':
        pass
    if name in ('signin', 'welcome'):
        body = re.sub(r'<button type="button"( sc-camel-on-click="\{\{toSignup\}\}")?([^>]*)>(Create an account)</button>', '', body) if False else body
        body = body.replace('href="/"', 'href="{{googleHref}}"')  # the sign-in buttons: Google (this interaction's route; explains itself when not configured)
        # create-account / back links become real links; the create button is shown but disabled until build step 7
        body = re.sub(r'<button type="button"\s+style="([^"]*)">(Create an account)</button>', r'<a href="?step=signup" style="\1;display:inline-flex;align-items:center">\2</a>', body)
        body = re.sub(r'<button type="button"\s+style="([^"]*)">(Sign in)</button>', r'<a href="?" style="\1;display:inline-flex;align-items:center">\2</a>', body)
        body = re.sub(r'<button type="button"\s+style="([^"]*)">(Create account)</button>',
                      r'<button type="button" disabled title="Own accounts arrive in build step 7" style="\1;opacity:.5;cursor:not-allowed">\2 (soon)</button>', body)
        body = body.replace('<div style="display: flex; gap: 12px; padding: 12px 16px; border-radius: 8px; border: 1px solid #3F8FC4', '{{{devPanel}}}<div style="display: flex; gap: 12px; padding: 12px 16px; border-radius: 8px; border: 1px solid #3F8FC4', 1)
        body = re.sub(r'(<input type="(?:email|password|text)"[^>]*?)\s*value="\{\{(\w+)\.value\}\}"', lambda m: f'{m.group(1)} name="{m.group(2)}"', body)
        if name == 'signin':
            # the password block of the sign-in step becomes a real form: e-mail + password, a working "Sign in" button, a "Forgot password?" link
            st = body.index('<sc-if value="{{isSignin}}"'); en = body.index('<sc-if value="{{isSignup}}"')
            blk = body[st:en]
            i = blk.index('College e-mail<input type="email"'); fa = blk.rfind('<div style="', 0, i)
            fb = blk.index('>Sign in</a>', i); fb2 = blk.index('</div>', fb) + 6
            grp = blk[fa:fb2]
            opent = re.match(r'<div (style="[^"]*")>', grp).group(1)
            grp = grp.replace(re.match(r'<div style="[^"]*">', grp).group(0), '<form method="post" action="{{passwordAction}}" ' + opent + '>' + '<sc-if value="{{error}}"><div role="alert" style="padding: 12px 16px; border-radius: 8px; border: 1px solid #D9604C; font-size: 14px; line-height: 22px">{{error}}</div></sc-if>', 1)
            grp = grp[:grp.rindex('</div>')] + '</form>'
            grp = grp.replace('name="pass"', 'name="password"').replace('name="email"', 'name="email" value="{{emailValue}}" required', 1).replace('name="password"', 'name="password" required', 1)
            grp = grp.replace('<a href="#"', '<a href="{{forgotHref}}"', 1)
            m = re.search(r'<a href="\{\{googleHref\}\}" (style="[^"]*")>Sign in</a>', grp)
            grp = grp.replace(m.group(0), '<button type="submit" ' + m.group(1)[:-1] + '; background: #FFFFFF; cursor: pointer; width: 100%">Sign in</button>')
            body = body[:st] + blk[:fa] + grp + blk[fb2:] + body[en:]
    doc = ('<!doctype html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1">'
           f'<title>{title} · Crispr One</title><style>{styles}</style></head><body>{body}</body></html>')
    open(f'{OUT}/templates/{name}.html', 'w').write(doc)
    print('wrote', name, len(doc))
for nm, d in logos.items():
    open(f'{OUT}/assets/{nm}', 'wb').write(d)
print('logos', {h: len(d) for h, d in logos.items()})


# ---- pages that are not in the design export, written in the same visual language (same fonts, colours, spacing) ----
account_css = re.search(r'<style>(.*?)</style>', open(f'{OUT}/templates/account.html').read(), re.S).group(1)
FIELD = 'font-family: inherit; font-size: 14px; font-weight: 400; height: 44px; box-sizing: border-box; width: 100%; padding: 0 16px; border: 1px solid #C9CFCF; border-radius: 8px; color: #2B2B2B; background: #FFFFFF'
EDIT = f'''<div class="shell"><div style="flex: 1; box-sizing: border-box; background: #FFFFFF; color: #2B2B2B; font-family: 'Montserrat', Helvetica, Arial, sans-serif; display: flex; flex-direction: column">{{{{{{topbar}}}}}}
<div class="pg" style="width: 100%; max-width: 1280px; box-sizing: border-box; margin: 0 auto; padding: 48px 40px; display: flex; flex-direction: column; gap: 32px">
  <div style="display: flex; flex-direction: column; gap: 8px"><a href="/account" style="font-size: 14px; color: #137A69; text-decoration: underline; text-underline-offset: 4px">← Account</a>
    <h1 style="margin: 0; font-size: 32px; line-height: 40px; font-weight: 700; color: #4A4A4A">Edit profile</h1>
    <p style="margin: 0; font-size: 14px; line-height: 22px; color: #5B6363">Change how your name appears on Crispr One.</p></div>
  <form method="post" action="/account/edit" style="box-sizing: border-box; width: 100%; max-width: 560px; display: flex; flex-direction: column; gap: 20px; padding: 24px; background: #FFFFFF; border: 1px solid #E3E6E6; border-radius: 12px">
    <input type="hidden" name="csrf" value="{{{{csrf}}}}">
    <sc-if value="{{{{message}}}}"><div role="status" style="padding: 12px 16px; border-radius: 8px; border: 1px solid {{{{messageColor}}}}; font-size: 14px; line-height: 22px">{{{{message}}}}</div></sc-if>
    <label style="display: flex; flex-direction: column; gap: 8px; font-size: 12px; font-weight: 600; color: #4A4A4A">Display name<input type="text" name="displayName" value="{{{{name}}}}" maxlength="80" required autocomplete="name" style="{FIELD}"></label>
    <label style="display: flex; flex-direction: column; gap: 8px; font-size: 12px; font-weight: 600; color: #4A4A4A">College e-mail<input type="text" value="{{{{email}}}}" disabled style="{FIELD}; background: #F6F8F8; color: #5B6363"><span style="font-weight: 400; color: #5B6363">Your e-mail comes from your college account and cannot be changed here.</span></label>
    <label style="display: flex; flex-direction: column; gap: 8px; font-size: 12px; font-weight: 600; color: #4A4A4A">Role<input type="text" value="{{{{roleLabel}}}}" disabled style="{FIELD}; background: #F6F8F8; color: #5B6363"><span style="font-weight: 400; color: #5B6363">Roles are set by an administrator.</span></label>
    <div style="display: flex; flex-wrap: wrap; gap: 12px"><button type="submit" style="font-family: inherit; font-weight: 600; font-size: 14px; border-radius: 8px; cursor: pointer; padding: 0 24px; min-height: 44px; background: #1FAE98; color: #0D1B1D; border: 0">Save changes</button>
      <a href="/account" style="font-family: inherit; font-weight: 600; font-size: 14px; border-radius: 8px; padding: 0 24px; min-height: 44px; display: inline-flex; align-items: center; text-decoration: none; border: 1.5px solid #4A4A4A; color: #4A4A4A; box-sizing: border-box">Cancel</a></div>
  </form>
</div></div>{{{{{{footer}}}}}}</div>'''
open(f'{OUT}/templates/edit.html', 'w').write('<!doctype html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1">'
    f'<title>Edit profile · Crispr One</title><style>{account_css}</style></head><body>{EDIT}</body></html>')
print('wrote edit')


# ---- profile photo card on the edit page (plain string patching of the generated file) ----
ep = f'{OUT}/templates/edit.html'
e = open(ep).read()
msg = re.search(r'<sc-if value="\{\{message\}\}">.*?</sc-if>', e, re.S).group(0)
e = e.replace(msg, '')
PHOTO = msg.replace('border-radius: 8px;', 'border-radius: 8px; box-sizing: border-box; width: 100%; max-width: 560px;') + '''
  <div style="box-sizing: border-box; width: 100%; max-width: 560px; display: flex; flex-direction: column; gap: 20px; padding: 24px; background: #FFFFFF; border: 1px solid #E3E6E6; border-radius: 12px">
    <div style="display: flex; align-items: center; gap: 20px">
      <div style="width: 96px; height: 96px; flex: none; box-sizing: border-box; overflow: hidden; border-radius: 999px; background: #F6F8F8; border: 1px solid #E3E6E6; display: flex; align-items: center; justify-content: center; font-weight: 600; font-size: 28px; color: #4A4A4A">{{{avatar}}}</div>
      <div style="display: flex; flex-direction: column; gap: 4px"><h2 style="margin: 0; font-size: 18px; line-height: 26px; font-weight: 700; color: #4A4A4A">Profile photo</h2>
        <p style="margin: 0; font-size: 12px; line-height: 18px; color: #5B6363">JPEG, PNG or WebP, up to 2 MB. We crop it to a square, resize it and remove its hidden data.</p></div>
    </div>
    <sc-if value="{{photoEnabled}}">
      <form method="post" action="/account/photo" enctype="multipart/form-data" style="margin: 0; display: flex; flex-wrap: wrap; align-items: center; gap: 12px">
        <input type="hidden" name="csrf" value="{{csrf}}">
        <input type="file" name="photo" accept="image/jpeg,image/png,image/webp" required aria-label="Choose a photo" style="font-family: inherit; font-size: 12px; max-width: 100%">
        <button type="submit" style="font-family: inherit; font-weight: 600; font-size: 14px; border-radius: 8px; cursor: pointer; padding: 0 20px; min-height: 44px; background: #FFFFFF; color: #4A4A4A; border: 1.5px solid #4A4A4A">Upload photo</button>
      </form>
      <sc-if value="{{hasPhoto}}"><form method="post" action="/account/photo/remove" style="margin: 0"><input type="hidden" name="csrf" value="{{csrf}}">
        <button type="submit" style="font-family: inherit; font-size: 12px; font-weight: 600; color: #5B6363; background: none; border: 0; cursor: pointer; text-decoration: underline; text-underline-offset: 4px; padding: 0; min-height: 36px">Remove photo</button></form></sc-if>
    </sc-if>
    <sc-if value="{{noPhotoStore}}"><div style="padding: 12px 16px; border-radius: 8px; border: 1px solid #3F8FC4; font-size: 12px; line-height: 18px">Photo upload is not switched on for this server yet (it needs object storage).</div></sc-if>
  </div>
'''
e = e.replace('<form method="post" action="/account/edit"', PHOTO + '<form method="post" action="/account/edit"', 1)
open(ep, 'w').write(e)
print('patched edit page')


# ---- password pages: a standalone form card (forgot / reset / choose a new password) and the signed-in change-password page ----
FIELDS = """<sc-for list="{{fields}}" as="f"><label style="display: flex; flex-direction: column; gap: 8px; font-size: 12px; font-weight: 600; color: #4A4A4A">{{f.label}}<input type="{{f.type}}" name="{{f.name}}" value="{{f.value}}" autocomplete="{{f.autocomplete}}" placeholder="{{f.placeholder}}"{{{f.attrs}}} style="%s"></label></sc-for>""" % FIELD
SUBMIT = '<button type="submit" style="font-family: inherit; font-weight: 600; font-size: 14px; border-radius: 8px; cursor: pointer; box-sizing: border-box; min-height: 44px; background: #1FAE98; color: #0D1B1D; border: 0; width: 100%">{{submit}}</button>'
ALERT = '<sc-if value="{{message}}"><div role="status" style="padding: 12px 16px; border-radius: 8px; border: 1px solid {{messageColor}}; font-size: 14px; line-height: 22px">{{message}}</div></sc-if>'
doc_head = '<!doctype html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1"><title>%s · Crispr One</title><style>' + account_css + '</style></head><body>'
AUTHFORM = doc_head % '{{title}}' + """<div style="min-height: 100vh; box-sizing: border-box; display: flex; align-items: center; justify-content: center; padding: 32px 16px; background: #FFFFFF; color: #2B2B2B; font-family: 'Montserrat', Helvetica, Arial, sans-serif">
<div class="pg" style="width: 100%; max-width: 420px; display: flex; flex-direction: column; gap: 24px">
  <div style="display: flex; align-items: center; gap: 12px"><img src="/assets/logo-on-light.png" alt="" style="width: 17px; height: 36px"><div style="font-weight: 700; font-size: 18px; letter-spacing: 0.08em; color: #4A4A4A">Crispr One</div></div>
  <div style="display: flex; flex-direction: column; gap: 8px"><h1 style="margin: 0; font-size: 32px; line-height: 40px; font-weight: 700; color: #4A4A4A">{{title}}</h1><p style="margin: 0; font-size: 14px; line-height: 22px; color: #5B6363">{{intro}}</p></div>
  {{{body}}}
  """ + ALERT + """
  <sc-if value="{{hasForm}}"><form method="post" action="{{action}}" style="margin: 0; display: flex; flex-direction: column; gap: 16px"><sc-for list="{{hidden}}" as="h"><input type="hidden" name="{{h.name}}" value="{{h.value}}"></sc-for>""" + FIELDS + SUBMIT + """</form></sc-if>
  <sc-for list="{{links}}" as="l"><a href="{{l.href}}" style="font-size: 14px; font-weight: 600; color: #137A69; text-decoration: underline; text-underline-offset: 4px">{{l.label}}</a></sc-for>
</div></div></body></html>"""
open(f'{OUT}/templates/authform.html', 'w').write(AUTHFORM)
PASSWORD = doc_head % '{{title}}' + """<div class="shell"><div style="flex: 1; box-sizing: border-box; background: #FFFFFF; color: #2B2B2B; font-family: 'Montserrat', Helvetica, Arial, sans-serif; display: flex; flex-direction: column">{{{topbar}}}
<div class="pg" style="width: 100%; max-width: 1280px; box-sizing: border-box; margin: 0 auto; padding: 48px 40px; display: flex; flex-direction: column; gap: 32px">
  <div style="display: flex; flex-direction: column; gap: 8px"><a href="/account" style="font-size: 14px; color: #137A69; text-decoration: underline; text-underline-offset: 4px">← Account</a>
    <h1 style="margin: 0; font-size: 32px; line-height: 40px; font-weight: 700; color: #4A4A4A">{{title}}</h1><p style="margin: 0; font-size: 14px; line-height: 22px; color: #5B6363">{{intro}}</p></div>
  <form method="post" action="/account/password" style="box-sizing: border-box; width: 100%; max-width: 560px; display: flex; flex-direction: column; gap: 20px; padding: 24px; background: #FFFFFF; border: 1px solid #E3E6E6; border-radius: 12px">
    <input type="hidden" name="csrf" value="{{csrf}}">
    """ + ALERT + FIELDS + """
    <div style="display: flex; flex-wrap: wrap; gap: 12px"><button type="submit" style="font-family: inherit; font-weight: 600; font-size: 14px; border-radius: 8px; cursor: pointer; padding: 0 24px; min-height: 44px; background: #1FAE98; color: #0D1B1D; border: 0">{{submit}}</button>
      <a href="/account" style="font-family: inherit; font-weight: 600; font-size: 14px; border-radius: 8px; padding: 0 24px; min-height: 44px; display: inline-flex; align-items: center; text-decoration: none; border: 1.5px solid #4A4A4A; color: #4A4A4A; box-sizing: border-box">Cancel</a></div>
  </form>
</div></div>{{{footer}}}</div></body></html>"""
open(f'{OUT}/templates/password.html', 'w').write(PASSWORD)
print('wrote authform and password')
