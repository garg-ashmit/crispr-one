# Device link (AuthBahn and Crispr One)

A person may be signed in in 4 *places* at once. A browser is one place. A **device** that AuthBahn has linked is two places and covers every browser on it.

The function is off until `AUTHBAHN_DEVICE_PUBLIC_KEY` is set. Without it `/device-link` answers 404 and no text about devices is shown.

## Interface

AuthBahn opens, in a browser of the person on that device:

    https://<crispr one>/device-link#<ticket>

The ticket is a JWT, signed by AuthBahn with **ES256**. The page reads it from the fragment (it never reaches a server log) and sends it once to `POST /device-link/confirm` with the person's own session.

| Claim | Meaning |
|---|---|
| `iss` | `authbahn` |
| `aud` | the address of this Crispr One (`OIDC_ISSUER`) |
| `sub` | the person. **Must be the person who is signed in** in that browser, else 403 |
| `device_id` | a stable id of the device, 1 to 80 characters of `A-Z a-z 0-9 _ . : -` |
| `device_name` | what to show the person (60 characters at most) |
| `jti` | a unique id; a ticket is **usable once** |
| `iat`, `exp` | valid for **at most 2 minutes** (`exp - iat <= 120`) |

The public key goes into the setting `AUTHBAHN_DEVICE_PUBLIC_KEY` (PEM, SubjectPublicKeyInfo; `\n` written as two characters is accepted so it fits one line of an env file). Crispr One never holds the private key.

The link **lasts 30 days** and is renewed each time AuthBahn opens the link again. After that the browsers count as single places again. A person not signed in is sent to sign in first and comes back to the link.
