# Security policy

InfraLens runs entirely in the browser: there is no backend and no account, and user code never leaves the page. Security issues are still possible, and reports are very welcome.

## Supported versions

The live site (https://littleboy9.github.io/InfraLens/) and the `main` branch. Fixes are not backported.

## Reporting a vulnerability

Please **don't open a public issue**. Report it privately through GitHub instead:

1. Open the repository's **Security** tab.
2. Click **Report a vulnerability** (GitHub private vulnerability reporting).

Include what you found, how to reproduce it, and what an attacker could do. You'll get an answer as soon as possible, and credit in the fix if you'd like.

## Especially interesting

- **Share links** (`#v1:…`): the decoder treats the fragment as untrusted input. Anything that executes script, escapes into the page or crashes the tab from a crafted link.
- **Uploaded files**: parser behaviour that executes code, hangs the tab or leaks data (all parsers must be safe on hostile input).
- **The optional local load-test helper** (`helper/`): bypasses of its localhost-only binding, token check, origin or Host checks, path validation or the refusal of unsafe Compose settings.
- **Any network request** the site makes with user data, or any third-party request at all. Both break the product's promise.
