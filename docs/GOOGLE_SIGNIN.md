# Google sign-in, passwords and mail: how it works and how to set it up

Crisper One signs people in with **Google** (the main way) or with an **e-mail address and a Crisper password** (the second way, same account).
E-mail is used for exactly two messages: a **welcome message** with the first password, and the **reset code** for "forgot password".
Everything below is configuration in the server's `deploy/.env`, set with `deploy/set-env.sh` so secrets never appear on screen or in chat.

## Who may sign in: two layers (plus an optional third)
1. **Google's side.** Now (External + Testing): only the **Test users** of the Google project can sign in; anyone else is stopped on Google's own page.
   Later (the college's project, consent screen "Internal"): only accounts of the college organisation. **Check that the project's publishing status
   is "Testing"**: if it was moved to "In production", Google lets every Google account try, and only layer 2 stands between them and Crisper One.
2. **Our sign-in list** (database table, read on every sign-in, no restart). The college domain **`example.edu`** is the default entry (exact match:
   `evil-example.edu`, `example.edu.evil.com` and `sub.example.edu` are refused). Single addresses are exceptions you add by hand, for example a personal
   address for testing. Checked **whatever Google said**, and for **every** way in: Google sign-in, password sign-in and "forgot password" (an account whose
   address is not allowed cannot sign in with a password either, and gets no reset code).
3. **Optional, for production: `GOOGLE_HOSTED_DOMAIN=example.edu`.** Sent to Google as the `hd` hint, and the signed ID token must carry the same `hd`
   claim. Exceptions cannot get around it (a personal address has no hosted domain), so use it only when the exceptions are gone. Leave it unset in
   development. `./go-live-check.sh` fails until it is set.

```
cd ~/crisper-one/deploy
./allowlist.sh list
./allowlist.sh add-email you@example.org "owner test"
./allowlist.sh remove you@example.org
```
A refused sign-in says "Sign in with your college Google account" and the audit log records the refused domain only, never the address.
Before going live the exceptions must be gone: `./go-live-check.sh` fails while any single address is listed.

## 1. Create the Google client (test account)
Sign in to https://console.cloud.google.com with the test account (menu names change slightly over time).
1. Create a project, for example `crisper-one-test`.
2. **Google Auth Platform / OAuth consent screen**: user type **External**, publishing status **Testing**. App name `CRISPR Crisper One (test)`, a support e-mail.
   **Test users**: the test account itself, your personal address(es), and a college account if the college allows it (max 100). Everyone listed there must
   ALSO be on our sign-in list (`./allowlist.sh add-email ...`) unless they are `@example.edu`: both layers have to agree.
3. **Data access / scopes**: `openid`, `.../auth/userinfo.email`, `.../auth/userinfo.profile` (nothing else).
4. **Clients / Credentials, create OAuth client**: **Web application**. **Authorized redirect URI**: `http://localhost:18080/auth/google/callback`
   (exactly this: `localhost`, not `127.0.0.1`; Google allows plain http only for localhost). Copy the client ID and the client secret.

## 2. Give them to the server (on the server, in ~/crisper-one/deploy)
```
./set-env.sh GOOGLE_CLIENT_ID
./set-env.sh GOOGLE_CLIENT_SECRET
./allowlist.sh add-email <your personal test address> "owner test"
docker compose -p crisper-one up -d app
```
Type only the setting name; the script asks for the value on a hidden prompt (do not press arrow keys while typing).

## 3. Try it
`ssh -L 18080:127.0.0.1:18080 deploy@192.0.2.84`, open http://localhost:18080, press **Continue with your college account**. In Testing mode Google warns
"hasn't verified this app": Advanced, then continue. A moderator account is refused for now: the portal asks staff for a second factor, which neither
Google nor a password gives (an authenticator app is build step 10).

## 4. Mail (SMTP) through Gmail
On the sending account: turn on **2-Step Verification**, then **App passwords**, create one (16 letters). **Not the normal password**: Gmail answers
`534 Application-specific password required` to that.
```
./set-env.sh SMTP_HOST        # smtp.gmail.com
./set-env.sh SMTP_PORT        # 587
./set-env.sh SMTP_TLS         # starttls
./set-env.sh SMTP_USER        # the sending account's address
./set-env.sh SMTP_PASSWORD    # the app password
./set-env.sh SMTP_FROM        # CRISPR <the sending account's address>
docker compose -p crisper-one up -d app
./mail-test.sh you@example.com
```
The first messages from a new automated sender often land in **Spam**: mark them "Not spam". The sender refuses to send unencrypted, checks the server
certificate, takes exactly one plain recipient address, and never puts user text in a subject.

## 5. Passwords, the welcome message, forgot password
- **Welcome message.** The first time someone signs in with Google, the account is created as a student and a welcome message is e-mailed to the
  Google-verified address with a **username (the e-mail address) and a generated password** (16 characters like `Xk7p-Rm4w-9HqT-bN2c`).
  The password is **temporary**: it works for 7 days and the person must choose their own the first time they use it. It is stored only as an
  argon2id hash. It is never needed for people who keep using Google. If mail is not configured, nothing is created or sent.
  An e-mailed password is only as private as the mailbox, which is why it is temporary, why it is sent only to the address Google just verified, and
  why it cannot be used for anything until changed.
- **Sign in with a password.** The sign-in page takes the e-mail address and the password. Five wrong passwords lock that account for 15 minutes (an
  address with no account behaves identically); one client address is limited to 30 attempts per 15 minutes. Errors never say whether an account exists.
- **Forgot password.** "Forgot password?" asks for the e-mail address and sends a **6-digit code** (works once, 10 minutes, 5 guesses, one request a
  minute, three an hour). The page and its timing are the same whether or not the address has an account. The person enters the code and a new password.
  A new code replaces the old one. This also lets a Google-only account set its first password.
- **Change password** (Account page): current password plus the new one. Other browsers are signed out; this one stays. A Google-only account can
  **set** a first password without a current one.
- Password rules: 10 to 128 characters, not a common password, not containing the e-mail name. Passwords changed or reset end the person's other
  portal sessions; tokens already issued to other apps run out by themselves (10 minutes for access tokens).

## 6. Moving to the real CRISPR account
1. Create the OAuth client in the college's Google Cloud organization with consent screen **Internal** (or ask IT, see `IT_REQUEST_DRAFT.txt`).
2. `./set-env.sh GOOGLE_CLIENT_ID`, `GOOGLE_CLIENT_SECRET`, and `GOOGLE_HOSTED_DOMAIN` (`example.edu`); at go-live also add the HTTPS redirect address
   `https://one.example.org/auth/google/callback` to the client and set `GOOGLE_REDIRECT_URI` to it.
3. `./set-env.sh SMTP_USER`, `SMTP_PASSWORD`, `SMTP_FROM` with `club@example.edu` and its app password.
4. Delete the test project, run `./go-live-check.sh`. Accounts created during testing keep working: Google's user ID (`sub`) is the same across clients.

## When something is wrong
- `redirect_uri_mismatch` at Google: the redirect URI in the client must equal the one above exactly.
- "Access blocked" at Google: the account is not a test user of the project (now), or not in the organisation (Internal, later).
- "Sign in with your college Google account" from us: the address is not on our sign-in list (`./allowlist.sh list`), or `GOOGLE_HOSTED_DOMAIN` is set and the account has no matching hosted domain.
- Every Gmail account can get as far as our page: the Google project is probably "In production"; set it back to "Testing" (Audience). Our list still refuses them.
- "Google sign-in is not switched on": `GOOGLE_CLIENT_ID` or `GOOGLE_CLIENT_SECRET` missing, or the app was not restarted.
- The app does not start: `docker compose -p crisper-one logs app` shows the exact setting that is invalid.
- `./mail-test.sh`: `(534)` use an app password; `(535)` wrong user or password; `(EDNS)`/`(ESOCKET)` host, port or network.
- No welcome message arrived: look in Spam; the account was created before this feature existed (use "Forgot password?"); or mail is not configured.
