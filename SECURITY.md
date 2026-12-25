# Security policy

## Reporting a vulnerability

Please don't open a public issue, pull request or discussion for a security problem. Report it privately on GitHub: open the repository's **Security** tab and choose [**Report a vulnerability**](https://github.com/monorist/monorise/security/advisories/new). If you don't see that button, open an issue that only asks for a private contact, with no details of the problem.

Include what you can of:

- the package and version, such as `@monorise/core` 5.0.0;
- what an attacker needs, such as an API key, a signed-in user or nothing;
- the steps or a small example that shows the problem;
- what they could read or change.

We'll reply on the report, work on a fix there with you, and credit you in the advisory unless you'd rather not be named.

## Supported versions

Fixes go into the latest release of each package, and the latest `dev` pre-release. Please check that the problem is still there on one of those.

## Securing your own app

Some defaults suit local development and are yours to change before real users arrive, such as the default API keys and the generated proxy route. See [API keys](https://monorise.dev/api-keys), [Proxy](https://monorise.dev/proxy) and [Best practices](https://monorise.dev/best-practices).
